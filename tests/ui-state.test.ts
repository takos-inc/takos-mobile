import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { MobileApiError, type MobileSession } from "@takosjp/mobile-kit";

import {
  createTakosMobileChatMessage,
  loadTakosMobileThreadMessages,
  loadTakosMobileThreadTranscript,
  TakosMobileChatSendError,
  watchTakosMobileRunEventStream,
} from "../src/chat.ts";
import {
  loadTakosMobileAgentTasksSection,
  loadTakosMobileAppsSection,
  loadTakosMobileCapsulesSection,
  loadTakosMobileHome,
  TakosMobileWorkspaceUnavailableError,
} from "../src/home.ts";
import {
  loadTakosMobileNotificationsPage,
  takosMobileNotificationTypes,
  type TakosMobileNotificationPreferences,
  type TakosMobileNotificationSettings,
} from "../src/notifications.ts";
import {
  applyMarkReadFailure,
  applyPaginatedNotifications,
  applyThreadDetailLoadError,
  applyThreadDetailPageResult,
  canStartThreadDetailLoad,
  chatRetryTargetKey,
  computeSyncedUnreadMetric,
  createLocalUserMessage,
  createNotificationSettingsCoordinator,
  extractRunAssistantMessagesAfterSubmission,
  formatActiveThreadsSummary,
  hasWorkspaceScopeChanged,
  isDefinitiveHomeLoadFailure,
  isNotificationHeadDisjoint,
  isThreadDetailStaleForPreview,
  loadCapsulesWithAppsRecovery,
  loadRunAssistantMessagesAfterSubmission,
  mergeThreadMessages,
  NEW_CHAT_THREAD_VALUE,
  nextWorkspaceScopeIdentity,
  pruneConfirmedLocalMessages,
  pruneEmptyThreadPlaceholders,
  prunePendingRetriesAfterSuccess,
  pruneResolvedNotificationReadStates,
  reconcileInitialNotifications,
  reconcileNotificationInboxRefresh,
  reconcileThreadDetailsForRecentThreads,
  resolveChatRetryProgress,
  resolveChatRetryProgressForTarget,
  resolveQuickChatSelectedThreadId,
  resolveRetainedHomeSnapshot,
  sessionAccountKey,
  shouldClearDraftAfterSend,
  updateChatRetryOnDraftEdit,
  workspaceScopeFromContext,
  type NotificationSettingsState,
  type PendingChatRetry,
  type RetainedHomeSnapshot,
} from "../src/ui-state.ts";

const session: MobileSession = {
  hostUrl: "https://takos.test",
  product: "takos",
  oidcIssuer: "https://takos.test",
  accountId: "user-1",
  accessToken: "mobile-token",
  tokenType: "Bearer",
  createdAt: "2026-06-30T00:00:00.000Z",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function emptyPreferences(): TakosMobileNotificationPreferences {
  const prefs = {} as TakosMobileNotificationPreferences;
  for (const type of takosMobileNotificationTypes) {
    prefs[type] = { in_app: false, email: false, push: false };
  }
  return prefs;
}

test("P0-05 SSE stream sets redirect: error + maxRedirections: 0 and rejects 3xx", async () => {
  let capturedInit: (RequestInit & { maxRedirections?: number }) | undefined;
  await expect(
    watchTakosMobileRunEventStream({
      session,
      runId: "run-1",
      fetch: async (_input, init) => {
        capturedInit = init as RequestInit & { maxRedirections?: number };
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil.example/steal" },
        });
      },
    }),
  ).rejects.toThrow("Unexpected redirect response.");

  expect(capturedInit?.redirect).toBe("error");
  expect(capturedInit?.maxRedirections).toBe(0);
});

test("P1-T1 QuickChatComposer separates uninitialized undefined from explicit New chat", () => {
  const threads = [{ id: "thread-1" }, { id: "thread-2" }];
  // Uninitialized resolves to the newest thread once loaded.
  expect(resolveQuickChatSelectedThreadId(undefined, [])).toBeUndefined();
  expect(resolveQuickChatSelectedThreadId(undefined, threads)).toBe("thread-1");
  // Explicit New chat must never be redirected back into an existing thread.
  expect(
    resolveQuickChatSelectedThreadId(NEW_CHAT_THREAD_VALUE, threads),
  ).toBe(NEW_CHAT_THREAD_VALUE);
  // Existing thread selection stays selected while present, else falls back to New chat.
  expect(resolveQuickChatSelectedThreadId("thread-2", threads)).toBe("thread-2");
  expect(resolveQuickChatSelectedThreadId("thread-deleted", threads)).toBe(
    NEW_CHAT_THREAD_VALUE,
  );
});

test("P1-T2 createTakosMobileChatMessage persists stage progress so 503 run retry never duplicates thread or message", async () => {
  const requests: string[] = [];
  let runAttempts = 0;
  const mockFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    requests.push(`${method} ${url.pathname}`);
    if (url.pathname === "/api/spaces/me/model") {
      return json({ model: "gpt-5.5" });
    }
    if (method === "POST" && url.pathname === "/api/spaces/me/threads") {
      return json({ thread: { id: "thread-new" } });
    }
    if (method === "POST" && url.pathname === "/api/threads/thread-new/messages") {
      return json({ message: { id: "msg-1" } });
    }
    if (method === "POST" && url.pathname === "/api/threads/thread-new/runs") {
      runAttempts += 1;
      if (runAttempts === 1) {
        return json({ error: "runner_busy" }, 503);
      }
      return json({ run: { id: "run-99" } });
    }
    return json({}, 404);
  };

  let savedRetry: PendingChatRetry | undefined;
  try {
    await createTakosMobileChatMessage({
      session,
      spaceId: "me",
      content: "Deploy release",
      locale: "en",
      fetch: mockFetch,
    });
    throw new Error("expected first attempt to fail on run stage");
  } catch (error) {
    expect(error).toBeInstanceOf(TakosMobileChatSendError);
    const sendError = error as TakosMobileChatSendError;
    expect(sendError.stage).toBe("run");
    expect(sendError.progress).toEqual({
      spaceId: "me",
      threadId: "thread-new",
      messageId: "msg-1",
      messageSent: true,
      locale: "en",
      model: "gpt-5.5",
    });
    savedRetry = {
      targetThreadId: undefined,
      content: "Deploy release",
      progress: sendError.progress,
    };
  }

  const resume = resolveChatRetryProgress(
    savedRetry,
    undefined,
    "Deploy release",
  );
  expect(resume).toBeDefined();

  // Even after refreshHome() auto-selects the newly created thread-new,
  // retrying the unchanged draft MUST still resume savedRetry (no duplicate POST)!
  const resumeAfterAutoSelect = resolveChatRetryProgress(
    savedRetry,
    "thread-new",
    "Deploy release",
  );
  expect(resumeAfterAutoSelect).toEqual(savedRetry.progress);

  // Switching to a different unrelated thread must NOT reuse thread-new progress.
  expect(
    resolveChatRetryProgress(savedRetry, "thread-other", "Deploy release"),
  ).toBeUndefined();

  const retried = await createTakosMobileChatMessage({
    session,
    spaceId: resumeAfterAutoSelect?.spaceId,
    threadId: resumeAfterAutoSelect?.threadId,
    resume: resumeAfterAutoSelect,
    content: "Deploy release",
    locale: "en",
    fetch: mockFetch,
  });

  expect(retried).toEqual({
    spaceId: "me",
    threadId: "thread-new",
    routePath: "/chat/me/thread-new",
    messageId: "msg-1",
    runId: "run-99",
  });
  expect(requests.filter((entry) => entry === "POST /api/spaces/me/threads")).toHaveLength(1);
  expect(requests.filter((entry) => entry === "POST /api/threads/thread-new/messages")).toHaveLength(1);
  expect(requests.filter((entry) => entry === "POST /api/threads/thread-new/runs")).toHaveLength(2);

  // After a message was ALREADY sent (messageSent: true), editing the draft to
  // unrelated text must NEVER hijack the populated threadId onto the new draft:
  // the original entry stays pinned to the original content so edited text
  // starts fresh, while an empty newly created thread (messageSent: false)
  // preserves its threadId across edits so it is not orphaned.
  const editedAfterSent = updateChatRetryOnDraftEdit(
    savedRetry,
    "Deploy release v2",
  );
  expect(editedAfterSent).toBe(savedRetry);
  expect(
    resolveChatRetryProgress(editedAfterSent, undefined, "Deploy release v2"),
  ).toBeUndefined();
  expect(
    resolveChatRetryProgress(editedAfterSent, undefined, "Deploy release"),
  ).toEqual(savedRetry.progress);

  const unsentEmptyThreadRetry: PendingChatRetry = {
    targetThreadId: undefined,
    content: "Deploy release",
    progress: {
      spaceId: "me",
      threadId: "thread-empty",
      locale: "en",
      model: "gpt-5.5",
    },
  };
  const editedBeforeSend = updateChatRetryOnDraftEdit(
    unsentEmptyThreadRetry,
    "Deploy release v2",
  );
  expect(editedBeforeSend).toEqual({
    targetThreadId: undefined,
    content: "Deploy release v2",
    progress: {
      spaceId: "me",
      threadId: "thread-empty",
      locale: "en",
      model: "gpt-5.5",
    },
  });
});

