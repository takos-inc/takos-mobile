import {
  appendUniqueMobileItemsById,
  appendUniqueMobileItemsByKey,
  MobileApiError,
  mobileErrorMessage,
  type MobileSession,
} from "@takosjp/mobile-kit";
import type {
  TakosMobileChatSendProgress,
  TakosMobileThreadMessagePreview,
  TakosMobileThreadMessagesPage,
} from "./chat.ts";
import {
  TakosMobileWorkspaceUnavailableError,
  type TakosMobileAppPreview,
  type TakosMobileCapsulePreview,
  type TakosMobileHome,
  type TakosMobileThreadPreview,
} from "./home.ts";
import type {
  TakosMobileNotificationChannel,
  TakosMobileNotificationPreferences,
  TakosMobileNotificationPreview,
  TakosMobileNotificationsCursor,
  TakosMobileNotificationSettings,
  TakosMobileNotificationType,
} from "./notifications.ts";

export const NEW_CHAT_THREAD_VALUE = "__new__";

export interface WorkspaceScopeIdentity {
  readonly accountKey: string;
  readonly spaceId?: string;
}

export function sessionAccountKey(
  session: Pick<MobileSession, "hostUrl" | "accountId" | "accountLabel">,
): string {
  const account = session.accountId ?? session.accountLabel ?? "";
  return `${session.hostUrl}\u0000${account}`;
}

export function workspaceSpaceIdentityFromHome(
  home: Pick<TakosMobileHome, "chatTarget"> | undefined,
): string | undefined {
  return home?.chatTarget?.spaceIdentity ?? home?.chatTarget?.spaceId;
}

export function workspaceScopeFromContext(
  session: Pick<MobileSession, "hostUrl" | "accountId" | "accountLabel">,
  home: Pick<TakosMobileHome, "chatTarget"> | undefined,
): WorkspaceScopeIdentity {
  return {
    accountKey: sessionAccountKey(session),
    spaceId: workspaceSpaceIdentityFromHome(home),
  };
}

/**
 * Returns true only when the user actually switches account/host or changes
 * active workspace space — never on initial home load (undefined -> spaceId)
 * or same-workspace refreshHome().
 */
export function hasWorkspaceScopeChanged(
  previous: WorkspaceScopeIdentity | undefined,
  next: WorkspaceScopeIdentity,
): boolean {
  if (!previous) return false;
  if (previous.accountKey !== next.accountKey) return true;
  if (
    previous.spaceId !== undefined &&
    next.spaceId !== undefined &&
    previous.spaceId !== next.spaceId
  ) {
    return true;
  }
  return false;
}

export function nextWorkspaceScopeIdentity(
  previous: WorkspaceScopeIdentity | undefined,
  next: WorkspaceScopeIdentity,
): WorkspaceScopeIdentity {
  return {
    accountKey: next.accountKey,
    spaceId:
      previous && previous.accountKey === next.accountKey
        ? (next.spaceId ?? previous.spaceId)
        : next.spaceId,
  };
}

export interface RetainedHomeSnapshot {
  readonly accountKey: string;
  readonly spaceId?: string;
  readonly home: TakosMobileHome;
}

/**
 * Distinguishes definitive failures (access revoked or no workspace available)
 * from recoverable transient errors (5xx, network timeout, offline).
 */
export function isDefinitiveHomeLoadFailure(error: unknown): boolean {
  if (error instanceof TakosMobileWorkspaceUnavailableError) {
    return true;
  }
  if (
    error instanceof MobileApiError &&
    (error.status === 401 || error.status === 403)
  ) {
    return true;
  }
  return false;
}

/**
 * Preserves the last valid same-account `TakosMobileHome` across recoverable
 * transient `refreshHome()` failures (when the controller publishes
 * `home: undefined`), while immediately dropping it on account changes or
 * definitive failures (401/403 or workspace unavailable).
 */
export function resolveRetainedHomeSnapshot(
  currentHome: TakosMobileHome | undefined,
  retained: RetainedHomeSnapshot | undefined,
  currentAccountKey: string,
  options: { readonly allowRetention?: boolean } = {},
): TakosMobileHome | undefined {
  if (currentHome) return currentHome;
  if (options.allowRetention === false) return undefined;
  if (retained && retained.accountKey === currentAccountKey) {
    return retained.home;
  }
  return undefined;
}

