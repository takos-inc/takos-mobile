import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { MobileSession } from "@takosjp/mobile-kit";

import {
  createTakosMobileChatMessage,
  loadTakosMobileThreadMessages,
  loadTakosMobileThreadTranscript,
  TakosMobileChatSendError,
  watchTakosMobileRunEventStream,
} from "../src/chat.ts";
import {
  loadTakosMobileAgentTasksSection,
  loadTakosMobileCapsulesSection,
  loadTakosMobileHome,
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
  computeSyncedUnreadMetric,
  createLocalUserMessage,
  createNotificationSettingsCoordinator,
  formatActiveThreadsSummary,
  hasWorkspaceScopeChanged,
  mergeThreadMessages,
  NEW_CHAT_THREAD_VALUE,
  pruneConfirmedLocalMessages,
  pruneResolvedNotificationReadStates,
  reconcileInitialNotifications,
  resolveChatRetryProgress,
  resolveQuickChatSelectedThreadId,
  sessionAccountKey,
  shouldClearDraftAfterSend,
  updateChatRetryOnDraftEdit,
  workspaceScopeFromContext,
  type NotificationSettingsState,
  type PendingChatRetry,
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

  // Editing the draft after a sent message clears messageSent/messageId while
  // preserving the newly created threadId so edited text posts once to it.
  const edited = updateChatRetryOnDraftEdit(savedRetry, "Deploy release v2");
  expect(edited?.progress).toEqual({
    spaceId: "me",
    threadId: "thread-new",
    locale: "en",
    model: "gpt-5.5",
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