test("P1-T3 workspace scope change ignores initial home load and same-workspace refreshes, resetting only on real workspace/account change", () => {
  const initialScope = workspaceScopeFromContext(session, undefined);
  const loadedScope = workspaceScopeFromContext(session, {
    chatTarget: { spaceId: "me", spaceName: "Personal" },
  });
  expect(hasWorkspaceScopeChanged(initialScope, loadedScope)).toBe(false);

  const refreshedScope = workspaceScopeFromContext(
    { ...session, accessToken: "refreshed-token" },
    { chatTarget: { spaceId: "me", spaceName: "Personal" } },
  );
  expect(hasWorkspaceScopeChanged(loadedScope, refreshedScope)).toBe(false);

  const switchedSpace = workspaceScopeFromContext(session, {
    chatTarget: { spaceId: "team-1", spaceName: "Team" },
  });
  expect(hasWorkspaceScopeChanged(loadedScope, switchedSpace)).toBe(true);

  const switchedAccount = workspaceScopeFromContext(
    { ...session, accountId: "user-2" },
    { chatTarget: { spaceId: "me", spaceName: "Personal" } },
  );
  expect(hasWorkspaceScopeChanged(loadedScope, switchedAccount)).toBe(true);
  expect(sessionAccountKey(session)).not.toBe(
    sessionAccountKey({ ...session, accountId: "user-2" }),
  );
});

test("P1-T4 & P1-T5 per-thread reply state protects concurrent draft edits and isolates thread composers", () => {
  expect(shouldClearDraftAfterSend(3, 3)).toBe(true);
  expect(shouldClearDraftAfterSend(4, 3)).toBe(false);
  expect(shouldClearDraftAfterSend(undefined, 0)).toBe(true);

  const mainSource = readFileSync(
    new URL("../src/main.tsx", import.meta.url),
    "utf8",
  );
  expect(mainSource).not.toContain("submittingThreadId");
  expect(mainSource).toContain("submittingThreads");
  expect(mainSource).toContain("replyDraftRevisions");
});

test("P1-T6 loadTakosMobileHome isolates single preview 503 and section 503 while preserving auth failures", async () => {
  const home = await loadTakosMobileHome(session, {
    fetch: async (input) => {
      const url = String(input);
      if (url.endsWith("/api/auth/me")) {
        return json({ user: { display_name: "Alice" } });
      }
      if (url.endsWith("/api/spaces")) {
        return json({ spaces: [{ id: "s1", is_default: true, name: "Me" }] });
      }
      if (url.endsWith("/api/notifications/unread-count")) {
        return json({ unread_count: 1 });
      }
      if (url.endsWith("/api/notifications?limit=3")) {
        return json({ notifications: [] });
      }
      if (url.endsWith("/api/spaces/me/threads?status=active")) {
        return json({
          threads: [
            { id: "t1", title: "Healthy chat" },
            { id: "t2", title: "Failing preview chat" },
          ],
        });
      }
      if (url.endsWith("/api/threads/t1/messages?limit=5&offset=0")) {
        return json({
          messages: [{ id: "m1", role: "user", content: "Hello" }],
        });
      }
      if (url.endsWith("/api/threads/t2/messages?limit=5&offset=0")) {
        return json({ error: "temporary_outage" }, 503);
      }
      if (url.endsWith("/api/spaces/me/agent-tasks?limit=4")) {
        return json({ error: "tasks_503" }, 503);
      }
      if (url.endsWith("/api/spaces/me/memories?limit=4")) {
        return json({
          memories: [{ id: "mem-1", type: "semantic", content: "Still here" }],
        });
      }
      if (url.endsWith("/api/spaces/me/capsules")) {
        return json({ capsules: [] });
      }
      if (url.endsWith("/api/apps")) {
        return json({ apps: [] });
      }
      return json({}, 404);
    },
  });

  expect(home.userName).toBe("Alice");
  expect(home.memories).toHaveLength(1);
  expect(home.recentThreads).toHaveLength(2);
  expect(home.recentThreads?.[0].recentMessages?.[0].text).toBe("Hello");
  expect(home.recentThreads?.[1].previewError).toContain("503");
  expect(home.sectionErrors?.agentTasks).toContain("503");
  expect(home.sectionErrors?.chats).toBeUndefined();

  // Per-section reload helper recovers the failed section independently.
  const recoveredTasks = await loadTakosMobileAgentTasksSection({
    session,
    spaceId: "me",
    fetch: async () =>
      json({
        tasks: [{ id: "task-1", title: "Recovered task", status: "planned" }],
      }),
  });
  expect(recoveredTasks).toHaveLength(1);
  expect(recoveredTasks[0].title).toBe("Recovered task");

  // 403 authorization failures on secondary reads must NEVER be swallowed.
  await expect(
    loadTakosMobileHome(session, {
      fetch: async (input) => {
        const url = String(input);
        if (url.endsWith("/api/spaces")) {
          return json({ spaces: [{ id: "s1", is_default: true, name: "Me" }] });
        }
        if (url.endsWith("/api/spaces/me/memories?limit=4")) {
          return json({ error: "insufficient_scope" }, 403);
        }
        if (url.includes("/threads")) return json({ threads: [] });
        if (url.includes("/agent-tasks")) return json({ tasks: [] });
        if (url.includes("/capsules")) return json({ capsules: [] });
        if (url.endsWith("/api/apps")) return json({ apps: [] });
        return json({});
      },
    }),
  ).rejects.toThrow("403");
});

test("P2-1 full thread transcript preserves full text and newlines while previews stay compact", async () => {
  const longMultiline = `${"Paragraph one with details. ".repeat(8)}\n\nLine two:\n  indented item`;
  const mockFetch = async () =>
    json({
      messages: [
        {
          id: "msg-long",
          role: "assistant",
          sequence: 1,
          content: longMultiline,
          created_at: "2026-06-30T10:00:00.000Z",
        },
      ],
      total: 1,
      limit: 20,
      offset: 0,
    });

  const transcript = await loadTakosMobileThreadTranscript({
    session,
    threadId: "thread-1",
    fetch: mockFetch,
  });
  expect(transcript.messages[0].text).toBe(longMultiline);
  expect(transcript.messages[0].text.length).toBeGreaterThan(140);
  expect(transcript.messages[0].text).toContain("\n\nLine two:\n  indented item");

  const preview = await loadTakosMobileThreadMessages({
    session,
    threadId: "thread-1",
    fetch: mockFetch,
  });
  expect(preview.messages[0].text.length).toBe(140);
  expect(preview.messages[0].text).not.toContain("\n");
});