/**
 * Resolves QuickChatComposer's selected target while strictly separating:
 * - `threads === undefined` (transient refresh failure / unloaded chats): preserves `current`.
 * - `undefined` (uninitialized): picks the first available thread once loaded.
 * - `"__new__"` (explicit "New chat"): preserved across thread list refreshes.
 * - `pendingCreatedThreadId`: preserved while waiting for `refreshHome()` to include it.
 * - specific thread id: preserved while present; falls back to `"__new__"` if removed.
 */
export function resolveQuickChatSelectedThreadId(
  current: string | undefined,
  threads: readonly { readonly id: string }[] | undefined,
  pendingCreatedThreadId?: string,
  newThreadValue = NEW_CHAT_THREAD_VALUE,
): string | undefined {
  if (threads === undefined) {
    return current;
  }
  if (current === undefined) {
    return threads[0]?.id;
  }
  if (current === newThreadValue) {
    return newThreadValue;
  }
  if (pendingCreatedThreadId && current === pendingCreatedThreadId) {
    return current;
  }
  if (threads.some((thread) => thread.id === current)) {
    return current;
  }
  return newThreadValue;
}

export interface PendingChatRetry {
  readonly targetThreadId?: string;
  readonly content: string;
  readonly progress: TakosMobileChatSendProgress;
}

export function chatRetryTargetKey(
  targetThreadId: string | undefined,
): string {
  return targetThreadId ?? NEW_CHAT_THREAD_VALUE;
}

export function resolveChatRetryProgress(
  pending: PendingChatRetry | undefined,
  targetThreadId: string | undefined,
  content: string,
): TakosMobileChatSendProgress | undefined {
  if (!pending) return undefined;
  if (pending.content !== content) return undefined;
  const matchesTarget =
    pending.targetThreadId === targetThreadId ||
    (pending.targetThreadId === undefined &&
      pending.progress.threadId !== undefined &&
      targetThreadId === pending.progress.threadId);
  if (!matchesTarget) return undefined;
  return pending.progress;
}

export function resolveChatRetryProgressForTarget(
  retries: Readonly<Record<string, PendingChatRetry>>,
  targetThreadId: string | undefined,
  content: string,
): {
  readonly key: string;
  readonly progress: TakosMobileChatSendProgress;
} | undefined {
  const directKey = chatRetryTargetKey(targetThreadId);
  const direct = resolveChatRetryProgress(
    retries[directKey],
    targetThreadId,
    content,
  );
  if (direct) {
    return { key: directKey, progress: direct };
  }
  if (targetThreadId !== undefined) {
    const fromNewChat = resolveChatRetryProgress(
      retries[NEW_CHAT_THREAD_VALUE],
      targetThreadId,
      content,
    );
    if (fromNewChat) {
      return { key: NEW_CHAT_THREAD_VALUE, progress: fromNewChat };
    }
  }
  return undefined;
}

export function pruneEmptyThreadPlaceholders(
  previous: Readonly<Record<string, PendingChatRetry>>,
  threadId: string,
): Record<string, PendingChatRetry> {
  let changed = false;
  const next: Record<string, PendingChatRetry> = {};
  for (const [key, entry] of Object.entries(previous)) {
    // If an unsent empty-thread placeholder (e.g. "__new__" after thread create
    // succeeded but message POST failed) points at a now-populated threadId,
    // drop it so a subsequent New chat draft never hijacks the populated thread,
    // while preserving any distinct failed-run (messageSent) retry on that thread.
    const isStaleEmptyThreadPlaceholder =
      entry.progress.threadId === threadId &&
      !entry.progress.messageSent &&
      !entry.progress.messageId;
    if (isStaleEmptyThreadPlaceholder) {
      changed = true;
      continue;
    }
    next[key] = entry;
  }
  return changed ? next : (previous as Record<string, PendingChatRetry>);
}

export function prunePendingRetriesAfterSuccess(
  previous: Readonly<Record<string, PendingChatRetry>>,
  input: {
    readonly succeededKey: string;
    readonly threadId: string;
  },
): Record<string, PendingChatRetry> {
  const withoutPlaceholders = pruneEmptyThreadPlaceholders(
    previous,
    input.threadId,
  );
  if (!(input.succeededKey in withoutPlaceholders)) {
    return withoutPlaceholders;
  }
  const next = { ...withoutPlaceholders };
  delete next[input.succeededKey];
  return next;
}

