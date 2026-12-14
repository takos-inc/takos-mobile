import {
  appendUniqueMobileItemsById,
  appendUniqueMobileItemsByKey,
  mobileErrorMessage,
  type MobileSession,
} from "@takosjp/mobile-kit";
import type {
  TakosMobileChatSendProgress,
  TakosMobileThreadMessagePreview,
  TakosMobileThreadMessagesPage,
} from "./chat.ts";
import type { TakosMobileHome } from "./home.ts";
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

export function workspaceScopeFromContext(
  session: Pick<MobileSession, "hostUrl" | "accountId" | "accountLabel">,
  home: Pick<TakosMobileHome, "chatTarget"> | undefined,
): WorkspaceScopeIdentity {
  return {
    accountKey: sessionAccountKey(session),
    spaceId: home?.chatTarget?.spaceId,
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

/**
 * Resolves QuickChatComposer's selected target while strictly separating:
 * - `undefined` (uninitialized): picks the first available thread once loaded.
 * - `"__new__"` (explicit "New chat"): preserved across thread list refreshes.
 * - `pendingCreatedThreadId`: preserved while waiting for `refreshHome()` to include it.
 * - specific thread id: preserved while present; falls back to `"__new__"` if removed.
 */
export function resolveQuickChatSelectedThreadId(
  current: string | undefined,
  threads: readonly { readonly id: string }[],
  pendingCreatedThreadId?: string,
  newThreadValue = NEW_CHAT_THREAD_VALUE,
): string | undefined {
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

export function updateChatRetryOnDraftEdit(
  pending: PendingChatRetry | undefined,
  nextDraft: string,
): PendingChatRetry | undefined {
  if (!pending) return undefined;
  if (nextDraft.trim() === pending.content) return pending;
  // If the user edits the draft after a message was already posted (e.g. run
  // 503), drop messageSent/messageId so the edited text is sent cleanly, while
  // keeping any newly created threadId so we don't orphan an empty thread.
  if (pending.progress.messageSent || pending.progress.messageId) {
    if (!pending.targetThreadId && pending.progress.threadId) {
      return {
        targetThreadId: pending.targetThreadId,
        content: nextDraft.trim(),
        progress: {
          spaceId: pending.progress.spaceId,
          threadId: pending.progress.threadId,
          ...(pending.progress.locale
            ? { locale: pending.progress.locale }
            : {}),
          ...(pending.progress.model ? { model: pending.progress.model } : {}),
        },
      };
    }
    return undefined;
  }
  return {
    ...pending,
    content: nextDraft.trim(),
  };
}

export interface ThreadDetailState {
  readonly expanded?: boolean;
  readonly loading?: boolean;
  readonly loadingOlder?: boolean;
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
  const nextTotal = Math.max(latest.total ?? 0, page.total);

  if (mode === "older") {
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

  // When refreshing "latest" while older messages are already loaded, preserve
  // the contiguous older history if the windows overlap or meet without a gap.
  const canPreserveOlderWindow =
    latest.offset !== undefined &&
    existing.length > 0 &&
    latest.offset < page.offset &&
    page.offset <= latest.offset + existing.length;

  if (canPreserveOlderWindow) {
    return {
      ...latest,
      loading: false,
      loadingOlder: false,
      status: "",
      messages: mergeThreadMessages(page.messages, existing),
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
    status: "",
    messages: page.messages,
    total: nextTotal,
    offset: page.offset,
    limit: page.limit,
    hasOlder: page.hasOlder,
    nextOlderOffset: page.nextOlderOffset,
  };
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

export function reconcileInitialNotifications(
  existing: readonly TakosMobileNotificationPreview[],
  freshHead: readonly TakosMobileNotificationPreview[],
): readonly TakosMobileNotificationPreview[] {
  if (existing.length === 0) return freshHead;
  const freshById = new Map(freshHead.map((item) => [item.id, item]));
  const updatedTail = existing
    .filter((item) => !freshById.has(item.id))
    .map((item) => item);
  return appendUniqueMobileItemsById(freshHead, updatedTail);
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