test("P2-2 local user reply retains result.messageId so transcript reload does not duplicate", () => {
  const local = createLocalUserMessage({
    messageId: "msg-42",
    text: "Check status",
    createdAt: "2026-06-30T10:00:00.000Z",
  });
  expect(local.id).toBe("msg-42");

  const serverMessages = [
    {
      id: "msg-42",
      sequence: 5,
      role: "user" as const,
      text: "Check status",
      createdAt: "2026-06-30T10:00:01.000Z",
    },
  ];
  const merged = mergeThreadMessages(serverMessages, [local]);
  expect(merged).toHaveLength(1);
  expect(merged[0].sequence).toBe(5);
});

test("P2-3 & P2-4 transcript loads guard overlap, preserve older window & total, and never re-expand collapsed threads", () => {
  expect(canStartThreadDetailLoad({ loading: true }, "older")).toBe(false);
  expect(canStartThreadDetailLoad({ loadingOlder: true }, "latest")).toBe(false);
  expect(
    canStartThreadDetailLoad({ expanded: true, nextOlderOffset: 0 }, "older"),
  ).toBe(true);

  const initial = applyThreadDetailPageResult(
    { expanded: true, loading: true },
    {
      messages: [
        { id: "m2", sequence: 2, role: "user", text: "two" },
        { id: "m3", sequence: 3, role: "assistant", text: "three" },
      ],
      total: 4,
      limit: 2,
      offset: 2,
      hasOlder: true,
      nextOlderOffset: 0,
    },
    "latest",
  );
  const withOlder = applyThreadDetailPageResult(
    initial,
    {
      messages: [
        { id: "m0", sequence: 0, role: "user", text: "zero" },
        { id: "m1", sequence: 1, role: "assistant", text: "one" },
      ],
      total: 3, // stale smaller total must not regress
      limit: 2,
      offset: 0,
      hasOlder: false,
      nextOlderOffset: undefined,
    },
    "older",
  );
  expect(withOlder.total).toBe(4);
  expect(withOlder.messages?.map((m) => m.id)).toEqual(["m0", "m1", "m2", "m3"]);

  // Reloading latest with a new message preserves older window without losing m0/m1.
  const refreshed = applyThreadDetailPageResult(
    withOlder,
    {
      messages: [
        { id: "m3", sequence: 3, role: "assistant", text: "three" },
        { id: "m4", sequence: 4, role: "user", text: "four" },
      ],
      total: 5,
      limit: 2,
      offset: 3,
      hasOlder: true,
      nextOlderOffset: 1,
    },
    "latest",
  );
  expect(refreshed.total).toBe(5);
  expect(refreshed.messages?.map((m) => m.id)).toEqual([
    "m0",
    "m1",
    "m2",
    "m3",
    "m4",
  ]);
  expect(refreshed.hasOlder).toBe(false);

  // P2-4: collapsing while in flight stays collapsed on both resolve and error.
  const collapsedResolved = applyThreadDetailPageResult(
    { expanded: false, loading: true },
    {
      messages: [{ id: "m1", role: "user", text: "hi" }],
      total: 1,
      limit: 8,
      offset: 0,
      hasOlder: false,
    },
    "latest",
  );
  expect(collapsedResolved.expanded).toBe(false);

  const collapsedFailed = applyThreadDetailLoadError(
    { expanded: false, loading: true },
    "Network error",
  );
  expect(collapsedFailed.expanded).toBe(false);
  expect(collapsedFailed.loading).toBe(false);
});

test("P2-5 loadTakosMobileHome does not silently cap active threads at 12", async () => {
  const threads = Array.from({ length: 18 }, (_, index) => ({
    id: `thread-${index + 1}`,
    title: `Chat ${index + 1}`,
  }));
  const home = await loadTakosMobileHome(session, {
    fetch: async (input) => {
      const url = String(input);
      if (url.endsWith("/api/spaces")) {
        return json({ spaces: [{ id: "s1", is_default: true, name: "Me" }] });
      }
      if (url.endsWith("/api/spaces/me/threads?status=active")) {
        return json({ threads, total: 25 });
      }
      if (url.includes("/messages?")) return json({ messages: [] });
      if (url.includes("/agent-tasks")) return json({ tasks: [] });
      if (url.includes("/memories")) return json({ memories: [] });
      if (url.includes("/capsules")) return json({ capsules: [] });
      if (url.endsWith("/api/apps")) return json({ apps: [] });
      return json({});
    },
  });

  expect(home.threadList).toHaveLength(18);
  expect(home.activeThreadCount).toBe(25);
  expect(formatActiveThreadsSummary(18, 25)).toBe("Showing 18 of 25 active chats");
  expect(formatActiveThreadsSummary(18, undefined)).toBe("18 active chats");
});