export function updateChatRetryOnDraftEdit(
  pending: PendingChatRetry | undefined,
  nextDraft: string,
): PendingChatRetry | undefined {
  if (!pending) return undefined;
  const normalized = nextDraft.trim();
  if (normalized === pending.content) return pending;
  // Once a message has already been POSTed (e.g. run stage failed with 503),
  // NEVER carry the already-populated threadId onto a different draft (that
  // would hijack an existing thread when the user intends New chat). Keep the
  // original entry untouched so unchanged retries still avoid double-POST while
  // any edited text fails content matching and submits cleanly as a new send.
  if (pending.progress.messageSent || pending.progress.messageId) {
    return pending;
  }
  return {
    ...pending,
    content: normalized,
  };
}

export interface ThreadDetailState {
  readonly expanded?: boolean;
  readonly loading?: boolean;
  readonly loadingOlder?: boolean;
  readonly stale?: boolean;
  readonly status?: string;
  readonly messages?: readonly TakosMobileThreadMessagePreview[];
  readonly total?: number;
  readonly offset?: number;
  readonly limit?: number;
  readonly hasOlder?: boolean;
  readonly nextOlderOffset?: number;
}

export function canStartThreadDetailLoad(
  current: ThreadDetailState,
  mode: "latest" | "older",
): boolean {
  // Prevent overlapping latest/older loads on the same thread.
  if (current.loading || current.loadingOlder) return false;
  if (mode === "older" && current.nextOlderOffset == null) return false;
  return true;
}

export function applyThreadDetailPageResult(
  latest: ThreadDetailState,
  page: TakosMobileThreadMessagesPage,
  mode: "latest" | "older",
): ThreadDetailState {
  const existing = latest.messages ?? [];

  if (mode === "older") {
    const nextTotal = Math.max(latest.total ?? 0, page.total);
    return {
      ...latest,
      loading: false,
      loadingOlder: false,
      status: "",
      messages: mergeThreadMessages(page.messages, existing),
      total: nextTotal,
      offset: page.offset,
      limit: page.limit,
      hasOlder: page.hasOlder,
      nextOlderOffset: page.nextOlderOffset,
    };
  }

  // On a "latest" refresh, page.total and page.messages are authoritative for
  // [page.offset, end). Only preserve the older prefix strictly before the
  // verified overlap with page.messages[0] (avoiding raw-offset vs filtered-
  // message-count drift so deleted messages never survive); if no overlap can
  // be verified, replace with the authoritative latest window cleanly.
  const nextTotal = page.total;
  const firstPageMessage = page.messages[0];
  const overlapIndex =
    latest.offset !== undefined &&
    latest.offset < page.offset &&
    firstPageMessage !== undefined
      ? existing.findIndex(
          (message) =>
            threadMessageKey(message) === threadMessageKey(firstPageMessage),
        )
      : -1;

  if (overlapIndex > 0) {
    const preservedOlder = existing.slice(0, overlapIndex);
    return {
      ...latest,
      loading: false,
      loadingOlder: false,
      stale: false,
      status: "",
      messages: mergeThreadMessages(preservedOlder, page.messages),
      total: nextTotal,
      offset: latest.offset,
      limit: page.limit,
      hasOlder: latest.hasOlder,
      nextOlderOffset: latest.nextOlderOffset,
    };
  }

  return {
    ...latest,
    loading: false,
    loadingOlder: false,
    stale: false,
    status: "",
    messages: page.messages,
    total: nextTotal,
    offset: page.offset,
    limit: page.limit,
    hasOlder: page.hasOlder,
    nextOlderOffset: page.nextOlderOffset,
  };
}

export function isThreadDetailStaleForPreview(
  detail: ThreadDetailState | undefined,
  thread: Pick<
    TakosMobileThreadPreview,
    "lastMessage" | "recentMessages" | "previewError"
  >,
): boolean {
  if (!detail || detail.messages === undefined) return false;
  const latestPreview =
    thread.lastMessage ??
    thread.recentMessages?.[thread.recentMessages.length - 1];
  const latestDetail = detail.messages[detail.messages.length - 1];
  if (!latestPreview) {
    return !thread.previewError && detail.messages.length > 0;
  }
  if (!latestDetail) return true;
  if (threadMessageKey(latestDetail) !== threadMessageKey(latestPreview)) {
    return true;
  }
  return latestDetail.text !== latestPreview.text;
}

/**
 * Reconciles cached recent-chat thread details whenever `recentThreads`
 * updates:
 * - Collapsed stale threads are invalidated so re-expanding fetches latest.
 * - Expanded stale threads are marked stale and scheduled for immediate refresh.
 */
export function reconcileThreadDetailsForRecentThreads(
  previous: Readonly<Record<string, ThreadDetailState>>,
  recentThreads: readonly TakosMobileThreadPreview[],
): {
  readonly next: Record<string, ThreadDetailState>;
  readonly changed: boolean;
  readonly invalidatedThreadIds: readonly string[];
  readonly refreshThreads: readonly TakosMobileThreadPreview[];
} {
  let changed = false;
  const next: Record<string, ThreadDetailState> = { ...previous };
  const invalidatedThreadIds: string[] = [];
  const refreshThreads: TakosMobileThreadPreview[] = [];

  for (const thread of recentThreads) {
    const detail = previous[thread.id];
    if (!isThreadDetailStaleForPreview(detail, thread)) {
      continue;
    }
    if (detail?.expanded) {
      if (!detail.stale) {
        next[thread.id] = { ...detail, stale: true };
        changed = true;
      }
      if (!detail.loading && !detail.loadingOlder) {
        refreshThreads.push(thread);
      }
    } else {
      delete next[thread.id];
      invalidatedThreadIds.push(thread.id);
      changed = true;
    }
  }

  return {
    next: changed ? next : (previous as Record<string, ThreadDetailState>),
    changed,
    invalidatedThreadIds,
    refreshThreads,
  };
}

/**
 * Extracts assistant messages that belong strictly to the turn following
 * `submittedMessageId` (stopping at any subsequent user message), so failed or
 * cancelled runs never display an earlier turn's assistant answer.
 */
export function extractRunAssistantMessagesAfterSubmission(
  messages: readonly TakosMobileThreadMessagePreview[],
  submittedMessageId: string | undefined,
): readonly TakosMobileThreadMessagePreview[] {
  if (!submittedMessageId) return [];
  const submittedIndex = messages.findIndex(
    (message) => message.id === submittedMessageId,
  );
  if (submittedIndex === -1) return [];
  const assistantMessages: TakosMobileThreadMessagePreview[] = [];
  for (let index = submittedIndex + 1; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role === "user") break;
    if (message.role === "assistant") {
      assistantMessages.push(message);
    }
  }
  return assistantMessages;
}

/**
 * Loads the latest thread messages with bounded backward pagination until
 * `submittedMessageId` is located, then extracts ONLY assistant messages from
 * that turn. Avoids missing valid replies behind intervening tool messages
 * while failing closed if `submittedMessageId` is not found within `maxPages`.
 */
export async function loadRunAssistantMessagesAfterSubmission(input: {
  readonly loadPage: (options: {
    readonly limit: number;
    readonly offset?: number;
    readonly latest?: boolean;
  }) => Promise<TakosMobileThreadMessagesPage>;
  readonly submittedMessageId: string | undefined;
  readonly shouldContinue?: () => boolean;
  readonly pageSize?: number;
  readonly maxPages?: number;
}): Promise<readonly TakosMobileThreadMessagePreview[]> {
  if (!input.submittedMessageId) return [];
  if (input.shouldContinue && !input.shouldContinue()) return [];
  const limit = input.pageSize ?? 20;
  const maxPages = input.maxPages ?? 5;
  let page = await input.loadPage({ limit, latest: true });
  if (input.shouldContinue && !input.shouldContinue()) return [];
  let combined: readonly TakosMobileThreadMessagePreview[] = page.messages;

  for (let attempt = 1; attempt < maxPages; attempt += 1) {
    if (combined.some((message) => message.id === input.submittedMessageId)) {
      break;
    }
    if (!page.hasOlder || page.nextOlderOffset === undefined) {
      break;
    }
    if (input.shouldContinue && !input.shouldContinue()) return [];
    page = await input.loadPage({
      limit,
      offset: page.nextOlderOffset,
      latest: false,
    });
    if (input.shouldContinue && !input.shouldContinue()) return [];
    combined = mergeThreadMessages(page.messages, combined);
  }

  return extractRunAssistantMessagesAfterSubmission(
    combined,
    input.submittedMessageId,
  );
}