test("P2-6 NotificationSettingsCoordinator serializes PATCHes and blocks stale GET overwrites", async () => {
  let serverPrefs = emptyPreferences();
  let serverMutedUntil: string | undefined;
  let resolveSlowGet!: (value: TakosMobileNotificationSettings) => void;
  const states: NotificationSettingsState[] = [];
  const patchOrder: string[] = [];

  const coordinator = createNotificationSettingsCoordinator(
    {
      loadSettings: () =>
        new Promise<TakosMobileNotificationSettings>((resolve) => {
          resolveSlowGet = resolve;
        }),
      updatePreference: async ({ type, channel, enabled }) => {
        patchOrder.push(`${type}:${channel}=${enabled}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
        serverPrefs = {
          ...serverPrefs,
          [type]: { ...serverPrefs[type], [channel]: enabled },
        };
        return serverPrefs;
      },
      setMutedUntil: async (mutedUntil) => {
        patchOrder.push(`mute=${mutedUntil ?? "none"}`);
        serverMutedUntil = mutedUntil;
        return { mutedUntil };
      },
    },
    (next) => states.push(next),
  );

  // Start initial GET, then mute BEFORE GET resolves.
  const initialRefresh = coordinator.refresh();
  await coordinator.setMutedUntil("2026-07-01T00:00:00.000Z");
  expect(coordinator.getState().mutedUntil).toBe("2026-07-01T00:00:00.000Z");

  // Slow GET resolves with stale mutedUntil: undefined, but fresh preferences.
  resolveSlowGet({
    preferences: serverPrefs,
    pushSupportedTypes: ["run.completed", "run.failed"],
    mutedUntil: undefined,
  });
  await initialRefresh;

  // Muted state from PATCH must survive, while preferences still hydrate!
  expect(coordinator.getState().mutedUntil).toBe("2026-07-01T00:00:00.000Z");
  expect(coordinator.getState().preferences).toBeDefined();

  // Trigger two concurrent preference toggles — serialized so neither is lost.
  await Promise.all([
    coordinator.togglePreference("deploy.completed", "in_app"),
    coordinator.togglePreference("run.completed", "push"),
  ]);
  expect(patchOrder).toEqual([
    "mute=2026-07-01T00:00:00.000Z",
    "deploy.completed:in_app=true",
    "run.completed:push=true",
  ]);
  expect(coordinator.getState().preferences?.["deploy.completed"].in_app).toBe(
    true,
  );
  expect(coordinator.getState().preferences?.["run.completed"].push).toBe(true);
  expect(coordinator.getState().savingKeys).toEqual({});

  // Resetting for workspace switch discards stale in-flight GET.
  const staleRefresh = coordinator.refresh();
  coordinator.reset();
  resolveSlowGet({
    preferences: emptyPreferences(),
    pushSupportedTypes: [],
    mutedUntil: undefined,
  });
  await staleRefresh;
  expect(coordinator.getState().preferences).toBeUndefined();
});

test("P2-7 mark-all-read guards single-read failures, pagination races, and syncs unread metric", () => {
  // Single-read failure from before markAllRead must not revert item to unread.
  const afterFailure = applyMarkReadFailure(
    { "n-1": { unread: true, loading: true } },
    {
      notificationId: "n-1",
      previousUnread: true,
      errorMessage: "500",
      startedMarkAllGeneration: 0,
      currentMarkAllGeneration: 1,
    },
  );
  expect(afterFailure["n-1"]).toBeUndefined();

  // Pagination fetched before markAllRead marks incoming rows as read.
  const mergedPage = applyPaginatedNotifications(
    [
      {
        id: "n-1",
        title: "One",
        routePath: "/notifications",
        unread: false,
      },
    ],
    [
      {
        id: "n-2",
        title: "Two",
        routePath: "/notifications",
        unread: true,
      },
    ],
    {
      startedMarkAllGeneration: 0,
      currentMarkAllGeneration: 1,
    },
  );
  expect(mergedPage).toHaveLength(2);
  expect(mergedPage[1].unread).toBe(false);

  // Home refresh head reconciliation keeps already-paginated tail items.
  const reconciled = reconcileInitialNotifications(mergedPage, [
    {
      id: "n-0",
      title: "New",
      routePath: "/notifications",
      unread: true,
    },
    {
      id: "n-1",
      title: "One",
      routePath: "/notifications",
      unread: false,
    },
  ]);
  expect(reconciled.map((n) => n.id)).toEqual(["n-0", "n-1", "n-2"]);

  // Synced unread metric reflects override until newer home refresh completes.
  const acct = sessionAccountKey(session);
  expect(
    computeSyncedUnreadMetric(
      3,
      { accountKey: acct, value: 0, generation: 2 },
      acct,
      2,
    ),
  ).toBe(0);
  expect(
    computeSyncedUnreadMetric(
      1,
      { accountKey: acct, value: 0, generation: 2 },
      acct,
      3,
    ),
  ).toBe(1);
});

test("P2-8 notifications pagination uses raw page size even when malformed rows are filtered", async () => {
  const page = await loadTakosMobileNotificationsPage({
    session,
    limit: 2,
    fetch: async () =>
      json({
        notifications: [
          {
            id: "n-1",
            title: "Valid notification",
            created_at: "2026-06-30T10:00:00.000Z",
            read_at: null,
          },
          {
            // Missing title -> filtered out by summarizeTakosMobileNotification,
            // yet raw page length === limit (2), so cursor must still advance!
            id: "n-2",
            title: "",
            created_at: "2026-06-30T09:59:00.000Z",
            read_at: null,
          },
        ],
      }),
  });

  expect(page.notifications).toHaveLength(1);
  expect(page.nextCursor).toEqual({
    before: "2026-06-30T09:59:00.000Z",
    beforeId: "n-2",
  });
});

test("QuickChat preserves newly created pending threadId until refreshHome loads it", () => {
  const existing = [{ id: "thread-1" }];
  // Newly created thread-2 is not yet in existing; pendingCreatedThreadId keeps it selected.
  expect(
    resolveQuickChatSelectedThreadId("thread-2", existing, "thread-2"),
  ).toBe("thread-2");
  // Once refreshHome returns thread-2, clearing pendingCreatedThreadId still keeps it selected.
  expect(
    resolveQuickChatSelectedThreadId(
      "thread-2",
      [{ id: "thread-2" }, { id: "thread-1" }],
      undefined,
    ),
  ).toBe("thread-2");
  // A truly removed non-pending thread still falls back to NEW_CHAT_THREAD_VALUE.
  expect(resolveQuickChatSelectedThreadId("thread-gone", existing)).toBe(
    NEW_CHAT_THREAD_VALUE,
  );
});

test("NotificationSettingsCoordinator blocks GET started during an in-flight PATCH from overwriting PATCH result", async () => {
  let resolvePatch!: (value: { readonly mutedUntil?: string }) => void;
  let resolveGet!: (value: TakosMobileNotificationSettings) => void;
  const coordinator = createNotificationSettingsCoordinator(
    {
      loadSettings: () =>
        new Promise<TakosMobileNotificationSettings>((resolve) => {
          resolveGet = resolve;
        }),
      updatePreference: async () => emptyPreferences(),
      setMutedUntil: () =>
        new Promise<{ readonly mutedUntil?: string }>((resolve) => {
          resolvePatch = resolve;
        }),
    },
    () => undefined,
  );

  // PATCH starts first and stays in flight.
  const patchPromise = coordinator.setMutedUntil("2026-08-01T00:00:00.000Z");
  await new Promise((resolve) => setTimeout(resolve, 0));

  // GET starts WHILE PATCH is already in flight (after PATCH started!).
  const getPromise = coordinator.refresh();

  // PATCH finishes first with new mutedUntil.
  resolvePatch({ mutedUntil: "2026-08-01T00:00:00.000Z" });
  await patchPromise;
  expect(coordinator.getState().mutedUntil).toBe("2026-08-01T00:00:00.000Z");

  // Stale GET (taken before PATCH committed) resolves afterward — must NOT revert mutedUntil!
  resolveGet({
    preferences: emptyPreferences(),
    pushSupportedTypes: ["run.completed"],
    mutedUntil: undefined,
  });
  await getPromise;
  expect(coordinator.getState().mutedUntil).toBe("2026-08-01T00:00:00.000Z");
  expect(coordinator.getState().preferences).toBeDefined();
});

test("full transcript preserves leading indentation and trailing newlines and retires confirmed local messages", async () => {
  const indented = "    code()\n  nested()\n";
  const page = await loadTakosMobileThreadTranscript({
    session,
    threadId: "thread-1",
    fetch: async () =>
      json({
        messages: [
          {
            id: "msg-indent",
            role: "assistant",
            sequence: 1,
            content: indented,
          },
        ],
        total: 1,
        limit: 20,
        offset: 0,
      }),
  });
  expect(page.messages[0].text).toBe(indented);

  const local = [
    createLocalUserMessage({ messageId: "msg-indent", text: "confirmed" }),
    createLocalUserMessage({ messageId: "msg-pending", text: "still local" }),
  ];
  const remaining = pruneConfirmedLocalMessages(local, page.messages);
  expect(remaining.map((m) => m.id)).toEqual(["msg-pending"]);

  const prunedRead = pruneResolvedNotificationReadStates(
    {
      "n-1": { unread: true, error: "500" },
      "n-2": { unread: true, loading: true },
      "n-3": { unread: true, error: "still unread" },
    },
    [
      { id: "n-1", title: "One", routePath: "/notifications", unread: false },
      { id: "n-2", title: "Two", routePath: "/notifications", unread: false },
      { id: "n-3", title: "Three", routePath: "/notifications", unread: true },
    ],
  );
  expect(prunedRead["n-1"]).toBeUndefined();
  expect(prunedRead["n-2"]?.loading).toBe(true);
  expect(prunedRead["n-3"]?.error).toBe("still unread");

  // Capsules retry is decoupled from /api/apps failures.
  const capsules = await loadTakosMobileCapsulesSection({
    session,
    spaceId: "me",
    fetch: async (input) => {
      const url = String(input);
      if (url.endsWith("/api/apps")) return json({ error: "apps_503" }, 503);
      return json({
        capsules: [
          {
            capsule_id: "cap-1",
            name: "Notes",
            status: "ready",
          },
        ],
      });
    },
  });
  expect(capsules).toHaveLength(1);
  expect(capsules[0].name).toBe("Notes");
});

test("R4 #2 [P1]: transient refreshHome() errors preserve same-account homeSnapshot, isolate definitive failures and distinct default workspaces, keep QuickChat selection, and retain per-target A->B->A retries", async () => {
  const accountA = sessionAccountKey(session);
  const accountB = sessionAccountKey({ ...session, accountId: "user-2" });
  const homeA = {
    userName: "Alice",
    chatTarget: {
      spaceId: "me",
      spaceIdentity: "space-1",
      spaceName: "Personal",
    },
    threadList: [
      { id: "thread-a", title: "Thread A", routePath: "/chat/me/thread-a" },
      { id: "thread-b", title: "Thread B", routePath: "/chat/me/thread-b" },
    ],
  };
  const retainedA: RetainedHomeSnapshot = {
    accountKey: accountA,
    spaceId: "space-1",
    home: homeA,
  };

  // Recoverable transient refreshHome() error (currentHome = undefined) preserves same-account home.
  expect(resolveRetainedHomeSnapshot(undefined, retainedA, accountA)).toBe(homeA);
  // Definitive failures (401/403 or workspace unavailable) invalidate retention immediately.
  expect(
    isDefinitiveHomeLoadFailure(
      new MobileApiError(403, "/api/auth/me", "Forbidden"),
    ),
  ).toBe(true);
  expect(
    isDefinitiveHomeLoadFailure(
      new MobileApiError(401, "/api/auth/me", "Unauthorized"),
    ),
  ).toBe(true);
  expect(
    isDefinitiveHomeLoadFailure(new TakosMobileWorkspaceUnavailableError()),
  ).toBe(true);
  expect(
    isDefinitiveHomeLoadFailure(
      new MobileApiError(503, "/api/spaces", "Temporary outage"),
    ),
  ).toBe(false);
  expect(
    resolveRetainedHomeSnapshot(undefined, retainedA, accountA, {
      allowRetention: false,
    }),
  ).toBeUndefined();
  // Switching accounts immediately drops the previous account's retained home.
  expect(
    resolveRetainedHomeSnapshot(undefined, retainedA, accountB),
  ).toBeUndefined();
  // Distinct default workspaces that both alias to "me" have distinct spaceIdentity
  // and therefore trigger workspace scope isolation.
  const scopeSpace1 = workspaceScopeFromContext(session, homeA);
  const scopeSpace2 = workspaceScopeFromContext(session, {
    chatTarget: {
      spaceId: "me",
      spaceIdentity: "space-2",
      spaceName: "Work",
    },
  });
  expect(hasWorkspaceScopeChanged(scopeSpace1, scopeSpace2)).toBe(true);
  // Workspace scope tracking preserves spaceId on same-account transient undefined
  // but never bleeds old spaceId into a different account.
  expect(
    nextWorkspaceScopeIdentity(scopeSpace1, {
      accountKey: accountA,
      spaceId: undefined,
    }),
  ).toEqual({ accountKey: accountA, spaceId: "space-1" });
  expect(
    nextWorkspaceScopeIdentity(scopeSpace1, {
      accountKey: accountB,
      spaceId: undefined,
    }),
  ).toEqual({ accountKey: accountB, spaceId: undefined });

  // QuickChat skips selection reconciliation while threads/home is undefined.
  expect(resolveQuickChatSelectedThreadId("thread-a", undefined)).toBe("thread-a");
  expect(resolveQuickChatSelectedThreadId(NEW_CHAT_THREAD_VALUE, undefined)).toBe(
    NEW_CHAT_THREAD_VALUE,
  );
  expect(resolveQuickChatSelectedThreadId(undefined, undefined)).toBeUndefined();

  // Per-target retry map preserves A even when B ALSO fails at run stage (A -> B -> A),
  // AND editing a draft on New chat after a posted message never hijacks the old thread!
  const retries: Record<string, PendingChatRetry> = {
    [chatRetryTargetKey("thread-a")]: {
      targetThreadId: "thread-a",
      content: "Ship it",
      progress: {
        spaceId: "me",
        threadId: "thread-a",
        messageId: "msg-a-1",
        messageSent: true,
        locale: "en",
        model: "gpt-5.5",
      },
    },
    [chatRetryTargetKey("thread-b")]: {
      targetThreadId: "thread-b",
      content: "Ship it",
      progress: {
        spaceId: "me",
        threadId: "thread-b",
        messageId: "msg-b-1",
        messageSent: true,
        locale: "en",
        model: "gpt-5.5",
      },
    },
    [chatRetryTargetKey(undefined)]: {
      targetThreadId: undefined,
      content: "Original new chat",
      progress: {
        spaceId: "me",
        threadId: "thread-new-1",
        messageId: "msg-new-1",
        messageSent: true,
        locale: "en",
        model: "gpt-5.5",
      },
    },
  };
  expect(
    resolveChatRetryProgressForTarget(retries, "thread-a", "Ship it")?.progress,
  ).toEqual(retries["thread-a"].progress);
  expect(
    resolveChatRetryProgressForTarget(retries, "thread-b", "Ship it")?.progress,
  ).toEqual(retries["thread-b"].progress);
  // Edited unrelated draft on New chat does NOT hijack thread-new-1.
  expect(
    resolveChatRetryProgressForTarget(retries, undefined, "Unrelated new draft"),
  ).toBeUndefined();
  // Unchanged New chat draft still matches both New chat and auto-selected thread-new-1.
  expect(
    resolveChatRetryProgressForTarget(retries, "thread-new-1", "Original new chat"),
  ).toEqual({
    key: NEW_CHAT_THREAD_VALUE,
    progress: retries[NEW_CHAT_THREAD_VALUE].progress,
  });

  // Verify the actual retry request against thread-a skips POST /messages and only runs POST /runs.
  const requests: string[] = [];
  const resumeA = resolveChatRetryProgressForTarget(
    retries,
    "thread-a",
    "Ship it",
  )?.progress;
  const resumed = await createTakosMobileChatMessage({
    session,
    content: "Ship it",
    spaceId: resumeA?.spaceId,
    threadId: "thread-a",
    resume: resumeA,
    fetch: async (input, init) => {
      const url = new URL(String(input));
      requests.push(`${init?.method ?? "GET"} ${url.pathname}`);
      if (url.pathname === "/api/threads/thread-a/runs") {
        return json({ run: { id: "run-retry-1" } });
      }
      return json({}, 404);
    },
  });
  expect(resumed.messageId).toBe("msg-a-1");
  expect(resumed.runId).toBe("run-retry-1");
  expect(requests).toEqual(["POST /api/threads/thread-a/runs"]);

  // Verify main.tsx wires retained home, definitive failure invalidation,
  // per-target QuickChat retries, undefined home guard, and no retry wipe in <select> onChange.
  const mainSource = readFileSync(
    new URL("../src/main.tsx", import.meta.url),
    "utf8",
  );
  expect(mainSource).toContain("resolveRetainedHomeSnapshot(");
  expect(mainSource).toContain("isDefinitiveHomeLoadFailure(");
  expect(mainSource).toContain("resolveChatRetryProgressForTarget(");
  expect(mainSource).toContain("if (!props.home) return;");
  const selectMatch = mainSource.match(
    /name="chat-target"[\s\S]*?onChange=\{\(event\) => \{([\s\S]*?)\}\}/u,
  );
  expect(selectMatch).not.toBeNull();
  expect(selectMatch![1]).not.toContain("setPendingRetry");
  expect(selectMatch![1]).not.toContain("setPendingRetries");
});

test("R4 #4a [P2]: recentThreads refresh invalidates collapsed stale details, detects deletions, and refreshes expanded stale details", () => {
  const m1 = { id: "m1", sequence: 1, role: "user" as const, text: "Hi" };
  const m2 = { id: "m2", sequence: 2, role: "assistant" as const, text: "Hello" };
  const m3 = { id: "m3", sequence: 3, role: "user" as const, text: "New message" };

  const unchangedThread = {
    id: "t-same",
    title: "Same",
    routePath: "/chat/me/t-same",
    recentMessages: [m1, m2],
    lastMessage: m2,
  };
  const expandedUpdatedThread = {
    id: "t-expanded",
    title: "Expanded",
    routePath: "/chat/me/t-expanded",
    recentMessages: [m1, m2, m3],
    lastMessage: m3,
  };
  const expandedLoadingOlderThread = {
    id: "t-loading-older",
    title: "Loading older",
    routePath: "/chat/me/t-loading-older",
    recentMessages: [m1, m2, m3],
    lastMessage: m3,
  };
  const collapsedUpdatedThread = {
    id: "t-collapsed",
    title: "Collapsed",
    routePath: "/chat/me/t-collapsed",
    recentMessages: [m1, m2, m3],
    lastMessage: m3,
  };

  expect(
    isThreadDetailStaleForPreview({ expanded: true, messages: [m1, m2] }, unchangedThread),
  ).toBe(false);
  expect(
    isThreadDetailStaleForPreview({ expanded: true, messages: [m1, m2] }, expandedUpdatedThread),
  ).toBe(true);
  // Deleting m3 so latest becomes m2 (which already existed in cached detail) IS detected as stale.
  expect(
    isThreadDetailStaleForPreview({ expanded: true, messages: [m1, m2, m3] }, unchangedThread),
  ).toBe(true);
  // Editing the latest message text is detected as stale.
  expect(
    isThreadDetailStaleForPreview(
      { expanded: true, messages: [m1, m2] },
      { ...unchangedThread, lastMessage: { ...m2, text: "Hello edited" } },
    ),
  ).toBe(true);
  // Deleting all messages (no previewError) is detected as stale, whereas previewError is not.
  expect(
    isThreadDetailStaleForPreview(
      { expanded: true, messages: [m1] },
      { recentMessages: undefined, lastMessage: undefined },
    ),
  ).toBe(true);
  expect(
    isThreadDetailStaleForPreview(
      { expanded: true, messages: [m1] },
      { recentMessages: undefined, lastMessage: undefined, previewError: "503" },
    ),
  ).toBe(false);

  const reconciled = reconcileThreadDetailsForRecentThreads(
    {
      "t-same": { expanded: true, messages: [m1, m2] },
      "t-expanded": { expanded: true, messages: [m1, m2] },
      "t-loading-older": { expanded: true, loadingOlder: true, messages: [m1, m2] },
      "t-collapsed": { expanded: false, messages: [m1, m2] },
    },
    [
      unchangedThread,
      expandedUpdatedThread,
      expandedLoadingOlderThread,
      collapsedUpdatedThread,
    ],
  );

  expect(reconciled.changed).toBe(true);
  expect(reconciled.next["t-same"]?.stale).toBeUndefined();
  expect(reconciled.next["t-expanded"]?.stale).toBe(true);
  expect(reconciled.next["t-loading-older"]?.stale).toBe(true);
  // Collapsed stale detail is invalidated so re-expanding refetches latest.
  expect(reconciled.next["t-collapsed"]).toBeUndefined();
  expect(reconciled.invalidatedThreadIds).toEqual(["t-collapsed"]);
  // Only non-loading expanded stale threads trigger immediate refresh.
  expect(reconciled.refreshThreads.map((t) => t.id)).toEqual(["t-expanded"]);

  // Loading older preserves stale: true until a latest fetch succeeds.
  const afterOlder = applyThreadDetailPageResult(
    reconciled.next["t-loading-older"],
    {
      messages: [{ id: "m0", sequence: 0, role: "user", text: "Old" }],
      total: 4,
      limit: 2,
      offset: 0,
      hasOlder: false,
    },
    "older",
  );
  expect(afterOlder.stale).toBe(true);

  const afterLatest = applyThreadDetailPageResult(
    afterOlder,
    {
      messages: [m1, m2, m3],
      total: 4,
      limit: 3,
      offset: 1,
      hasOlder: true,
      nextOlderOffset: 0,
    },
    "latest",
  );
  expect(afterLatest.stale).toBe(false);
  expect(afterLatest.messages?.map((m) => m.id)).toEqual(["m0", "m1", "m2", "m3"]);

  const mainSource = readFileSync(
    new URL("../src/main.tsx", import.meta.url),
    "utf8",
  );
  expect(mainSource).toContain("reconcileThreadDetailsForRecentThreads(");
  expect(mainSource).toContain("if (!current.messages?.length || current.stale)");
});

test("R4 #4b [P2]: terminal run preview correlates strictly to assistant messages after submittedMessageId with bounded backward pagination", async () => {
  const earlierTurn = [
    { id: "m1", sequence: 1, role: "user" as const, text: "What is 2+2?" },
    { id: "m2", sequence: 2, role: "assistant" as const, text: "4" },
    { id: "m3", sequence: 3, role: "user" as const, text: "Deploy now" },
  ];

  // Failed run produced no assistant message after m3 -> must NEVER show "4".
  expect(extractRunAssistantMessagesAfterSubmission(earlierTurn, "m3")).toEqual([]);
  // Missing or unfound submittedMessageId fails closed.
  expect(extractRunAssistantMessagesAfterSubmission(earlierTurn, undefined)).toEqual([]);
  expect(extractRunAssistantMessagesAfterSubmission(earlierTurn, "m-missing")).toEqual([]);

  // Completed run produced assistant replies strictly after m3.
  const withReplies = [
    ...earlierTurn,
    { id: "m4", sequence: 4, role: "assistant" as const, text: "Deploying..." },
    { id: "m5", sequence: 5, role: "assistant" as const, text: "Deployed!" },
  ];
  expect(
    extractRunAssistantMessagesAfterSubmission(withReplies, "m3").map((m) => m.id),
  ).toEqual(["m4", "m5"]);

  // A later user turn stops attribution so a subsequent turn's reply is never attached to m3.
  const withSubsequentTurn = [
    ...earlierTurn,
    { id: "m6", sequence: 4, role: "user" as const, text: "Try something else" },
    { id: "m7", sequence: 5, role: "assistant" as const, text: "Different answer" },
  ];
  expect(
    extractRunAssistantMessagesAfterSubmission(withSubsequentTurn, "m3"),
  ).toEqual([]);

  // Bounded backward pagination recovers a valid assistant answer even when >10
  // intervening tool messages push submittedMessageId out of the newest page.
  const rawServerMessages = [
    { id: "m0", role: "assistant", content: "Earlier turn", sequence: 1 },
    { id: "sub-1", role: "user", content: "Run tool chain", sequence: 2 },
    ...Array.from({ length: 12 }, (_, index) => ({
      id: `tool-${index + 1}`,
      role: "tool",
      content: `tool output ${index + 1}`,
      sequence: index + 3,
    })),
    { id: "ans-1", role: "assistant", content: "Tool chain finished", sequence: 15 },
  ];
  const recoveredWithToolGap = await loadRunAssistantMessagesAfterSubmission({
    submittedMessageId: "sub-1",
    pageSize: 10,
    maxPages: 5,
    loadPage: ({ limit, offset, latest }) =>
      loadTakosMobileThreadMessages({
        session,
        threadId: "t-tools",
        limit,
        offset,
        latest,
        fetch: async (input) => {
          const url = new URL(String(input));
          const reqOffset = Number(url.searchParams.get("offset") ?? "0");
          const reqLimit = Number(url.searchParams.get("limit") ?? "10");
          return json({
            messages: rawServerMessages.slice(reqOffset, reqOffset + reqLimit),
            offset: reqOffset,
            limit: reqLimit,
            total: rawServerMessages.length,
          });
        },
      }),
  });
  expect(recoveredWithToolGap.map((m) => m.id)).toEqual(["ans-1"]);
  expect(recoveredWithToolGap[0].text).toBe("Tool chain finished");

  const mainSource = readFileSync(
    new URL("../src/main.tsx", import.meta.url),
    "utf8",
  );
  expect(mainSource).toContain("lastRunSubmittedMessageId");
  expect(mainSource).toContain("loadRunAssistantMessagesAfterSubmission(");
});

test("R4 #4c [P2]: disjoint refreshed notification head (including empty filtered list) resets list and pagination cursor", () => {
  const mk = (id: string, createdAt: string, unread = true) => ({
    id,
    title: `Notification ${id}`,
    createdAt,
    routePath: "/notifications",
    unread,
  });

  const existing = [
    mk("n10", "2026-06-30T10:10:00.000Z"),
    mk("n9", "2026-06-30T10:09:00.000Z"),
    mk("n8", "2026-06-30T10:08:00.000Z"),
    mk("n7", "2026-06-30T10:07:00.000Z"),
    mk("n6", "2026-06-30T10:06:00.000Z"),
  ];
  const oldCursor = { before: "2026-06-30T10:06:00.000Z", beforeId: "n6" };

  // 1. Overlapping head (2 new arrivals + n10) preserves paginated tail and old cursor.
  const overlappingHead = [
    mk("n12", "2026-06-30T10:12:00.000Z"),
    mk("n11", "2026-06-30T10:11:00.000Z"),
    mk("n10", "2026-06-30T10:10:00.000Z", false),
  ];
  expect(isNotificationHeadDisjoint(existing, overlappingHead)).toBe(false);
  const overlapping = reconcileNotificationInboxRefresh({
    existing,
    freshHead: overlappingHead,
    preserveTail: true,
    currentCursor: oldCursor,
    freshCursor: { before: "2026-06-30T10:10:00.000Z", beforeId: "n10" },
  });
  expect(overlapping.resetPagination).toBe(false);
  expect(overlapping.notifications.map((n) => n.id)).toEqual([
    "n12",
    "n11",
    "n10",
    "n9",
    "n8",
    "n7",
    "n6",
  ]);
  expect(overlapping.notifications[2].unread).toBe(false);
  expect(overlapping.cursor).toEqual(oldCursor);

  // 2. Disjoint head (n14, n13, n12 arrived while n11 sits between n12 and n10):
  //    MUST reset list + cursor so n11 is reachable via Load more!
  const disjointHead = [
    mk("n14", "2026-06-30T10:14:00.000Z"),
    mk("n13", "2026-06-30T10:13:00.000Z"),
    mk("n12", "2026-06-30T10:12:00.000Z"),
  ];
  const freshCursor = { before: "2026-06-30T10:12:00.000Z", beforeId: "n12" };
  expect(isNotificationHeadDisjoint(existing, disjointHead)).toBe(true);
  expect(reconcileInitialNotifications(existing, disjointHead)).toEqual(disjointHead);
  const disjoint = reconcileNotificationInboxRefresh({
    existing,
    freshHead: disjointHead,
    preserveTail: true,
    currentCursor: oldCursor,
    freshCursor,
  });
  expect(disjoint.resetPagination).toBe(true);
  expect(disjoint.notifications.map((n) => n.id)).toEqual(["n14", "n13", "n12"]);
  expect(disjoint.cursor).toEqual(freshCursor);

  // 3. Empty filtered displayed list with an active pagination chain (preserveTail: true)
  //    MUST also resetPagination so an in-flight loadMore cannot append stale pages.
  const emptyExistingActivePagination = reconcileNotificationInboxRefresh({
    existing: [],
    freshHead: disjointHead,
    preserveTail: true,
    currentCursor: oldCursor,
    freshCursor,
  });
  expect(emptyExistingActivePagination.resetPagination).toBe(true);
  expect(emptyExistingActivePagination.notifications).toEqual(disjointHead);
  expect(emptyExistingActivePagination.cursor).toEqual(freshCursor);

  // 4. Empty fresh head also resets list and cursor.
  const cleared = reconcileNotificationInboxRefresh({
    existing,
    freshHead: [],
    preserveTail: true,
    currentCursor: oldCursor,
    freshCursor: undefined,
  });
  expect(cleared.resetPagination).toBe(true);
  expect(cleared.notifications).toEqual([]);
  expect(cleared.cursor).toBeUndefined();

  const mainSource = readFileSync(
    new URL("../src/main.tsx", import.meta.url),
    "utf8",
  );
  expect(mainSource).toContain("reconcileNotificationInboxRefresh(");
  expect(mainSource).toContain("paginationGeneration");
});

test("R4 #4d [P2]: Capsule retry recovers Installed Apps alongside Capsules without breaking when /api/apps fails", async () => {
  const chatTarget = { spaceId: "me", spaceName: "Personal" };
  const requests: string[] = [];

  const recoveredBoth = await loadCapsulesWithAppsRecovery({
    loadCapsules: () =>
      loadTakosMobileCapsulesSection({
        session,
        spaceId: chatTarget.spaceId,
        fetch: async (input) => {
          const url = new URL(String(input));
          requests.push(url.pathname);
          return json({
            capsules: [
              { capsule_id: "cap-1", name: "Notes", status: "ready" },
            ],
          });
        },
      }),
    loadApps: (capsules) =>
      loadTakosMobileAppsSection({
        session,
        chatTarget,
        capsules,
        fetch: async (input) => {
          const url = new URL(String(input));
          requests.push(url.pathname);
          return json({
            apps: [
              {
                id: "ui-1",
                owner_kind: "Capsule",
                owner_id: "cap-1",
                interface_type: "interface.ui.surface",
                interface_version: "1",
                name: "Notes App",
                url: "/apps/notes",
              },
            ],
          });
        },
      }),
  });

  expect(recoveredBoth?.capsules).toHaveLength(1);
  expect(recoveredBoth?.apps).toHaveLength(1);
  expect(recoveredBoth?.apps?.[0].name).toBe("Notes App");
  expect(recoveredBoth?.appsError).toBeUndefined();
  // Passing recovered capsules into loadTakosMobileAppsSection avoids duplicate /capsules GET.
  expect(requests).toEqual(["/api/spaces/me/capsules", "/api/apps"]);

  // If /api/apps fails during Capsule retry, Capsules still recovers via onCapsulesLoaded
  // and appsError is surfaced for independent Installed Apps retry.
  let capsulesApplied = false;
  const recoveredCapsulesOnly = await loadCapsulesWithAppsRecovery({
    loadCapsules: async () => [
      {
        id: "cap-1",
        name: "Notes",
        spaceId: "me",
        status: "ready",
        routePath: "/apps/cap-1",
      },
    ],
    onCapsulesLoaded: () => {
      capsulesApplied = true;
      return true;
    },
    loadApps: (capsules) =>
      loadTakosMobileAppsSection({
        session,
        chatTarget,
        capsules,
        fetch: async () => json({ error: "apps_503" }, 503),
      }),
  });
  expect(capsulesApplied).toBe(true);
  expect(recoveredCapsulesOnly?.capsules).toHaveLength(1);
  expect(recoveredCapsulesOnly?.apps).toBeUndefined();
  expect(recoveredCapsulesOnly?.appsError).toContain("503");

  // Stale epoch/version aborts before calling loadApps.
  let loadAppsCalled = false;
  const aborted = await loadCapsulesWithAppsRecovery({
    loadCapsules: async () => [],
    onCapsulesLoaded: () => false,
    loadApps: async (capsules) => {
      loadAppsCalled = true;
      return { capsules, apps: [] };
    },
  });
  expect(aborted).toBeUndefined();
  expect(loadAppsCalled).toBe(false);

  const mainSource = readFileSync(
    new URL("../src/main.tsx", import.meta.url),
    "utf8",
  );
  expect(mainSource).toContain("loadCapsulesWithAppsRecovery(");
  expect(mainSource).toContain("capsulesAppsRequestGeneration");
});

test("R4 review pass-2 regressions: definitive home failures beat fast 503, retry pruning isolates empty vs sent entries, deleted latest messages are pruned, and assistant pagination stops on account switch", async () => {
  // P1 #3: Fast notifications 503 must NEVER mask a concurrent spaces 403 or empty workspace.
  await expect(
    loadTakosMobileHome(session, {
      fetch: async (input) => {
        const url = String(input);
        if (url.endsWith("/api/notifications?limit=3")) {
          return json({ error: "notif_503" }, 503);
        }
        if (url.endsWith("/api/spaces")) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          return json({ error: "forbidden" }, 403);
        }
        return json({});
      },
    }),
  ).rejects.toMatchObject({ status: 403 });

  await expect(
    loadTakosMobileHome(session, {
      fetch: async (input) => {
        const url = String(input);
        if (url.endsWith("/api/notifications?limit=3")) {
          return json({ error: "notif_503" }, 503);
        }
        if (url.endsWith("/api/spaces")) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          return json({ spaces: [] });
        }
        return json({});
      },
    }),
  ).rejects.toBeInstanceOf(TakosMobileWorkspaceUnavailableError);

  // P1 #2: Direct send succeeding on T1 drops stale empty-thread __new__ placeholder pointing at T1.
  const withEmptyNewPlaceholder: Record<string, PendingChatRetry> = {
    [NEW_CHAT_THREAD_VALUE]: {
      targetThreadId: undefined,
      content: "Original empty",
      progress: { spaceId: "me", threadId: "T1", locale: "en", model: "gpt-5.5" },
    },
  };
  const afterDirectSendToT1 = prunePendingRetriesAfterSuccess(
    withEmptyNewPlaceholder,
    { succeededKey: "T1", threadId: "T1" },
  );
  expect(afterDirectSendToT1[NEW_CHAT_THREAD_VALUE]).toBeUndefined();

  // P2 #5: Resuming __new__'s failed-run retry through T1 preserves a distinct sent retry on T1.
  const withDistinctSentRetries: Record<string, PendingChatRetry> = {
    [NEW_CHAT_THREAD_VALUE]: {
      targetThreadId: undefined,
      content: "First message",
      progress: {
        spaceId: "me",
        threadId: "T1",
        messageId: "m1",
        messageSent: true,
      },
    },
    T1: {
      targetThreadId: "T1",
      content: "Second message",
      progress: {
        spaceId: "me",
        threadId: "T1",
        messageId: "m2",
        messageSent: true,
      },
    },
  };
  const afterResumingNewChat = prunePendingRetriesAfterSuccess(
    withDistinctSentRetries,
    { succeededKey: NEW_CHAT_THREAD_VALUE, threadId: "T1" },
  );
  expect(afterResumingNewChat[NEW_CHAT_THREAD_VALUE]).toBeUndefined();
  expect(afterResumingNewChat.T1).toEqual(withDistinctSentRetries.T1);

  // P2 #6: Deleting message 16 and refreshing "latest" drops m16 and accepts authoritative total 15.
  const full16 = Array.from({ length: 16 }, (_, index) => ({
    id: `m${index + 1}`,
    sequence: index + 1,
    role: (index % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
    text: `Message ${index + 1}`,
  }));
  const refreshedAfterDelete = applyThreadDetailPageResult(
    {
      expanded: true,
      messages: full16,
      total: 16,
      offset: 0,
      limit: 8,
      hasOlder: false,
    },
    {
      messages: full16.slice(7, 15), // m8..m15 (m16 deleted!)
      total: 15,
      offset: 7,
      limit: 8,
      hasOlder: true,
      nextOlderOffset: 0,
    },
    "latest",
  );
  expect(refreshedAfterDelete.total).toBe(15);
  expect(refreshedAfterDelete.messages).toHaveLength(15);
  expect(refreshedAfterDelete.messages?.map((m) => m.id)).toEqual(
    full16.slice(0, 15).map((m) => m.id),
  );

  // P2 #4: Assistant backward pagination checks shouldContinue() before fetching page 2.
  let pageCalls = 0;
  let stillActive = true;
  const abortedAcrossSwitch = await loadRunAssistantMessagesAfterSubmission({
    submittedMessageId: "sub-old",
    shouldContinue: () => stillActive,
    loadPage: async () => {
      pageCalls += 1;
      // Simulate account switch while page 1 is in flight!
      stillActive = false;
      return {
        messages: [{ id: "m99", sequence: 99, role: "assistant", text: "Answer" }],
        total: 40,
        offset: 20,
        limit: 20,
        hasOlder: true,
        nextOlderOffset: 0,
      };
    },
  });
  expect(pageCalls).toBe(1);
  expect(abortedAcrossSwitch).toEqual([]);

  // P2 #6 (filtered timeline with 9 tool rows): raw offset != filtered length,
  // deleting m16 and refreshing "latest" still drops m16 and accepts total 15.
  const filteredWithTools = [
    { id: "m1", sequence: 1, role: "user" as const, text: "Start" },
    ...Array.from({ length: 6 }, (_, index) => ({
      id: `m${index + 11}`,
      sequence: index + 11,
      role: (index % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      text: `Message ${index + 11}`,
    })),
  ]; // 7 filtered messages across 16 raw rows (9 tool rows between m1 and m11)
  const refreshedFilteredAfterDelete = applyThreadDetailPageResult(
    {
      expanded: true,
      messages: filteredWithTools,
      total: 16,
      offset: 0,
      limit: 8,
      hasOlder: false,
    },
    {
      messages: filteredWithTools.slice(1, 6), // m11..m15 (m16 deleted!)
      total: 15,
      offset: 7,
      limit: 8,
      hasOlder: true,
      nextOlderOffset: 0,
    },
    "latest",
  );
  expect(refreshedFilteredAfterDelete.total).toBe(15);
  expect(refreshedFilteredAfterDelete.messages?.map((m) => m.id)).toEqual([
    "m1",
    "m11",
    "m12",
    "m13",
    "m14",
    "m15",
  ]);

  // Empty-thread placeholder pruning works independently of send success (e.g. on
  // POST /messages + run 503 or cross-composer inline reply persistence).
  expect(
    pruneEmptyThreadPlaceholders(withEmptyNewPlaceholder, "T1")[
      NEW_CHAT_THREAD_VALUE
    ],
  ).toBeUndefined();
  expect(pruneEmptyThreadPlaceholders(withDistinctSentRetries, "T1")).toBe(
    withDistinctSentRetries,
  );

  // P1 #1, P1 #2, P2 #4 & P2 #7: Verify main.tsx wires definitive invalidation
  // epoch/retrying reset, cross-composer placeholder retirement, hidden thread guard,
  // and memoized notification head/cursor.
  const mainSource = readFileSync(
    new URL("../src/main.tsx", import.meta.url),
    "utf8",
  );
  expect(mainSource).toContain("homeInvalidated={!allowHomeRetention()}");
  expect(mainSource).toContain("hasHiddenThreadSelection");
  expect(mainSource).toContain("homeInvalidationState");
  expect(mainSource).toContain("notifyThreadPopulated");
  expect(mainSource).toContain("pruneEmptyThreadPlaceholders(");
  expect(mainSource).toContain("EMPTY_NOTIFICATIONS");
  expect(mainSource).toContain("[initialNotificationsMemo, initialCursorMemo]");
});