export interface CapsulesRetryRecoveryResult {
  readonly capsules: readonly TakosMobileCapsulePreview[];
  readonly apps?: readonly TakosMobileAppPreview[];
  readonly appsError?: string;
}

/**
 * Recovers Capsules first (so `/api/apps` outages never break Capsule retry),
 * then loads Installed Apps with those recovered Capsules so Installed Apps
 * recovers alongside Capsules.
 */
export async function loadCapsulesWithAppsRecovery(input: {
  readonly loadCapsules: () => Promise<readonly TakosMobileCapsulePreview[]>;
  readonly loadApps: (
    capsules: readonly TakosMobileCapsulePreview[],
  ) => Promise<{
    readonly capsules: readonly TakosMobileCapsulePreview[];
    readonly apps: readonly TakosMobileAppPreview[];
  }>;
  readonly onCapsulesLoaded?: (
    capsules: readonly TakosMobileCapsulePreview[],
  ) => boolean | void;
}): Promise<CapsulesRetryRecoveryResult | undefined> {
  const capsules = await input.loadCapsules();
  if (input.onCapsulesLoaded?.(capsules) === false) {
    return undefined;
  }
  try {
    const appsResult = await input.loadApps(capsules);
    return {
      capsules,
      apps: appsResult.apps,
    };
  } catch (error) {
    return {
      capsules,
      appsError: mobileErrorMessage(error, "Failed to load installed apps."),
    };
  }
}

/**
 * Applies a load failure without altering `latest.expanded`, so a user-collapsed
 * thread is never forced back open when an in-flight fetch fails.
 */
export function applyThreadDetailLoadError(
  latest: ThreadDetailState,
  errorMessage: string,
): ThreadDetailState {
  return {
    ...latest,
    loading: false,
    loadingOlder: false,
    status: errorMessage,
  };
}

export function createLocalUserMessage(input: {
  readonly messageId?: string;
  readonly text: string;
  readonly createdAt?: string;
  readonly previewMaxLength?: number;
}): TakosMobileThreadMessagePreview {
  const normalizedText =
    input.previewMaxLength !== undefined
      ? input.text.replace(/\s+/g, " ").slice(0, input.previewMaxLength)
      : input.text.replace(/\r\n?/g, "\n");
  return {
    ...(input.messageId ? { id: input.messageId } : {}),
    role: "user",
    text: normalizedText,
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
}

export function mergeThreadMessages(
  primary: readonly TakosMobileThreadMessagePreview[],
  secondary: readonly TakosMobileThreadMessagePreview[],
): readonly TakosMobileThreadMessagePreview[] {
  return [
    ...appendUniqueMobileItemsByKey(primary, secondary, threadMessageKey),
  ].sort((left, right) => {
    if (
      typeof left.sequence === "number" &&
      typeof right.sequence === "number"
    ) {
      return left.sequence - right.sequence;
    }
    const leftTime = left.createdAt ? Date.parse(left.createdAt) : Number.NaN;
    const rightTime = right.createdAt
      ? Date.parse(right.createdAt)
      : Number.NaN;
    if (!Number.isNaN(leftTime) && !Number.isNaN(rightTime)) {
      return leftTime - rightTime;
    }
    return 0;
  });
}

export function threadMessageKey(
  message: TakosMobileThreadMessagePreview,
): string {
  if (message.id) return message.id;
  if (typeof message.sequence === "number") return `seq:${message.sequence}`;
  return `${message.role}:${message.createdAt ?? ""}:${message.text}`;
}

export function shouldClearDraftAfterSend(
  currentRevision: number | undefined,
  submittedRevision: number,
): boolean {
  return (currentRevision ?? 0) === submittedRevision;
}

export function formatActiveThreadsSummary(
  loadedCount: number,
  totalCount?: number,
): string {
  if (typeof totalCount === "number" && totalCount > loadedCount) {
    return `Showing ${loadedCount} of ${totalCount} active chats`;
  }
  return `${loadedCount} active chats`;
}

export interface NotificationSettingsState {
  readonly loading: boolean;
  readonly savingKeys: Readonly<Record<string, boolean>>;
  readonly preferences?: TakosMobileNotificationPreferences;
  readonly pushSupportedTypes?: readonly TakosMobileNotificationType[];
  readonly mutedUntil?: string;
  readonly error?: string;
  readonly status?: string;
}

export interface NotificationSettingsCoordinatorAdapters {
  readonly loadSettings: () => Promise<TakosMobileNotificationSettings>;
  readonly updatePreference: (input: {
    readonly type: TakosMobileNotificationType;
    readonly channel: TakosMobileNotificationChannel;
    readonly enabled: boolean;
  }) => Promise<TakosMobileNotificationPreferences>;
  readonly setMutedUntil: (
    mutedUntil: string | undefined,
  ) => Promise<{ readonly mutedUntil?: string }>;
}

/**
 * Coordinates GET/PATCH requests for notification settings so:
 * - Concurrent PATCHes execute serially without overwriting newer changes.
 * - Slow GET responses never clobber a newer PATCH or newer GET.
 * - Workspace/account resets discard any in-flight responses from the old epoch.
 */
export function createNotificationSettingsCoordinator(
  adapters: NotificationSettingsCoordinatorAdapters,
  onChange: (state: NotificationSettingsState) => void,
) {
  let epoch = 0;
  let loadVersion = 0;
  let prefsVersion = 0;
  let muteVersion = 0;
  let mutationChain: Promise<void> = Promise.resolve();
  const pendingCounts = new Map<string, number>();
  let state: NotificationSettingsState = {
    loading: true,
    savingKeys: {},
  };

  function emit(next: NotificationSettingsState) {
    state = next;
    onChange(state);
  }

  function snapshotSavingKeys(): Readonly<Record<string, boolean>> {
    const result: Record<string, boolean> = {};
    for (const [key, count] of pendingCounts) {
      if (count > 0) result[key] = true;
    }
    return result;
  }

  function incrementSaving(key: string) {
    pendingCounts.set(key, (pendingCounts.get(key) ?? 0) + 1);
  }

  function decrementSaving(key: string) {
    const next = (pendingCounts.get(key) ?? 0) - 1;
    if (next <= 0) pendingCounts.delete(key);
    else pendingCounts.set(key, next);
  }

  function reset() {
    epoch += 1;
    loadVersion += 1;
    prefsVersion += 1;
    muteVersion += 1;
    pendingCounts.clear();
    mutationChain = Promise.resolve();
    emit({
      loading: true,
      savingKeys: {},
    });
  }

  async function refresh(): Promise<void> {
    const requestEpoch = epoch;
    const requestLoadVersion = ++loadVersion;
    const requestPrefsVersion = prefsVersion;
    const requestMuteVersion = muteVersion;
    emit({
      ...state,
      loading: true,
      error: undefined,
    });
    try {
      const settings = await adapters.loadSettings();
      if (requestEpoch !== epoch) return;
      if (requestLoadVersion !== loadVersion) return;
      const applyPrefs = requestPrefsVersion === prefsVersion;
      const applyMute = requestMuteVersion === muteVersion;
      emit({
        ...state,
        loading: false,
        savingKeys: snapshotSavingKeys(),
        ...(applyPrefs
          ? {
              preferences: settings.preferences,
              pushSupportedTypes: settings.pushSupportedTypes,
            }
          : {}),
        ...(applyMute ? { mutedUntil: settings.mutedUntil } : {}),
        error: undefined,
      });
    } catch (error) {
      if (requestEpoch !== epoch) return;
      if (requestLoadVersion !== loadVersion) return;
      emit({
        ...state,
        loading: false,
        error: mobileErrorMessage(
          error,
          "Failed to load notification settings.",
        ),
      });
    }
  }

  function setMutedUntil(mutedUntil: string | undefined): Promise<void> {
    const requestEpoch = epoch;
    muteVersion += 1;
    const savingKey = "mute";
    incrementSaving(savingKey);
    emit({
      ...state,
      savingKeys: snapshotSavingKeys(),
      error: undefined,
      status: undefined,
    });

    const task = mutationChain.then(async () => {
      if (requestEpoch !== epoch) return;
      muteVersion += 1;
      try {
        const result = await adapters.setMutedUntil(mutedUntil);
        if (requestEpoch !== epoch) return;
        muteVersion += 1;
        decrementSaving(savingKey);
        emit({
          ...state,
          savingKeys: snapshotSavingKeys(),
          mutedUntil: result.mutedUntil,
          status: result.mutedUntil ? "Muted" : "Unmuted",
          error: undefined,
        });
      } catch (error) {
        if (requestEpoch !== epoch) return;
        decrementSaving(savingKey);
        emit({
          ...state,
          savingKeys: snapshotSavingKeys(),
          error: mobileErrorMessage(
            error,
            "Failed to update notification mute.",
          ),
        });
      }
    });
    mutationChain = task.catch(() => undefined);
    return task;
  }

  function togglePreference(
    type: TakosMobileNotificationType,
    channel: TakosMobileNotificationChannel,
  ): Promise<void> {
    const currentPrefs = state.preferences;
    if (!currentPrefs) return Promise.resolve();
    if (channel === "push" && !state.pushSupportedTypes?.includes(type)) {
      return Promise.resolve();
    }
    const savingKey = `${type}:${channel}`;
    if ((pendingCounts.get(savingKey) ?? 0) > 0) {
      return Promise.resolve();
    }
    const requestEpoch = epoch;
    prefsVersion += 1;
    incrementSaving(savingKey);
    emit({
      ...state,
      savingKeys: snapshotSavingKeys(),
      error: undefined,
      status: undefined,
    });

    const task = mutationChain.then(async () => {
      if (requestEpoch !== epoch) return;
      const latestPrefs = state.preferences;
      if (!latestPrefs) {
        decrementSaving(savingKey);
        emit({ ...state, savingKeys: snapshotSavingKeys() });
        return;
      }
      const enabled = !latestPrefs[type][channel];
      prefsVersion += 1;
      try {
        const nextPreferences = await adapters.updatePreference({
          type,
          channel,
          enabled,
        });
        if (requestEpoch !== epoch) return;
        prefsVersion += 1;
        decrementSaving(savingKey);
        emit({
          ...state,
          savingKeys: snapshotSavingKeys(),
          preferences: nextPreferences,
          status: "Preferences saved",
          error: undefined,
        });
      } catch (error) {
        if (requestEpoch !== epoch) return;
        decrementSaving(savingKey);
        emit({
          ...state,
          savingKeys: snapshotSavingKeys(),
          error: mobileErrorMessage(
            error,
            "Failed to update notification preferences.",
          ),
        });
      }
    });
    mutationChain = task.catch(() => undefined);
    return task;
  }

  return {
    getState: () => state,
    reset,
    refresh,
    setMutedUntil,
    togglePreference,
  };
}

export interface NotificationReadState {
  readonly unread: boolean;
  readonly loading?: boolean;
  readonly error?: string;
}

export function applyMarkReadFailure(
  previous: Readonly<Record<string, NotificationReadState>>,
  input: {
    readonly notificationId: string;
    readonly previousUnread: boolean;
    readonly errorMessage: string;
    readonly startedMarkAllGeneration: number;
    readonly currentMarkAllGeneration: number;
  },
): Record<string, NotificationReadState> {
  // If markAllRead() completed while this single-read request was in flight,
  // never revert the notification back to unread.
  if (input.currentMarkAllGeneration !== input.startedMarkAllGeneration) {
    const next = { ...previous };
    delete next[input.notificationId];
    return next;
  }
  return {
    ...previous,
    [input.notificationId]: {
      unread: input.previousUnread,
      loading: false,
      error: input.errorMessage,
    },
  };
}

export function applyPaginatedNotifications(
  previous: readonly TakosMobileNotificationPreview[],
  incoming: readonly TakosMobileNotificationPreview[],
  input: {
    readonly startedMarkAllGeneration: number;
    readonly currentMarkAllGeneration: number;
  },
): readonly TakosMobileNotificationPreview[] {
  const normalized =
    input.currentMarkAllGeneration !== input.startedMarkAllGeneration
      ? incoming.map((item) => ({ ...item, unread: false }))
      : incoming;
  return appendUniqueMobileItemsById(previous, normalized);
}

export function isNotificationHeadDisjoint(
  existing: readonly TakosMobileNotificationPreview[],
  freshHead: readonly TakosMobileNotificationPreview[],
): boolean {
  if (existing.length === 0) return false;
  if (freshHead.length === 0) return true;
  const freshIds = new Set(freshHead.map((item) => item.id));
  return !existing.some((item) => freshIds.has(item.id));
}

export function reconcileInitialNotifications(
  existing: readonly TakosMobileNotificationPreview[],
  freshHead: readonly TakosMobileNotificationPreview[],
): readonly TakosMobileNotificationPreview[] {
  if (existing.length === 0 || freshHead.length === 0) return freshHead;
  const freshIds = new Set(freshHead.map((item) => item.id));
  const firstOverlapIndex = existing.findIndex((item) => freshIds.has(item.id));
  if (firstOverlapIndex === -1) {
    // Refreshed head is disjoint from the existing list: reset to the fresh
    // head so intervening notifications are never skipped behind an old tail.
    return freshHead;
  }
  const updatedTail = existing
    .slice(firstOverlapIndex)
    .filter((item) => !freshIds.has(item.id));
  return appendUniqueMobileItemsById(freshHead, updatedTail);
}

export function reconcileNotificationInboxRefresh(input: {
  readonly existing: readonly TakosMobileNotificationPreview[];
  readonly freshHead: readonly TakosMobileNotificationPreview[];
  readonly preserveTail: boolean;
  readonly currentCursor: TakosMobileNotificationsCursor | undefined;
  readonly freshCursor: TakosMobileNotificationsCursor | undefined;
}): {
  readonly notifications: readonly TakosMobileNotificationPreview[];
  readonly cursor: TakosMobileNotificationsCursor | undefined;
  readonly resetPagination: boolean;
} {
  if (!input.preserveTail) {
    return {
      notifications: input.freshHead,
      cursor: input.freshCursor,
      resetPagination: false,
    };
  }
  if (
    input.existing.length === 0 ||
    isNotificationHeadDisjoint(input.existing, input.freshHead)
  ) {
    return {
      notifications: input.freshHead,
      cursor: input.freshCursor,
      resetPagination: true,
    };
  }
  return {
    notifications: reconcileInitialNotifications(
      input.existing,
      input.freshHead,
    ),
    cursor: input.currentCursor,
    resetPagination: false,
  };
}

export interface UnreadMetricOverride {
  readonly accountKey: string;
  readonly value: number;
  readonly generation: number;
}

export function computeSyncedUnreadMetric(
  homeUnread: number | undefined,
  override: UnreadMetricOverride | undefined,
  currentAccountKey: string | undefined,
  homeRefreshGeneration: number,
): number | undefined {
  if (
    override &&
    currentAccountKey &&
    override.accountKey === currentAccountKey &&
    override.generation >= homeRefreshGeneration
  ) {
    return override.value;
  }
  return homeUnread;
}

export function pruneConfirmedLocalMessages(
  local: readonly TakosMobileThreadMessagePreview[],
  confirmed: readonly TakosMobileThreadMessagePreview[],
): readonly TakosMobileThreadMessagePreview[] {
  if (local.length === 0 || confirmed.length === 0) return local;
  const confirmedIds = new Set(
    confirmed
      .map((message) => message.id)
      .filter((id): id is string => typeof id === "string" && id.length > 0),
  );
  if (confirmedIds.size === 0) return local;
  const remaining = local.filter(
    (message) => !message.id || !confirmedIds.has(message.id),
  );
  return remaining.length === local.length ? local : remaining;
}

export function pruneResolvedNotificationReadStates(
  previous: Readonly<Record<string, NotificationReadState>>,
  freshNotifications: readonly TakosMobileNotificationPreview[],
): Record<string, NotificationReadState> {
  const keys = Object.keys(previous);
  if (keys.length === 0) return previous as Record<string, NotificationReadState>;
  const freshById = new Map(freshNotifications.map((item) => [item.id, item]));
  let changed = false;
  const next: Record<string, NotificationReadState> = {};
  for (const key of keys) {
    const entry = previous[key];
    const fresh = freshById.get(key);
    if (!entry.loading && fresh && !fresh.unread) {
      changed = true;
      continue;
    }
    next[key] = entry;
  }
  return changed ? next : (previous as Record<string, NotificationReadState>);
}
