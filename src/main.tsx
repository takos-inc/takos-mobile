import {
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  Show,
  untrack,
} from "solid-js";
import {
  canSubmitMobileText,
  confirmMobileAction,
  formatMobilePreviewDate,
  mobileErrorMessage,
  mobileTextRemaining,
  type MobileSession,
} from "@takosjp/mobile-kit";
import {
  defineMobileHostActions,
  MobileComposeField,
  MobileComposeFooter,
  MobileComposeForm,
  MobileComposeSection,
  MobilePreviewCard,
  MobilePreviewList,
  MobilePreviewSection,
  renderMobileClientApp,
  type MobileShellHomeExtraContext,
  type MobileShellMetric,
} from "@takosjp/mobile-kit/solid";
import { productAdapter } from "./product.ts";
import { createProductNativeBridge } from "./native.ts";
import { createHostRouteHandoff } from "./host-route.ts";
import { takosMobileShellCopy } from "./copy.ts";
import {
  applyTakosMobileCapsulePlan,
  planTakosMobileCapsuleUpdate,
  planTakosMobileGitCapsule,
  removeTakosMobileCapsule,
  type TakosMobileGitCapsulePlan,
} from "./apps.ts";
import {
  createTakosMobileAgentTask,
  updateTakosMobileAgentTaskStatus,
  type TakosMobileAgentTaskPriority,
  type TakosMobileAgentTaskStatus,
} from "./agent-tasks.ts";
import {
  cancelTakosMobileRun,
  createTakosMobileChatMessage,
  isTakosMobileRunTerminalStatus,
  loadTakosMobileRunEvents,
  loadTakosMobileThreadMessages,
  loadTakosMobileThreadTranscript,
  loadTakosMobileRunStatus,
  TakosMobileChatSendError,
  watchTakosMobileRunEventStream,
  type TakosMobileRunEvent,
  type TakosMobileRunEventMessageRole,
  type TakosMobileRunSummary,
} from "./chat.ts";
import {
  loadTakosMobileAgentTasksSection,
  loadTakosMobileAppsSection,
  loadTakosMobileCapsulesSection,
  loadTakosMobileChatsSection,
  loadTakosMobileHome,
  loadTakosMobileMemoriesSection,
  type TakosMobileHome,
  type TakosMobileHomeSectionKey,
  type TakosMobileThreadMessagePreview,
} from "./home.ts";
import { createTakosMobileMemory, deleteTakosMobileMemory } from "./memory.ts";
import {
  loadTakosMobileNotificationsPage,
  loadTakosMobileNotificationSettings,
  markAllTakosMobileNotificationsRead,
  markTakosMobileNotificationRead,
  setTakosMobileNotificationsMutedUntil,
  takosMobileNotificationChannels,
  takosMobileNotificationTypes,
  type TakosMobileNotificationsCursor,
  type TakosMobileNotificationChannel,
  type TakosMobileNotificationType,
  updateTakosMobileNotificationPreference,
} from "./notifications.ts";
import { registerTakosMobilePush, unregisterTakosMobilePush } from "./push.ts";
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
  formatActiveThreadsSummary,
  hasWorkspaceScopeChanged,
  isDefinitiveHomeLoadFailure,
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
  reconcileNotificationInboxRefresh,
  reconcileThreadDetailsForRecentThreads,
  resolveChatRetryProgress,
  resolveChatRetryProgressForTarget,
  resolveQuickChatSelectedThreadId,
  resolveRetainedHomeSnapshot,
  sessionAccountKey,
  shouldClearDraftAfterSend,
  updateChatRetryOnDraftEdit,
  workspaceSpaceIdentityFromHome,
  type NotificationReadState,
  type NotificationSettingsState,
  type PendingChatRetry,
  type RetainedHomeSnapshot,
  type ThreadDetailState,
  type UnreadMetricOverride,
  type WorkspaceScopeIdentity,
} from "./ui-state.ts";
import "./styles.css";

const APP_PREVIEW_LIMIT = 4;
const EMPTY_NOTIFICATIONS: readonly TakosMobileNotificationPreview[] = [];

// Pre-render language init (moved out of index.html inline script to comply
// with strict script-src 'self' CSP). Match the rendered English mobile shell.
if (typeof document !== "undefined" && document.documentElement) {
  document.documentElement.lang = "en";
}

const [activeAccountKeySignal, setActiveAccountKeySignal] = createSignal<
  string | undefined
>();
const [unreadMetricOverride, setUnreadMetricOverride] = createSignal<
  UnreadMetricOverride | undefined
>();
const [appCountMetricOverride, setAppCountMetricOverride] = createSignal<
  UnreadMetricOverride | undefined
>();
const [homeRefreshGeneration, setHomeRefreshGeneration] = createSignal(0);
const [homeInvalidationState, setHomeInvalidationState] = createSignal<
  { readonly accountKey: string; readonly version: number } | undefined
>();
let homeInvalidationCounter = 0;

async function loadTrackedTakosMobileHome(
  session: MobileSession,
): Promise<TakosMobileHome> {
  const accountKey = sessionAccountKey(session);
  const startedGeneration = homeRefreshGeneration() + 1;
  setActiveAccountKeySignal(accountKey);
  try {
    const home = await loadTakosMobileHome(session);
    setHomeInvalidationState((current) =>
      current?.accountKey === accountKey ? undefined : current,
    );
    setHomeRefreshGeneration((current) => Math.max(current, startedGeneration));
    setUnreadMetricOverride((current) =>
      current &&
      current.accountKey === accountKey &&
      current.generation < startedGeneration
        ? undefined
        : current,
    );
    setAppCountMetricOverride((current) =>
      current &&
      current.accountKey === accountKey &&
      current.generation < startedGeneration
        ? undefined
        : current,
    );
    return home;
  } catch (error) {
    if (isDefinitiveHomeLoadFailure(error)) {
      homeInvalidationCounter += 1;
      setHomeInvalidationState({
        accountKey,
        version: homeInvalidationCounter,
      });
    }
    throw error;
  }
}

const workspaceMetrics = [
  {
    label: "Workspaces",
    value: (home) => home?.workspaceCount,
  },
  {
    label: "Apps",
    value: (home) =>
      computeSyncedUnreadMetric(
        home?.appCount,
        appCountMetricOverride(),
        activeAccountKeySignal(),
        homeRefreshGeneration(),
      ),
  },
  {
    label: "Unread",
    value: (home) =>
      computeSyncedUnreadMetric(
        home?.unreadNotifications,
        unreadMetricOverride(),
        activeAccountKeySignal(),
        homeRefreshGeneration(),
      ),
  },
] satisfies readonly MobileShellMetric<TakosMobileHome>[];

const workspaceActions = defineMobileHostActions<TakosMobileHome>([
  {
    label: "Open workspace",
    description: "Continue in the hosted Takos UI.",
    path: "/",
  },
  {
    label: "Chat",
    description: "Open the workspace chat surface.",
    path: "/chat",
  },
  {
    label: "Apps",
    description: "Open app launcher and installed apps.",
    path: "/apps",
  },
  {
    label: "Notifications",
    description: "Review account and workspace notifications.",
    path: "/notifications",
  },
]);

// One bridge for the shell and the route handoff, which opens host screens in
// the system browser through it.
const nativeBridge = createProductNativeBridge();
const openHostRouteInBrowser = createHostRouteHandoff((url) =>
  nativeBridge.openExternalUrl(url),
);

renderMobileClientApp<TakosMobileHome>({
  adapter: productAdapter,
  createNativeBridge: () => nativeBridge,
  openHostRoute: openHostRouteInBrowser,
  loadHome: loadTrackedTakosMobileHome,
  registerPush: registerTakosMobilePush,
  unregisterPush: unregisterTakosMobilePush,
  sessionUnlock: {
    restoreMode: "if-available",
    prompt: {
      message: "Unlock your Takos mobile session.",
      title: "Takos",
      subtitle: "Use your device lock to continue.",
      allowDeviceCredential: true,
    },
  },
  homeLabel: "workspace",
  copy: takosMobileShellCopy,
  metrics: workspaceMetrics,
  hostActions: workspaceActions,
  reactiveHomeExtra: true,
  renderHomeExtra: (context) => <TakosWorkspaceHome context={context} />,
});

interface SectionOverrides {
  readonly chats?: {
    readonly threadList: readonly TakosMobileThreadPreview[];
    readonly activeThreadCount?: number;
    readonly recentThreads: readonly TakosMobileThreadPreview[];
  };
  readonly agentTasks?: readonly TakosMobileAgentTaskPreview[];
  readonly memories?: readonly TakosMobileMemoryPreview[];
  readonly capsules?: readonly TakosMobileCapsulePreview[];
  readonly apps?: readonly TakosMobileAppPreview[];
}

function TakosWorkspaceHome(props: {
  readonly context: MobileShellHomeExtraContext<TakosMobileHome>;
}) {
  const [workspaceEpoch, setWorkspaceEpoch] = createSignal(0);
  const [retainedHome, setRetainedHome] = createSignal<
    RetainedHomeSnapshot | undefined
  >(undefined);
  const [sectionOverrides, setSectionOverrides] = createSignal<SectionOverrides>(
    {},
  );
  const [retainedChats, setRetainedChats] = createSignal<
    SectionOverrides["chats"] | undefined
  >(undefined);
  const [retryingSections, setRetryingSections] = createSignal<
    Partial<Record<TakosMobileHomeSectionKey, boolean>>
  >({});
  const [sectionRetryErrors, setSectionRetryErrors] = createSignal<
    Partial<Record<TakosMobileHomeSectionKey, string>>
  >({});
  const [populatedThreadEvent, setPopulatedThreadEvent] = createSignal<
    { readonly threadId: string; readonly version: number } | undefined
  >(undefined);
  let previousScope: WorkspaceScopeIdentity | undefined;
  let lastProcessedHome: TakosMobileHome | undefined;
  let lastAppliedInvalidationVersion = 0;
  let populatedThreadVersion = 0;
  let homeSnapshotVersion = 0;
  let capsulesAppsRequestGeneration = 0;

  function notifyThreadPopulated(threadId: string) {
    populatedThreadVersion += 1;
    setPopulatedThreadEvent({ threadId, version: populatedThreadVersion });
  }

  // Memoize by reference identity / scalar value so unrelated controller state
  // updates (e.g. pushLoading or accessToken rotation) never reset successful
  // per-section retry overrides.
  const rawHomeSnapshot = createMemo(() => props.context.home);
  const currentAccountKey = createMemo(() =>
    sessionAccountKey(props.context.session),
  );
  const activeAccountInvalidation = createMemo(() => {
    const invalidation = homeInvalidationState();
    return invalidation && invalidation.accountKey === currentAccountKey()
      ? invalidation
      : undefined;
  });
  const allowHomeRetention = createMemo(
    () => activeAccountInvalidation() === undefined,
  );
  const homeSnapshot = createMemo<TakosMobileHome | undefined>(() =>
    resolveRetainedHomeSnapshot(
      rawHomeSnapshot(),
      retainedHome(),
      currentAccountKey(),
      { allowRetention: allowHomeRetention() },
    ),
  );

  // Coordinate workspace/account scope resets and retained-home updates in a
  // single effect so scope clearing always runs strictly before saving a new
  // workspace snapshot, recoverable transient refreshHome() failures preserve
  // the last valid same-account snapshot (keeping composers/drafts mounted),
  // and definitive failures (401/403 or workspace unavailable) invalidate it
  // and reset composer/retry state even before the first valid home load.
  createEffect(() => {
    const home = rawHomeSnapshot();
    const accountKey = currentAccountKey();
    const invalidation = activeAccountInvalidation();
    const retainAllowed = invalidation === undefined;
    const nextScope: WorkspaceScopeIdentity = {
      accountKey,
      spaceId: workspaceSpaceIdentityFromHome(home),
    };

    setActiveAccountKeySignal(accountKey);

    const scopeChanged = hasWorkspaceScopeChanged(previousScope, nextScope);
    if (scopeChanged) {
      homeSnapshotVersion += 1;
      capsulesAppsRequestGeneration += 1;
      setWorkspaceEpoch((value) => value + 1);
      setRetainedHome(undefined);
      setSectionOverrides({});
      setRetainedChats(undefined);
      setRetryingSections({});
      setSectionRetryErrors({});
      setUnreadMetricOverride(undefined);
      setAppCountMetricOverride(undefined);
    }
    previousScope = nextWorkspaceScopeIdentity(previousScope, nextScope);

    if (!home) {
      lastProcessedHome = undefined;
      if (invalidation) {
        if (invalidation.version !== lastAppliedInvalidationVersion) {
          lastAppliedInvalidationVersion = invalidation.version;
          homeSnapshotVersion += 1;
          capsulesAppsRequestGeneration += 1;
          setWorkspaceEpoch((value) => value + 1);
          previousScope = { accountKey, spaceId: undefined };
          setRetryingSections({});
        }
        setRetainedHome(undefined);
        setRetainedChats(undefined);
        setSectionOverrides({});
        setSectionRetryErrors({});
      } else if (
        !retainAllowed ||
        untrack(() => retainedHome())?.accountKey !== accountKey
      ) {
        if (untrack(() => retainedHome()) !== undefined) {
          homeSnapshotVersion += 1;
          capsulesAppsRequestGeneration += 1;
        }
        setRetainedHome(undefined);
        setRetainedChats(undefined);
        setSectionOverrides({});
        setSectionRetryErrors({});
      }
      return;
    }

    const homeChanged = home !== lastProcessedHome;
    lastProcessedHome = home;
    if (!scopeChanged && homeChanged) {
      homeSnapshotVersion += 1;
      capsulesAppsRequestGeneration += 1;
      setSectionOverrides({});
      setSectionRetryErrors({});
    }
    if (scopeChanged || homeChanged) {
      setRetainedHome({
        accountKey,
        spaceId: nextScope.spaceId,
        home,
      });
      if (!home.sectionErrors?.chats) {
        setRetainedChats({
          threadList: home.threadList ?? [],
          activeThreadCount: home.activeThreadCount,
          recentThreads: home.recentThreads ?? [],
        });
      }
    }
  });

  const effectiveHome = createMemo<TakosMobileHome | undefined>(() => {
    const base = homeSnapshot();
    if (!base) return undefined;
    const overrides = sectionOverrides();
    const fallbackChats =
      !overrides.chats && base.sectionErrors?.chats
        ? retainedChats()
        : undefined;
    const effectiveChats = overrides.chats ?? fallbackChats;
    if (!effectiveChats && Object.keys(overrides).length === 0) return base;
    return {
      ...base,
      ...(effectiveChats
        ? {
            threadList: effectiveChats.threadList,
            activeThreadCount: effectiveChats.activeThreadCount,
            recentThreads: effectiveChats.recentThreads,
          }
        : {}),
      ...(overrides.agentTasks ? { agentTasks: overrides.agentTasks } : {}),
      ...(overrides.memories ? { memories: overrides.memories } : {}),
      ...(overrides.capsules
        ? { capsules: overrides.capsules, appCount: overrides.capsules.length }
        : {}),
      ...(overrides.apps ? { apps: overrides.apps } : {}),
    };
  });

  function activeSectionError(
    section: TakosMobileHomeSectionKey,
  ): string | undefined {
    const retryError = sectionRetryErrors()[section];
    if (retryError) return retryError;
    const overrides = sectionOverrides();
    if (section === "chats" && overrides.chats) return undefined;
    if (section === "agentTasks" && overrides.agentTasks) return undefined;
    if (section === "memories" && overrides.memories) return undefined;
    if (section === "capsules" && overrides.capsules) return undefined;
    if (section === "apps" && overrides.apps) return undefined;
    return homeSnapshot()?.sectionErrors?.[section];
  }

  async function retrySection(section: TakosMobileHomeSectionKey) {
    const chatTarget = homeSnapshot()?.chatTarget;
    if (!chatTarget || retryingSections()[section]) return;
    const startedEpoch = workspaceEpoch();
    const startedSnapshotVersion = homeSnapshotVersion;
    const isCapsulesOrApps = section === "capsules" || section === "apps";
    const startedCapsulesAppsGeneration = isCapsulesOrApps
      ? ++capsulesAppsRequestGeneration
      : capsulesAppsRequestGeneration;
    const isCurrentRetry = () =>
      workspaceEpoch() === startedEpoch &&
      homeSnapshotVersion === startedSnapshotVersion &&
      (!isCapsulesOrApps ||
        capsulesAppsRequestGeneration === startedCapsulesAppsGeneration);
    setRetryingSections((previous) => ({ ...previous, [section]: true }));
    setSectionRetryErrors((previous) => {
      const next = { ...previous };
      delete next[section];
      return next;
    });
    try {
      if (section === "chats") {
        const chats = await loadTakosMobileChatsSection({
          session: props.context.session,
          chatTarget,
        });
        if (!isCurrentRetry()) return;
        setRetainedChats(chats);
        setSectionOverrides((previous) => ({ ...previous, chats }));
      } else if (section === "agentTasks") {
        const agentTasks = await loadTakosMobileAgentTasksSection({
          session: props.context.session,
          spaceId: chatTarget.spaceId,
        });
        if (!isCurrentRetry()) return;
        setSectionOverrides((previous) => ({ ...previous, agentTasks }));
      } else if (section === "memories") {
        const memories = await loadTakosMobileMemoriesSection({
          session: props.context.session,
          spaceId: chatTarget.spaceId,
        });
        if (!isCurrentRetry()) return;
        setSectionOverrides((previous) => ({ ...previous, memories }));
      } else if (section === "capsules") {
        const recovery = await loadCapsulesWithAppsRecovery({
          loadCapsules: () =>
            loadTakosMobileCapsulesSection({
              session: props.context.session,
              spaceId: chatTarget.spaceId,
            }),
          onCapsulesLoaded: (capsules) => {
            if (!isCurrentRetry()) return false;
            setSectionOverrides((previous) => ({
              ...previous,
              capsules,
            }));
            setAppCountMetricOverride({
              accountKey: sessionAccountKey(props.context.session),
              value: capsules.length,
              generation: homeRefreshGeneration(),
            });
            return true;
          },
          loadApps: (capsules) =>
            loadTakosMobileAppsSection({
              session: props.context.session,
              chatTarget,
              capsules,
            }),
        });
        if (!recovery || !isCurrentRetry()) return;
        if (recovery.apps !== undefined) {
          const recoveredApps = recovery.apps;
          setSectionOverrides((previous) => ({
            ...previous,
            capsules: recovery.capsules,
            apps: recoveredApps,
          }));
          setSectionRetryErrors((previous) => {
            if (!previous.apps) return previous;
            const next = { ...previous };
            delete next.apps;
            return next;
          });
        } else if (recovery.appsError) {
          const appsError = recovery.appsError;
          setSectionRetryErrors((previous) => ({
            ...previous,
            apps: appsError,
          }));
        }
      } else {
        const existingCapsules = effectiveHome()?.capsules;
        const result = await loadTakosMobileAppsSection({
          session: props.context.session,
          chatTarget,
          capsules: existingCapsules,
        });
        if (!isCurrentRetry()) return;
        setSectionOverrides((previous) => ({
          ...previous,
          ...(existingCapsules === undefined
            ? { capsules: result.capsules }
            : {}),
          apps: result.apps,
        }));
        if (existingCapsules === undefined) {
          setSectionRetryErrors((previous) => {
            if (!previous.capsules) return previous;
            const next = { ...previous };
            delete next.capsules;
            return next;
          });
          setAppCountMetricOverride({
            accountKey: sessionAccountKey(props.context.session),
            value: result.capsules.length,
            generation: homeRefreshGeneration(),
          });
        }
      }
    } catch (error) {
      if (!isCurrentRetry()) return;
      setSectionRetryErrors((previous) => ({
        ...previous,
        [section]: mobileErrorMessage(error, "Failed to reload section."),
      }));
    } finally {
      if (workspaceEpoch() === startedEpoch) {
        setRetryingSections((previous) => ({ ...previous, [section]: false }));
      }
    }
  }

  function updateUnreadMetric(nextValue: number) {
    setUnreadMetricOverride({
      accountKey: sessionAccountKey(props.context.session),
      value: Math.max(0, nextValue),
      generation: homeRefreshGeneration(),
    });
  }

  function decrementUnreadMetric() {
    const current = computeSyncedUnreadMetric(
      effectiveHome()?.unreadNotifications,
      unreadMetricOverride(),
      sessionAccountKey(props.context.session),
      homeRefreshGeneration(),
    );
    if (typeof current === "number") {
      updateUnreadMetric(Math.max(0, current - 1));
    }
  }

  const initialNotifications = createMemo(
    () => homeSnapshot()?.recentNotifications ?? EMPTY_NOTIFICATIONS,
  );
  const initialNotificationsCursor = createMemo(
    () => homeSnapshot()?.recentNotificationsNextCursor,
  );

  return (
    <>
      <QuickChatComposer
        home={effectiveHome()}
        homeInvalidated={!allowHomeRetention()}
        populatedThreadEvent={populatedThreadEvent()}
        session={props.context.session}
        workspaceEpoch={workspaceEpoch()}
        refreshHome={props.context.refreshHome}
        openHostRoute={props.context.openHostRoute}
      />
      <Show when={activeSectionError("chats")}>
        {(message) => (
          <HomeSectionErrorCard
            title="Chats"
            message={message()}
            retrying={Boolean(retryingSections().chats)}
            onRetry={() => void retrySection("chats")}
          />
        )}
      </Show>
      <Show when={effectiveHome()?.recentThreads?.length}>
        <RecentChatsPreview
          home={effectiveHome()}
          session={props.context.session}
          workspaceEpoch={workspaceEpoch()}
          onThreadPopulated={notifyThreadPopulated}
          openHostRoute={props.context.openHostRoute}
        />
      </Show>
      <Show when={effectiveHome()?.threadList?.length}>
        <ThreadTranscriptBrowser
          home={effectiveHome()}
          session={props.context.session}
          workspaceEpoch={workspaceEpoch()}
          onThreadPopulated={notifyThreadPopulated}
          openHostRoute={props.context.openHostRoute}
        />
      </Show>
      <Show when={effectiveHome()?.chatTarget}>
        {(chatTarget) => (
          <QuickAgentTaskComposer
            spaceId={chatTarget().spaceId}
            session={props.context.session}
            workspaceEpoch={workspaceEpoch()}
            refreshHome={props.context.refreshHome}
            openHostRoute={props.context.openHostRoute}
          />
        )}
      </Show>
      <Show when={activeSectionError("agentTasks")}>
        {(message) => (
          <HomeSectionErrorCard
            title="Agent tasks"
            message={message()}
            retrying={Boolean(retryingSections().agentTasks)}
            onRetry={() => void retrySection("agentTasks")}
          />
        )}
      </Show>
      <Show when={effectiveHome()?.agentTasks?.length}>
        <AgentTasksPreview
          tasks={effectiveHome()?.agentTasks}
          session={props.context.session}
          workspaceEpoch={workspaceEpoch()}
          refreshHome={props.context.refreshHome}
          openHostRoute={props.context.openHostRoute}
        />
      </Show>
      <Show when={effectiveHome()?.chatTarget}>
        {(chatTarget) => (
          <QuickAppInstallComposer
            spaceId={chatTarget().spaceId}
            session={props.context.session}
            workspaceEpoch={workspaceEpoch()}
            refreshHome={props.context.refreshHome}
            openHostRoute={props.context.openHostRoute}
          />
        )}
      </Show>
      <Show when={activeSectionError("capsules")}>
        {(message) => (
          <HomeSectionErrorCard
            title="Capsules"
            message={message()}
            retrying={Boolean(retryingSections().capsules)}
            onRetry={() => void retrySection("capsules")}
          />
        )}
      </Show>
      <Show when={effectiveHome()?.capsules?.length}>
        <CapsulesPreview
          capsules={effectiveHome()?.capsules}
          session={props.context.session}
          refreshHome={props.context.refreshHome}
          openHostRoute={props.context.openHostRoute}
        />
      </Show>
      <Show when={effectiveHome()?.chatTarget}>
        {(chatTarget) => (
          <QuickMemoryComposer
            spaceId={chatTarget().spaceId}
            session={props.context.session}
            workspaceEpoch={workspaceEpoch()}
            refreshHome={props.context.refreshHome}
            openHostRoute={props.context.openHostRoute}
          />
        )}
      </Show>
      <Show when={activeSectionError("memories")}>
        {(message) => (
          <HomeSectionErrorCard
            title="Memory"
            message={message()}
            retrying={Boolean(retryingSections().memories)}
            onRetry={() => void retrySection("memories")}
          />
        )}
      </Show>
      <Show when={effectiveHome()?.memories?.length}>
        <MemoryPreview
          memories={effectiveHome()?.memories}
          session={props.context.session}
          workspaceEpoch={workspaceEpoch()}
          refreshHome={props.context.refreshHome}
          openHostRoute={props.context.openHostRoute}
        />
      </Show>
      <Show when={activeSectionError("apps")}>
        {(message) => (
          <HomeSectionErrorCard
            title="Installed apps"
            message={message()}
            retrying={Boolean(retryingSections().apps)}
            onRetry={() => void retrySection("apps")}
          />
        )}
      </Show>
      <Show when={effectiveHome()?.apps?.length}>
        <InstalledAppsPreview
          apps={effectiveHome()?.apps ?? []}
          openHostRoute={props.context.openHostRoute}
          openExternalUrl={props.context.openExternalUrl}
        />
      </Show>
      <Show when={homeSnapshot()}>
        <NotificationsInboxPreview
          initialNotifications={initialNotifications()}
          initialCursor={initialNotificationsCursor()}
          session={props.context.session}
          workspaceEpoch={workspaceEpoch()}
          refreshHome={props.context.refreshHome}
          onNotificationMarkedRead={decrementUnreadMetric}
          onAllNotificationsMarkedRead={() => updateUnreadMetric(0)}
          openHostRoute={props.context.openHostRoute}
        />
      </Show>
      <NotificationSettingsPreview
        session={props.context.session}
        workspaceEpoch={workspaceEpoch()}
        openHostRoute={props.context.openHostRoute}
      />
    </>
  );
}

function HomeSectionErrorCard(props: {
  readonly title: string;
  readonly message: string;
  readonly retrying: boolean;
  readonly onRetry: () => void;
}) {
  return (
    <section class="preview-section" aria-label={`${props.title} unavailable`}>
      <div class="preview-section-toolbar">
        <div>
          <h3>{props.title}</h3>
          <small>{props.message}</small>
        </div>
        <button
          type="button"
          class="text-button"
          disabled={props.retrying}
          onClick={props.onRetry}
        >
          {props.retrying ? "Retrying" : "Retry"}
        </button>
      </div>
    </section>
  );
}

type TakosMobileThreadPreview = NonNullable<
  TakosMobileHome["recentThreads"]
>[number];

type TakosMobileAgentTaskPreview = NonNullable<
  TakosMobileHome["agentTasks"]
>[number];

type TakosMobileMemoryPreview = NonNullable<
  TakosMobileHome["memories"]
>[number];

type TakosMobileAppPreview = NonNullable<TakosMobileHome["apps"]>[number];

type TakosMobileAppLaunchTarget = TakosMobileAppPreview["launchTarget"];

type TakosMobileCapsulePreview = NonNullable<
  TakosMobileHome["capsules"]
>[number];

interface AgentTaskActionState {
  readonly status?: TakosMobileAgentTaskStatus;
  readonly message?: string;
  readonly loading?: TakosMobileAgentTaskStatus;
}

interface CapsuleActionState {
  readonly loading?: "plan" | "apply" | "remove";
  readonly message?: string;
  readonly plan?: TakosMobileGitCapsulePlan;
}

function QuickAppInstallComposer(props: {
  readonly spaceId: string;
  readonly session: Parameters<typeof planTakosMobileGitCapsule>[0]["session"];
  readonly workspaceEpoch: number;
  readonly refreshHome: () => Promise<void>;
  readonly openHostRoute: (path: string) => Promise<void>;
}) {
  const [gitUrl, setGitUrl] = createSignal("");
  const [ref, setRef] = createSignal("main");
  const [modulePath, setModulePath] = createSignal(".");
  const [status, setStatus] = createSignal("");
  const [plan, setPlan] = createSignal<TakosMobileGitCapsulePlan | undefined>();
  const [lastCapsuleId, setLastCapsuleId] = createSignal<string | undefined>();
  const [action, setAction] = createSignal<"plan" | "apply" | undefined>();

  createEffect(
    on(
      () => props.workspaceEpoch,
      () => {
        setGitUrl("");
        setRef("main");
        setModulePath(".");
        setStatus("");
        setPlan(undefined);
        setLastCapsuleId(undefined);
        setAction(undefined);
      },
      { defer: true },
    ),
  );
  const canPlan = () =>
    canSubmitMobileText({ value: gitUrl(), disabled: Boolean(action()) }) &&
    canSubmitMobileText({ value: ref(), disabled: Boolean(action()) }) &&
    canSubmitMobileText({ value: modulePath(), disabled: Boolean(action()) });
  const canApply = () => Boolean(plan()) && !action();

  function resetPlan() {
    setPlan(undefined);
    setLastCapsuleId(undefined);
  }

  async function submitPlan(event: SubmitEvent) {
    event.preventDefault();
    if (!canPlan()) return;
    setAction("plan");
    setStatus("");
    resetPlan();
    try {
      const nextPlan = await planTakosMobileGitCapsule({
        session: props.session,
        spaceId: props.spaceId,
        source: {
          url: gitUrl(),
          ref: ref(),
          path: modulePath(),
        },
      });
      setPlan(nextPlan);
      setStatus(
        nextPlan.title ? `Plan ready for ${nextPlan.title}.` : "Plan ready.",
      );
    } catch (error) {
      setStatus(mobileErrorMessage(error, "Failed to plan install."));
    } finally {
      setAction(undefined);
    }
  }

  async function applyInstall() {
    const currentPlan = plan();
    if (!currentPlan || !canApply()) return;
    setAction("apply");
    setStatus("");
    try {
      const result = await applyTakosMobileCapsulePlan({
        session: props.session,
        plan: currentPlan,
      });
      setStatus(
        result.status
          ? `Install ${formatStatus(result.status)}.`
          : "Install queued.",
      );
      setPlan(undefined);
      setGitUrl("");
      setLastCapsuleId(result.capsuleId);
      await props.refreshHome();
    } catch (error) {
      setStatus(mobileErrorMessage(error, "Failed to install app."));
    } finally {
      setAction(undefined);
    }
  }

  return (
    <section class="compose-section" aria-label="Install app from Git URL">
      <h3>Install app</h3>
      <form
        class="compose-form capsule-compose-form"
        onSubmit={(event) => void submitPlan(event)}
      >
        <label class="compose-target capsule-source-url">
          <span>Git URL</span>
          <input
            name="app-git-url"
            type="url"
            value={gitUrl()}
            placeholder="https://github.com/example/app.git"
            disabled={Boolean(action())}
            onInput={(event) => {
              setGitUrl(event.currentTarget.value);
              resetPlan();
            }}
          />
        </label>
        <label class="compose-target">
          <span>Ref</span>
          <input
            name="app-ref"
            value={ref()}
            placeholder="main"
            disabled={Boolean(action())}
            onInput={(event) => {
              setRef(event.currentTarget.value);
              resetPlan();
            }}
          />
        </label>
        <label class="compose-target">
          <span>Path</span>
          <input
            name="app-module-path"
            value={modulePath()}
            placeholder="."
            disabled={Boolean(action())}
            onInput={(event) => {
              setModulePath(event.currentTarget.value);
              resetPlan();
            }}
          />
        </label>
        <div class="compose-footer capsule-compose-footer">
          <button
            type="button"
            class="text-button"
            onClick={() => void props.openHostRoute("/new")}
          >
            Host Center
          </button>
          <div class="capsule-compose-actions">
            <button type="submit" class="text-button" disabled={!canPlan()}>
              {action() === "plan" ? "Planning" : "Plan"}
            </button>
            <button
              type="button"
              class="primary"
              disabled={!canApply()}
              onClick={() => void applyInstall()}
            >
              {action() === "apply" ? "Installing" : "Install"}
            </button>
          </div>
        </div>
        <Show when={plan()}>
          {(currentPlan) => (
            <div class="capsule-plan" aria-label="Capsule plan">
              <strong>{currentPlan().title ?? "Planned app"}</strong>
              <small>
                {currentPlan().source.ref}
                {currentPlan().source.path
                  ? ` / ${currentPlan().source.path}`
                  : ""}
              </small>
            </div>
          )}
        </Show>
        <Show when={status()}>
          {(message) => <p class="status">{message()}</p>}
        </Show>
        <Show when={Boolean(lastCapsuleId())}>
          <button
            type="button"
            class="text-button compose-open"
            onClick={() => void props.openHostRoute("/apps")}
          >
            Open Capsule
          </button>
        </Show>
      </form>
    </section>
  );
}

function CapsulesPreview(props: {
  readonly capsules?: readonly TakosMobileCapsulePreview[];
  readonly session: Parameters<
    typeof planTakosMobileCapsuleUpdate
  >[0]["session"];
  readonly refreshHome: () => Promise<void>;
  readonly openHostRoute: (path: string) => Promise<void>;
}) {
  return (
    <section class="preview-section" aria-label="Capsules">
      <div class="preview-section-toolbar">
        <div>
          <h3>Capsules</h3>
          <small>{props.capsules?.length ?? 0} managed</small>
        </div>
        <button
          type="button"
          class="text-button"
          onClick={() => void props.openHostRoute("/apps")}
        >
          Open apps
        </button>
      </div>
      <ul class="preview-list">
        <For each={props.capsules}>
          {(capsule) => (
            <li>
              <CapsuleLifecycleCard
                capsule={capsule}
                session={props.session}
                refreshHome={props.refreshHome}
                openHostRoute={props.openHostRoute}
              />
            </li>
          )}
        </For>
      </ul>
    </section>
  );
}

function CapsuleLifecycleCard(props: {
  readonly capsule: TakosMobileCapsulePreview;
  readonly session: Parameters<
    typeof planTakosMobileCapsuleUpdate
  >[0]["session"];
  readonly refreshHome: () => Promise<void>;
  readonly openHostRoute: (path: string) => Promise<void>;
}) {
  const [state, setState] = createSignal<CapsuleActionState>({});
  const [updateRef, setUpdateRef] = createSignal(
    props.capsule.source?.ref ?? "main",
  );
  const [modulePath, setModulePath] = createSignal(
    props.capsule.source?.path ?? ".",
  );
  const canPlanUpdate = () =>
    Boolean(props.capsule.source) &&
    canSubmitMobileText({
      value: updateRef(),
      disabled: Boolean(state().loading),
    }) &&
    canSubmitMobileText({
      value: modulePath(),
      disabled: Boolean(state().loading),
    });

  async function planUpdate() {
    const source = props.capsule.source;
    if (!source || !canPlanUpdate()) return;
    setState({ loading: "plan" });
    try {
      const plan = await planTakosMobileCapsuleUpdate({
        session: props.session,
        spaceId: props.capsule.spaceId,
        capsuleId: props.capsule.id,
        source: {
          url: source.url,
          ref: updateRef(),
          path: modulePath(),
        },
      });
      setState({ plan, message: "Plan ready." });
    } catch (error) {
      setState({
        message: mobileErrorMessage(error, "Failed to plan update."),
      });
    }
  }

  async function applyUpdate() {
    const plan = state().plan;
    if (!plan || state().loading) return;
    setState((current) => ({ ...current, loading: "apply" }));
    try {
      const result = await applyTakosMobileCapsulePlan({
        session: props.session,
        plan,
      });
      setState({
        message: result.status
          ? `Update ${formatStatus(result.status)}.`
          : "Update queued.",
      });
      await props.refreshHome();
    } catch (error) {
      setState((current) => ({
        ...current,
        loading: undefined,
        message: mobileErrorMessage(error, "Failed to apply update."),
      }));
    }
  }

  async function removeCapsule() {
    if (state().loading) return;
    if (!confirmMobileAction({ message: `Remove ${props.capsule.name}?` })) {
      return;
    }
    setState({ loading: "remove" });
    try {
      const result = await removeTakosMobileCapsule({
        session: props.session,
        spaceId: props.capsule.spaceId,
        capsuleId: props.capsule.id,
      });
      setState({
        message: result.status
          ? `Remove ${formatStatus(result.status)}.`
          : "Destroy plan queued.",
      });
      await props.refreshHome();
    } catch (error) {
      setState({
        message: mobileErrorMessage(error, "Failed to remove Capsule."),
      });
    }
  }

  return (
    <div class="preview-item capsule-card">
      <div class="preview-content">
        <strong>{props.capsule.name}</strong>
        <div class="preview-inline-meta">
          <Show when={props.capsule.source?.url}>
            {(gitUrl) => <span>{sourceDisplayName(gitUrl())}</span>}
          </Show>
        </div>
      </div>
      <div class="preview-badge-stack">
        <Show when={props.capsule.status}>
          {(status) => (
            <span class="preview-badge">{formatStatus(status())}</span>
          )}
        </Show>
        <Show when={props.capsule.source?.ref}>
          {(ref) => (
            <span class="preview-badge preview-badge-muted">{ref()}</span>
          )}
        </Show>
      </div>
      <div class="capsule-update">
        <label class="compose-target">
          <span>Update ref</span>
          <input
            name={`update-ref-${props.capsule.id}`}
            value={updateRef()}
            disabled={Boolean(state().loading)}
            onInput={(event) => {
              setUpdateRef(event.currentTarget.value);
              setState((current) => ({ ...current, plan: undefined }));
            }}
          />
        </label>
        <label class="compose-target">
          <span>Path</span>
          <input
            name={`update-path-${props.capsule.id}`}
            value={modulePath()}
            disabled={Boolean(state().loading)}
            onInput={(event) => {
              setModulePath(event.currentTarget.value);
              setState((current) => ({ ...current, plan: undefined }));
            }}
          />
        </label>
      </div>
      <div class="capsule-actions">
        <button
          type="button"
          class="text-button"
          onClick={() => void props.openHostRoute(props.capsule.routePath)}
        >
          Details
        </button>
        <button
          type="button"
          class="text-button"
          disabled={!canPlanUpdate()}
          onClick={() => void planUpdate()}
        >
          {state().loading === "plan" ? "Planning" : "Plan update"}
        </button>
        <button
          type="button"
          class="text-button"
          disabled={!state().plan || Boolean(state().loading)}
          onClick={() => void applyUpdate()}
        >
          {state().loading === "apply" ? "Applying" : "Apply update"}
        </button>
        <button
          type="button"
          class="text-button"
          disabled={Boolean(state().loading)}
          onClick={() => void removeCapsule()}
        >
          {state().loading === "remove" ? "Removing" : "Remove"}
        </button>
        <Show when={state().message}>
          {(message) => (
            <small class="capsule-action-status">{message()}</small>
          )}
        </Show>
      </div>
    </div>
  );
}

function QuickAgentTaskComposer(props: {
  readonly spaceId: string;
  readonly session: Parameters<typeof createTakosMobileAgentTask>[0]["session"];
  readonly workspaceEpoch: number;
  readonly refreshHome: () => Promise<void>;
  readonly openHostRoute: (path: string) => Promise<void>;
}) {
  const [title, setTitle] = createSignal("");
  const [description, setDescription] = createSignal("");
  const [priority, setPriority] =
    createSignal<TakosMobileAgentTaskPriority>("medium");
  const [status, setStatus] = createSignal("");
  const [lastTaskRoute, setLastTaskRoute] = createSignal<string | undefined>();
  const [submitting, setSubmitting] = createSignal(false);

  createEffect(
    on(
      () => props.workspaceEpoch,
      () => {
        setTitle("");
        setDescription("");
        setPriority("medium");
        setStatus("");
        setLastTaskRoute(undefined);
        setSubmitting(false);
      },
      { defer: true },
    ),
  );
  const titleRemaining = () => mobileTextRemaining(title(), 240);
  const descriptionRemaining = () => mobileTextRemaining(description(), 4000);
  const canCreate = () =>
    canSubmitMobileText({
      value: title(),
      disabled: submitting(),
      maxLength: 240,
    });

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!canCreate()) return;
    setSubmitting(true);
    setStatus("");
    setLastTaskRoute(undefined);
    try {
      const task = await createTakosMobileAgentTask({
        session: props.session,
        spaceId: props.spaceId,
        title: title(),
        description: description(),
        priority: priority(),
        createThread: true,
      });
      setTitle("");
      setDescription("");
      setStatus("Task created.");
      setLastTaskRoute(task.routePath);
      await props.refreshHome();
    } catch (error) {
      setStatus(mobileErrorMessage(error, "Failed to create task."));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section class="compose-section" aria-label="Create agent task">
      <h3>Quick task</h3>
      <form
        class="compose-form task-compose-form"
        onSubmit={(event) => void submit(event)}
      >
        <label class="compose-target">
          <span>Task title</span>
          <input
            name="task-title"
            value={title()}
            maxLength={240}
            placeholder="What should the agent work on?"
            disabled={submitting()}
            onInput={(event) => setTitle(event.currentTarget.value)}
          />
        </label>
        <label class="compose-target">
          <span>Priority</span>
          <select
            name="task-priority"
            value={priority()}
            disabled={submitting()}
            onChange={(event) =>
              setPriority(
                event.currentTarget.value as TakosMobileAgentTaskPriority,
              )
            }
          >
            <option value="low">Low</option>
            <option value="medium">Medium</option>
            <option value="high">High</option>
            <option value="urgent">Urgent</option>
          </select>
        </label>
        <textarea
          name="task-description"
          value={description()}
          maxLength={4000}
          placeholder="Add context, constraints, or success criteria"
          disabled={submitting()}
          onInput={(event) => setDescription(event.currentTarget.value)}
        />
        <div class="compose-footer">
          <small>
            {titleRemaining()} title / {descriptionRemaining()} details
          </small>
          <button type="submit" class="primary" disabled={!canCreate()}>
            {submitting() ? "Creating" : "Create"}
          </button>
        </div>
        <Show when={status()}>
          {(message) => <p class="status">{message()}</p>}
        </Show>
        <Show when={lastTaskRoute()}>
          {(routePath) => (
            <button
              type="button"
              class="text-button compose-open"
              onClick={() => void props.openHostRoute(routePath())}
            >
              Open task chat
            </button>
          )}
        </Show>
      </form>
    </section>
  );
}

function QuickMemoryComposer(props: {
  readonly spaceId: string;
  readonly session: Parameters<typeof createTakosMobileMemory>[0]["session"];
  readonly workspaceEpoch: number;
  readonly refreshHome: () => Promise<void>;
  readonly openHostRoute: (path: string) => Promise<void>;
}) {
  const [content, setContent] = createSignal("");
  const [category, setCategory] = createSignal("");
  const [type, setType] =
    createSignal<TakosMobileMemoryPreview["type"]>("semantic");
  const [status, setStatus] = createSignal("");
  const [lastMemoryRoute, setLastMemoryRoute] = createSignal<
    string | undefined
  >();
  const [submitting, setSubmitting] = createSignal(false);

  createEffect(
    on(
      () => props.workspaceEpoch,
      () => {
        setContent("");
        setCategory("");
        setType("semantic");
        setStatus("");
        setLastMemoryRoute(undefined);
        setSubmitting(false);
      },
      { defer: true },
    ),
  );
  const remaining = () => mobileTextRemaining(content(), 100000);
  const canSave = () =>
    canSubmitMobileText({
      value: content(),
      disabled: submitting(),
      maxLength: 100000,
    });

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!canSave()) return;
    setSubmitting(true);
    setStatus("");
    setLastMemoryRoute(undefined);
    try {
      const memory = await createTakosMobileMemory({
        session: props.session,
        spaceId: props.spaceId,
        content: content(),
        category: category(),
        type: type(),
      });
      setContent("");
      setCategory("");
      setStatus("Memory saved.");
      setLastMemoryRoute(memory.routePath);
      await props.refreshHome();
    } catch (error) {
      setStatus(mobileErrorMessage(error, "Failed to save memory."));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <MobileComposeSection title="Quick memory" ariaLabel="Save memory">
      <MobileComposeForm
        class="memory-compose-form"
        onSubmit={(event) => void submit(event)}
      >
        <MobileComposeField label="Memory type">
          <select
            name="memory-type"
            value={type()}
            disabled={submitting()}
            onChange={(event) =>
              setType(
                event.currentTarget.value as TakosMobileMemoryPreview["type"],
              )
            }
          >
            <option value="semantic">Knowledge</option>
            <option value="episode">Episode</option>
            <option value="procedural">Procedure</option>
          </select>
        </MobileComposeField>
        <MobileComposeField label="Category">
          <input
            name="memory-category"
            value={category()}
            maxLength={80}
            placeholder="project, preference, procedure"
            disabled={submitting()}
            onInput={(event) => setCategory(event.currentTarget.value)}
          />
        </MobileComposeField>
        <textarea
          name="memory-content"
          value={content()}
          maxLength={100000}
          placeholder="What should Takos remember?"
          disabled={submitting()}
          onInput={(event) => setContent(event.currentTarget.value)}
        />
        <MobileComposeFooter detail={remaining()}>
          <button type="submit" class="primary" disabled={!canSave()}>
            {submitting() ? "Saving" : "Save"}
          </button>
        </MobileComposeFooter>
        <Show when={status()}>
          {(message) => <p class="status">{message()}</p>}
        </Show>
        <Show when={lastMemoryRoute()}>
          {(routePath) => (
            <button
              type="button"
              class="text-button compose-open"
              onClick={() => void props.openHostRoute(routePath())}
            >
              Open memory
            </button>
          )}
        </Show>
      </MobileComposeForm>
    </MobileComposeSection>
  );
}

function QuickChatComposer(props: {
  readonly home: TakosMobileHome | undefined;
  readonly homeInvalidated?: boolean;
  readonly populatedThreadEvent?: {
    readonly threadId: string;
    readonly version: number;
  };
  readonly session: Parameters<
    typeof createTakosMobileChatMessage
  >[0]["session"];
  readonly workspaceEpoch: number;
  readonly refreshHome: () => Promise<void>;
  readonly openHostRoute: (path: string) => Promise<void>;
}) {
  const [draft, setDraft] = createSignal("");
  const [draftRevision, setDraftRevision] = createSignal(0);
  const [selectedThreadId, setSelectedThreadId] = createSignal<
    string | undefined
  >(undefined);
  const [pendingCreatedThreadId, setPendingCreatedThreadId] = createSignal<
    string | undefined
  >(undefined);
  const [pendingRetries, setPendingRetries] = createSignal<
    Record<string, PendingChatRetry>
  >({});
  const [status, setStatus] = createSignal("");
  const [submitting, setSubmitting] = createSignal(false);
  const [lastThreadRoute, setLastThreadRoute] = createSignal<
    string | undefined
  >();
  const [lastRun, setLastRun] = createSignal<
    TakosMobileRunSummary | undefined
  >();
  const [lastRunSubmittedMessageId, setLastRunSubmittedMessageId] =
    createSignal<string | undefined>();
  const [runEvents, setRunEvents] = createSignal<
    readonly TakosMobileRunEvent[]
  >([]);
  const [runTranscript, setRunTranscript] = createSignal<
    readonly RunTranscriptItem[]
  >([]);
  const [assistantPreview, setAssistantPreview] = createSignal("");
  const [runEventCursor, setRunEventCursor] = createSignal(0);
  const [runStatusMessage, setRunStatusMessage] = createSignal("");
  const [runAction, setRunAction] = createSignal<"refresh" | "cancel">();
  const [watchingRun, setWatchingRun] = createSignal(false);
  let runEventPollInFlight = false;
  let runActionGeneration = 0;
  let chatTargetSelectRef: HTMLSelectElement | undefined;
  const availableThreads = () =>
    props.home?.threadList ?? props.home?.recentThreads ?? [];
  const selectedThread = () => {
    const selected = selectedThreadId();
    if (!selected || selected === NEW_CHAT_THREAD_VALUE) return undefined;
    return availableThreads().find((thread) => thread.id === selected);
  };
  const hasHiddenThreadSelection = () => {
    const selected = selectedThreadId();
    return Boolean(
      !props.home && selected && selected !== NEW_CHAT_THREAD_VALUE,
    );
  };
  const remaining = () => mobileTextRemaining(draft(), 20000);
  const canSend = () =>
    !props.homeInvalidated &&
    !hasHiddenThreadSelection() &&
    canSubmitMobileText({
      value: draft(),
      disabled: submitting(),
      maxLength: 20000,
    });
  const targetLabel = () =>
    selectedThread()?.title ?? props.home?.chatTarget?.spaceName ?? "workspace";

  createEffect(
    on(
      () => props.workspaceEpoch,
      () => {
        runActionGeneration += 1;
        setDraft("");
        setDraftRevision((value) => value + 1);
        setSelectedThreadId(undefined);
        setPendingCreatedThreadId(undefined);
        setPendingRetries({});
        setStatus("");
        setSubmitting(false);
        setLastThreadRoute(undefined);
        setLastRun(undefined);
        setLastRunSubmittedMessageId(undefined);
        setRunEvents([]);
        setRunTranscript([]);
        setAssistantPreview("");
        setRunEventCursor(0);
        setRunStatusMessage("");
        setRunAction(undefined);
        setWatchingRun(false);
      },
      { defer: true },
    ),
  );

  // Retire any empty-thread placeholder pointing at a thread once another
  // composer (inline reply / transcript reply) persists a message to it.
  createEffect(
    on(
      () => props.populatedThreadEvent,
      (event) => {
        if (!event) return;
        setPendingRetries((previous) =>
          pruneEmptyThreadPlaceholders(previous, event.threadId),
        );
      },
      { defer: true },
    ),
  );

  createEffect(() => {
    // Skip selection reconciliation while home is undefined (or chats have not
    // loaded yet) so a transient refreshHome() failure never resets selection
    // back to New chat.
    if (!props.home) return;
    const threads = props.home.threadList ?? props.home.recentThreads;
    if (threads === undefined) return;
    const pendingCreated = pendingCreatedThreadId();
    if (
      pendingCreated &&
      threads.some((thread) => thread.id === pendingCreated)
    ) {
      setPendingCreatedThreadId(undefined);
    }
    const current = selectedThreadId();
    const resolved = resolveQuickChatSelectedThreadId(
      current,
      threads,
      pendingCreated,
    );
    if (resolved !== current) {
      setSelectedThreadId(resolved);
    }
  });

  // Re-sync the native <select> value whenever <For> replaces option nodes on
  // refreshHome(), so the visible selection always matches selectedThreadId().
  createEffect(() => {
    availableThreads();
    const nextValue = selectedThreadId() ?? NEW_CHAT_THREAD_VALUE;
    if (chatTargetSelectRef && chatTargetSelectRef.value !== nextValue) {
      chatTargetSelectRef.value = nextValue;
    }
  });

  const activeWatchRunId = createMemo(() => {
    const run = lastRun();
    if (!run || isTakosMobileRunTerminalStatus(run.status)) return undefined;
    return run.id;
  });

  createEffect(() => {
    const runId = activeWatchRunId();
    const epoch = props.workspaceEpoch;
    if (!runId) {
      setWatchingRun(false);
      return;
    }
    setWatchingRun(true);
    const controller = new AbortController();
    let fallbackTimer: number | undefined;
    const startPollingFallback = () => {
      if (
        fallbackTimer !== undefined ||
        controller.signal.aborted ||
        props.workspaceEpoch !== epoch
      ) {
        return;
      }
      const poll = () => void pollRunEvents(runId, epoch);
      queueMicrotask(poll);
      fallbackTimer = window.setInterval(poll, 3000);
    };
    void streamRunEvents(runId, epoch, controller.signal, startPollingFallback);
    onCleanup(() => {
      controller.abort();
      if (fallbackTimer !== undefined) {
        window.clearInterval(fallbackTimer);
      }
      setWatchingRun(false);
    });
  });

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!canSend()) return;
    const content = draft().trim();
    const submittedRevision = draftRevision();
    const startedEpoch = props.workspaceEpoch;
    const selected = selectedThreadId();
    const targetThreadId =
      !selected || selected === NEW_CHAT_THREAD_VALUE ? undefined : selected;
    const retryTargetKey = chatRetryTargetKey(targetThreadId);
    const matchedRetry = resolveChatRetryProgressForTarget(
      pendingRetries(),
      targetThreadId,
      content,
    );
    const resume = matchedRetry?.progress;
    const retryEntryKey = matchedRetry?.key ?? retryTargetKey;
    const retryEntryTargetThreadId =
      matchedRetry?.key === NEW_CHAT_THREAD_VALUE ? undefined : targetThreadId;
    setSubmitting(true);
    setStatus("");
    setLastThreadRoute(undefined);
    setLastRun(undefined);
    setLastRunSubmittedMessageId(undefined);
    setRunEvents([]);
    setRunTranscript([]);
    setAssistantPreview("");
    setRunEventCursor(0);
    setRunStatusMessage("");
    try {
      const result = await createTakosMobileChatMessage({
        session: props.session,
        content,
        spaceId: resume?.spaceId ?? props.home?.chatTarget?.spaceId,
        threadId: resume?.threadId ?? targetThreadId,
        resume,
        onProgress: (progress) => {
          if (props.workspaceEpoch !== startedEpoch) return;
          setPendingRetries((previous) => {
            const cleaned =
              progress.threadId && (progress.messageSent || progress.messageId)
                ? pruneEmptyThreadPlaceholders(previous, progress.threadId)
                : previous;
            return {
              ...cleaned,
              [retryEntryKey]: {
                targetThreadId: retryEntryTargetThreadId,
                content,
                progress,
              },
            };
          });
        },
      });
      if (props.workspaceEpoch !== startedEpoch) return;
      setPendingRetries((previous) =>
        prunePendingRetriesAfterSuccess(previous, {
          succeededKey: retryEntryKey,
          threadId: result.threadId,
        }),
      );
      if (shouldClearDraftAfterSend(draftRevision(), submittedRevision)) {
        setDraft("");
      }
      if (!availableThreads().some((thread) => thread.id === result.threadId)) {
        setPendingCreatedThreadId(result.threadId);
      }
      setSelectedThreadId(result.threadId);
      setLastThreadRoute(result.routePath);
      runActionGeneration += 1;
      setRunAction(undefined);
      if (result.runId) {
        setLastRunSubmittedMessageId(result.messageId);
        setLastRun({
          id: result.runId,
          threadId: result.threadId,
          status: "queued",
        });
        setStatus("Sent. Run queued.");
      } else {
        setLastRunSubmittedMessageId(undefined);
        setStatus("Sent.");
      }
      await props.refreshHome();
    } catch (error) {
      if (props.workspaceEpoch !== startedEpoch) return;
      if (error instanceof TakosMobileChatSendError) {
        setPendingRetries((previous) => {
          const cleaned =
            error.progress.threadId &&
            (error.progress.messageSent || error.progress.messageId)
              ? pruneEmptyThreadPlaceholders(previous, error.progress.threadId)
              : previous;
          return {
            ...cleaned,
            [retryEntryKey]: {
              targetThreadId: retryEntryTargetThreadId,
              content,
              progress: error.progress,
            },
          };
        });
        if (error.progress.spaceId && error.progress.threadId) {
          setLastThreadRoute(
            `/chat/${encodeURIComponent(error.progress.spaceId)}/${encodeURIComponent(error.progress.threadId)}`,
          );
        }
      }
      setStatus(mobileErrorMessage(error, "Failed to send."));
    } finally {
      if (props.workspaceEpoch === startedEpoch) {
        setSubmitting(false);
      }
    }
  }

  async function pollRunEvents(runId: string, startedEpoch: number) {
    if (runEventPollInFlight || runAction()) return;
    if (props.workspaceEpoch !== startedEpoch) return;
    const currentRun = lastRun();
    if (
      !currentRun ||
      currentRun.id !== runId ||
      isTakosMobileRunTerminalStatus(currentRun.status)
    ) {
      return;
    }
    runEventPollInFlight = true;
    try {
      const page = await loadTakosMobileRunEvents({
        session: props.session,
        runId,
        lastEventId: runEventCursor(),
      });
      if (props.workspaceEpoch !== startedEpoch) return;
      await applyRunEventBatch(runId, page.events, page.lastEventId);
      await applyRunStatus(runId, page.runStatus, startedEpoch);
    } catch (error) {
      if (props.workspaceEpoch === startedEpoch && lastRun()?.id === runId) {
        setRunStatusMessage(mobileErrorMessage(error, "Failed to watch run."));
      }
    } finally {
      runEventPollInFlight = false;
    }
  }

  async function streamRunEvents(
    runId: string,
    startedEpoch: number,
    signal: AbortSignal,
    startPollingFallback: () => void,
  ) {
    try {
      const result = await watchTakosMobileRunEventStream({
        session: props.session,
        runId,
        lastEventId: untrack(() => runEventCursor()),
        signal,
        onEvent: (event) => applyRunEvent(runId, event, startedEpoch),
      });
      if (
        signal.aborted ||
        props.workspaceEpoch !== startedEpoch ||
        lastRun()?.id !== runId
      ) {
        return;
      }
      setRunEventCursor(result.lastEventId);
      if (result.terminalStatus) {
        await applyRunStatus(runId, result.terminalStatus, startedEpoch);
        return;
      }
      startPollingFallback();
    } catch (error) {
      if (
        signal.aborted ||
        props.workspaceEpoch !== startedEpoch ||
        lastRun()?.id !== runId
      ) {
        return;
      }
      setRunStatusMessage(
        `${mobileErrorMessage(error, "Run stream unavailable")}. Watching by polling.`,
      );
      startPollingFallback();
    }
  }

  async function applyRunEvent(
    runId: string,
    event: TakosMobileRunEvent,
    startedEpoch: number,
  ) {
    if (props.workspaceEpoch !== startedEpoch) return;
    await applyRunEventBatch(runId, [event], event.id);
    if (event.status) {
      await applyRunStatus(runId, event.status, startedEpoch);
    }
  }

  async function applyRunEventBatch(
    runId: string,
    events: readonly TakosMobileRunEvent[],
    lastEventId: number,
  ) {
    const latestRun = lastRun();
    if (
      events.length === 0 ||
      !latestRun ||
      latestRun.id !== runId ||
      isTakosMobileRunTerminalStatus(latestRun.status)
    ) {
      return;
    }
    setRunEventCursor((cursor) => Math.max(cursor, lastEventId));
    setRunEvents((previous) => mergeRecentRunEvents(previous, events));
    const transcriptItems = events.flatMap(runTranscriptItemFromEvent);
    if (transcriptItems.length > 0) {
      setRunTranscript((previous) =>
        mergeRecentTranscriptItems(previous, transcriptItems),
      );
      const assistantText = [...transcriptItems]
        .reverse()
        .find((item) => item.role === "assistant")?.text;
      if (assistantText) {
        setAssistantPreview(assistantText);
      }
    }
  }

  async function applyRunStatus(
    runId: string,
    status: TakosMobileRunSummary["status"],
    startedEpoch: number,
  ) {
    if (props.workspaceEpoch !== startedEpoch) return;
    const latestRun = lastRun();
    if (!latestRun || latestRun.id !== runId) return;
    if (
      isTakosMobileRunTerminalStatus(latestRun.status) &&
      !isTakosMobileRunTerminalStatus(status)
    ) {
      return;
    }
    if (latestRun.status !== status) {
      setLastRun({ ...latestRun, status });
      setRunStatusMessage(`Run ${formatStatus(status)}.`);
    }
    if (isTakosMobileRunTerminalStatus(status)) {
      await refreshAssistantPreviewFromThread(
        latestRun.threadId,
        runId,
        startedEpoch,
        lastRunSubmittedMessageId(),
      );
      if (props.workspaceEpoch === startedEpoch && lastRun()?.id === runId) {
        await props.refreshHome();
      }
    }
  }

  async function refreshRun() {
    const run = lastRun();
    if (!run || runAction()) return;
    const startedEpoch = props.workspaceEpoch;
    const actionGeneration = ++runActionGeneration;
    setRunAction("refresh");
    setRunStatusMessage("");
    try {
      const updated = await loadTakosMobileRunStatus({
        session: props.session,
        runId: run.id,
      });
      const current = lastRun();
      if (props.workspaceEpoch !== startedEpoch || current?.id !== run.id) {
        return;
      }
      if (
        isTakosMobileRunTerminalStatus(current.status) &&
        !isTakosMobileRunTerminalStatus(updated.status)
      ) {
        return;
      }
      setLastRun(updated);
      setRunStatusMessage(`Run ${formatStatus(updated.status)}.`);
      if (isTakosMobileRunTerminalStatus(updated.status)) {
        await refreshAssistantPreviewFromThread(
          updated.threadId ?? run.threadId,
          run.id,
          startedEpoch,
          lastRunSubmittedMessageId(),
        );
      }
      if (props.workspaceEpoch === startedEpoch && lastRun()?.id === run.id) {
        await props.refreshHome();
      }
    } catch (error) {
      if (props.workspaceEpoch === startedEpoch && lastRun()?.id === run.id) {
        setRunStatusMessage(
          mobileErrorMessage(error, "Failed to refresh run."),
        );
      }
    } finally {
      if (
        props.workspaceEpoch === startedEpoch &&
        runActionGeneration === actionGeneration
      ) {
        setRunAction(undefined);
      }
    }
  }

  async function cancelRun() {
    const run = lastRun();
    if (!run || runAction() || isTakosMobileRunTerminalStatus(run.status)) {
      return;
    }
    const startedEpoch = props.workspaceEpoch;
    const actionGeneration = ++runActionGeneration;
    setRunAction("cancel");
    setRunStatusMessage("");
    try {
      await cancelTakosMobileRun({
        session: props.session,
        runId: run.id,
      });
      const current = lastRun();
      if (props.workspaceEpoch !== startedEpoch || current?.id !== run.id) {
        return;
      }
      setLastRun({ ...current, status: "cancelled" });
      setRunStatusMessage("Run cancelled.");
      await props.refreshHome();
    } catch (error) {
      if (props.workspaceEpoch === startedEpoch && lastRun()?.id === run.id) {
        setRunStatusMessage(mobileErrorMessage(error, "Failed to cancel run."));
      }
    } finally {
      if (
        props.workspaceEpoch === startedEpoch &&
        runActionGeneration === actionGeneration
      ) {
        setRunAction(undefined);
      }
    }
  }

  async function refreshAssistantPreviewFromThread(
    threadId: string | undefined,
    runId: string,
    startedEpoch: number,
    submittedMessageId: string | undefined,
  ) {
    if (!threadId || !submittedMessageId) return;
    const startedSession = props.session;
    const isStillCurrent = () =>
      props.workspaceEpoch === startedEpoch && lastRun()?.id === runId;
    try {
      const assistantMessages = await loadRunAssistantMessagesAfterSubmission({
        submittedMessageId,
        shouldContinue: isStillCurrent,
        loadPage: ({ limit, offset, latest }) =>
          loadTakosMobileThreadMessages({
            session: startedSession,
            threadId,
            limit,
            offset,
            latest,
          }),
      });
      if (!isStillCurrent()) {
        return;
      }
      if (assistantMessages.length === 0) {
        return;
      }
      const assistantMessage = assistantMessages[assistantMessages.length - 1];
      setAssistantPreview(assistantMessage.text);
      setRunTranscript(
        assistantMessages
          .map(runTranscriptItemFromThreadMessage)
          .slice(-4),
      );
    } catch {
      // Keep the event-derived preview when timeline refresh is unavailable.
    }
  }

  return (
    <section class="compose-section" aria-label="Send chat message">
      <h3>Quick chat</h3>
      <form class="compose-form" onSubmit={(event) => void submit(event)}>
        <Show when={availableThreads().length}>
          <label class="compose-target">
            <span>Chat target</span>
            <select
              ref={chatTargetSelectRef}
              name="chat-target"
              value={selectedThreadId() ?? NEW_CHAT_THREAD_VALUE}
              disabled={submitting()}
              onChange={(event) => {
                setPendingCreatedThreadId(undefined);
                setSelectedThreadId(event.currentTarget.value);
              }}
            >
              <option
                value={NEW_CHAT_THREAD_VALUE}
                selected={
                  (selectedThreadId() ?? NEW_CHAT_THREAD_VALUE) ===
                  NEW_CHAT_THREAD_VALUE
                }
              >
                New chat
              </option>
              <For each={availableThreads()}>
                {(thread) => (
                  <option
                    value={thread.id}
                    selected={thread.id === selectedThreadId()}
                  >
                    {thread.title}
                  </option>
                )}
              </For>
            </select>
          </label>
        </Show>
        <textarea
          id="takos-mobile-chat-message"
          name="chat-message"
          value={draft()}
          maxLength={20000}
          placeholder={`Message ${targetLabel()}`}
          disabled={submitting()}
          onInput={(event) => {
            const nextValue = event.currentTarget.value;
            setDraft(nextValue);
            setDraftRevision((value) => value + 1);
            const selected = selectedThreadId();
            const currentKey = chatRetryTargetKey(
              !selected || selected === NEW_CHAT_THREAD_VALUE
                ? undefined
                : selected,
            );
            setPendingRetries((previous) => {
              const current = previous[currentKey];
              const updated = updateChatRetryOnDraftEdit(current, nextValue);
              if (updated === current) return previous;
              const next = { ...previous };
              if (updated) next[currentKey] = updated;
              else delete next[currentKey];
              return next;
            });
          }}
        />
        <div class="compose-footer">
          <small>{remaining()}</small>
          <button type="submit" class="primary" disabled={!canSend()}>
            {submitting() ? "Sending" : "Send"}
          </button>
        </div>
        <Show when={status()}>
          {(message) => <p class="status">{message()}</p>}
        </Show>
        <Show when={lastThreadRoute()}>
          {(routePath) => (
            <button
              type="button"
              class="text-button compose-open"
              onClick={() => void props.openHostRoute(routePath())}
            >
              Open chat
            </button>
          )}
        </Show>
        <Show when={lastRun()}>
          {(run) => (
            <div class="compose-run-status" aria-label="Run status">
              <div>
                <strong>Run {formatStatus(run().status)}</strong>
                <Show when={run().error}>{(error) => <p>{error()}</p>}</Show>
                <Show when={run().output}>{(output) => <p>{output()}</p>}</Show>
                <Show when={run().completedAt ?? run().startedAt}>
                  {(timestamp) => (
                    <small>{formatMobilePreviewDate(timestamp())}</small>
                  )}
                </Show>
                <Show when={watchingRun()}>
                  <small>Watching run events</small>
                </Show>
              </div>
              <Show when={runEvents().length}>
                <ul class="compose-run-events" aria-label="Recent run events">
                  <For each={runEvents()}>
                    {(event) => (
                      <li>
                        <span>{formatRunEventType(event.type)}</span>
                        <Show when={event.status}>
                          {(status) => <em>{formatStatus(status())}</em>}
                        </Show>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
              <Show when={assistantPreview()}>
                {(preview) => (
                  <div class="compose-assistant-preview">
                    <span>Assistant</span>
                    <p>{preview()}</p>
                  </div>
                )}
              </Show>
              <Show when={runTranscript().length > 1}>
                <ol
                  class="compose-transcript"
                  aria-label="Assistant transcript"
                >
                  <For each={runTranscript()}>
                    {(item) => (
                      <li>
                        <span>{formatRunTranscriptRole(item.role)}</span>
                        <p>{item.text}</p>
                      </li>
                    )}
                  </For>
                </ol>
              </Show>
              <div class="compose-run-actions">
                <button
                  type="button"
                  class="text-button"
                  disabled={Boolean(runAction())}
                  onClick={() => void refreshRun()}
                >
                  {runAction() === "refresh" ? "Refreshing" : "Refresh run"}
                </button>
                <Show when={!isTakosMobileRunTerminalStatus(run().status)}>
                  <button
                    type="button"
                    class="text-button"
                    disabled={Boolean(runAction())}
                    onClick={() => void cancelRun()}
                  >
                    {runAction() === "cancel" ? "Cancelling" : "Cancel run"}
                  </button>
                </Show>
                <Show when={runStatusMessage()}>
                  {(message) => (
                    <small class="run-action-status">{message()}</small>
                  )}
                </Show>
              </div>
            </div>
          )}
        </Show>
      </form>
    </section>
  );
}

interface RunTranscriptItem {
  readonly id: string;
  readonly role: TakosMobileRunEventMessageRole;
  readonly text: string;
  readonly createdAt?: string;
}

function mergeRecentRunEvents(
  previous: readonly TakosMobileRunEvent[],
  next: readonly TakosMobileRunEvent[],
): readonly TakosMobileRunEvent[] {
  const byId = new Map<number, TakosMobileRunEvent>();
  for (const event of previous) byId.set(event.id, event);
  for (const event of next) byId.set(event.id, event);
  return Array.from(byId.values())
    .sort((a, b) => a.id - b.id)
    .slice(-4);
}

function runTranscriptItemFromEvent(
  event: TakosMobileRunEvent,
): readonly RunTranscriptItem[] {
  if (!event.messageRole || !event.messageText) return [];
  return [
    {
      id: `event:${event.id}`,
      role: event.messageRole,
      text: event.messageText,
      createdAt: event.createdAt,
    },
  ];
}

function runTranscriptItemFromThreadMessage(
  message: TakosMobileThreadMessagePreview,
): RunTranscriptItem {
  return {
    id: message.id ?? `thread:${message.sequence ?? message.text}`,
    role: message.role,
    text: message.text,
    createdAt: message.createdAt,
  };
}

function mergeRecentTranscriptItems(
  previous: readonly RunTranscriptItem[],
  next: readonly RunTranscriptItem[],
): readonly RunTranscriptItem[] {
  const byId = new Map<string, RunTranscriptItem>();
  for (const item of previous) byId.set(item.id, item);
  for (const item of next) byId.set(item.id, item);
  return Array.from(byId.values()).slice(-4);
}

function ThreadTranscriptBrowser(props: {
  readonly home: TakosMobileHome | undefined;
  readonly session: Parameters<
    typeof loadTakosMobileThreadTranscript
  >[0]["session"];
  readonly workspaceEpoch: number;
  readonly onThreadPopulated?: (threadId: string) => void;
  readonly openHostRoute: (path: string) => Promise<void>;
}) {
  const [selectedThreadId, setSelectedThreadId] = createSignal("");
  const [threadDetails, setThreadDetails] = createSignal<
    Record<string, ThreadDetailState>
  >({});
  const [localMessages, setLocalMessages] = createSignal<
    Record<string, readonly TakosMobileThreadMessagePreview[]>
  >({});
  const [replyDrafts, setReplyDrafts] = createSignal<Record<string, string>>(
    {},
  );
  const [replyDraftRevisions, setReplyDraftRevisions] = createSignal<
    Record<string, number>
  >({});
  const [replyStatuses, setReplyStatuses] = createSignal<
    Record<string, string>
  >({});
  const [lastReplyRoutes, setLastReplyRoutes] = createSignal<
    Record<string, string>
  >({});
  const [submittingThreads, setSubmittingThreads] = createSignal<
    Record<string, boolean>
  >({});
  const [pendingRetries, setPendingRetries] = createSignal<
    Record<string, PendingChatRetry>
  >({});
  const loadRequestVersions = new Map<string, number>();
  let transcriptSelectRef: HTMLSelectElement | undefined;

  createEffect(
    on(
      () => props.workspaceEpoch,
      () => {
        loadRequestVersions.clear();
        setSelectedThreadId("");
        setThreadDetails({});
        setLocalMessages({});
        setReplyDrafts({});
        setReplyDraftRevisions({});
        setReplyStatuses({});
        setLastReplyRoutes({});
        setSubmittingThreads({});
        setPendingRetries({});
      },
      { defer: true },
    ),
  );

  const threads = () => props.home?.threadList ?? [];
  const selectedThread = () =>
    threads().find((thread) => thread.id === selectedThreadId());
  const detailState = () => {
    const thread = selectedThread();
    return thread ? (threadDetails()[thread.id] ?? {}) : {};
  };
  const visibleThreadMessages = () => {
    const thread = selectedThread();
    if (!thread) return [];
    return mergeThreadMessages(
      detailState().messages ?? thread.recentMessages ?? [],
      localMessages()[thread.id] ?? [],
    );
  };

  createEffect(() => {
    const available = threads();
    const selected = selectedThreadId();
    if (available.length === 0) {
      if (selected) setSelectedThreadId("");
      return;
    }
    if (!selected || !available.some((thread) => thread.id === selected)) {
      setSelectedThreadId(available[0].id);
    }
  });

  // Re-sync the native <select> value whenever <For> replaces option nodes.
  createEffect(() => {
    threads();
    const selected = selectedThreadId();
    if (transcriptSelectRef && transcriptSelectRef.value !== selected) {
      transcriptSelectRef.value = selected;
    }
  });

  // Prune confirmed local messages when refreshed home previews include them.
  createEffect(
    on(
      () => props.home?.threadList,
      (list) => {
        if (!list?.length) return;
        setLocalMessages((previous) => {
          let changed = false;
          const next: Record<string, readonly TakosMobileThreadMessagePreview[]> =
            { ...previous };
          for (const thread of list) {
            const currentLocal = next[thread.id];
            if (!currentLocal?.length || !thread.recentMessages?.length) {
              continue;
            }
            const pruned = pruneConfirmedLocalMessages(
              currentLocal,
              thread.recentMessages,
            );
            if (pruned !== currentLocal) {
              changed = true;
              if (pruned.length === 0) delete next[thread.id];
              else next[thread.id] = pruned;
            }
          }
          return changed ? next : previous;
        });
      },
      { defer: true },
    ),
  );

  function selectThread(threadId: string) {
    setSelectedThreadId(threadId);
  }

  function setThreadReplyDraft(threadId: string, value: string) {
    setReplyDrafts((previous) => ({ ...previous, [threadId]: value }));
    setReplyDraftRevisions((previous) => ({
      ...previous,
      [threadId]: (previous[threadId] ?? 0) + 1,
    }));
    setPendingRetries((previous) => {
      const updated = updateChatRetryOnDraftEdit(previous[threadId], value);
      if (updated === previous[threadId]) return previous;
      const next = { ...previous };
      if (updated) next[threadId] = updated;
      else delete next[threadId];
      return next;
    });
  }

  async function loadTranscript(mode: "latest" | "older") {
    const thread = selectedThread();
    if (!thread) return;
    const threadId = thread.id;
    const current = threadDetails()[threadId] ?? {};
    if (!canStartThreadDetailLoad(current, mode)) return;
    const startedEpoch = props.workspaceEpoch;
    const requestVersion = (loadRequestVersions.get(threadId) ?? 0) + 1;
    loadRequestVersions.set(threadId, requestVersion);
    setThreadDetails((previous) => ({
      ...previous,
      [threadId]: {
        ...(previous[threadId] ?? current),
        status: "",
        loading: mode === "latest",
        loadingOlder: mode === "older",
      },
    }));
    try {
      const page =
        mode === "latest"
          ? await loadTakosMobileThreadTranscript({
              session: props.session,
              threadId,
              limit: current.limit,
            })
          : await loadTakosMobileThreadMessages({
              session: props.session,
              threadId,
              limit: current.limit ?? 20,
              offset: current.nextOlderOffset,
              fullText: true,
            });
      if (
        props.workspaceEpoch !== startedEpoch ||
        loadRequestVersions.get(threadId) !== requestVersion
      ) {
        return;
      }
      setThreadDetails((previous) => ({
        ...previous,
        [threadId]: applyThreadDetailPageResult(
          previous[threadId] ?? {},
          page,
          mode,
        ),
      }));
      setLocalMessages((previous) => {
        const currentLocal = previous[threadId];
        if (!currentLocal?.length) return previous;
        const pruned = pruneConfirmedLocalMessages(currentLocal, page.messages);
        if (pruned === currentLocal) return previous;
        const next = { ...previous };
        if (pruned.length === 0) delete next[threadId];
        else next[threadId] = pruned;
        return next;
      });
    } catch (error) {
      if (
        props.workspaceEpoch !== startedEpoch ||
        loadRequestVersions.get(threadId) !== requestVersion
      ) {
        return;
      }
      setThreadDetails((previous) => ({
        ...previous,
        [threadId]: applyThreadDetailLoadError(
          previous[threadId] ?? current,
          mobileErrorMessage(error, "Failed to load messages."),
        ),
      }));
    }
  }

  async function submitReply(threadId: string) {
    const draft = replyDrafts()[threadId] ?? "";
    if (
      !canSubmitMobileText({
        value: draft,
        disabled: Boolean(submittingThreads()[threadId]),
        maxLength: 20000,
      })
    ) {
      return;
    }
    const content = draft.trim();
    const submittedRevision = replyDraftRevisions()[threadId] ?? 0;
    const startedEpoch = props.workspaceEpoch;
    const resume = resolveChatRetryProgress(
      pendingRetries()[threadId],
      threadId,
      content,
    );
    setSubmittingThreads((previous) => ({ ...previous, [threadId]: true }));
    setReplyStatuses((previous) => ({ ...previous, [threadId]: "" }));
    setLastReplyRoutes((previous) => {
      const next = { ...previous };
      delete next[threadId];
      return next;
    });
    try {
      const result = await createTakosMobileChatMessage({
        session: props.session,
        content,
        spaceId: resume?.spaceId ?? props.home?.chatTarget?.spaceId,
        threadId: resume?.threadId ?? threadId,
        resume,
        onProgress: (progress) => {
          if (props.workspaceEpoch !== startedEpoch) return;
          if (progress.messageSent || progress.messageId) {
            props.onThreadPopulated?.(progress.threadId ?? threadId);
          }
          setPendingRetries((previous) => ({
            ...previous,
            [threadId]: { targetThreadId: threadId, content, progress },
          }));
        },
      });
      if (props.workspaceEpoch !== startedEpoch) return;
      props.onThreadPopulated?.(result.threadId);
      setPendingRetries((previous) => {
        const next = { ...previous };
        delete next[threadId];
        return next;
      });
      if (
        shouldClearDraftAfterSend(
          replyDraftRevisions()[threadId],
          submittedRevision,
        )
      ) {
        setReplyDrafts((previous) => ({ ...previous, [threadId]: "" }));
      }
      setReplyStatuses((previous) => ({ ...previous, [threadId]: "Sent." }));
      setLastReplyRoutes((previous) => ({
        ...previous,
        [threadId]: result.routePath,
      }));
      setLocalMessages((previous) => ({
        ...previous,
        [threadId]: mergeThreadMessages(previous[threadId] ?? [], [
          createLocalUserMessage({
            messageId: result.messageId,
            text: content,
          }),
        ]),
      }));
    } catch (error) {
      if (props.workspaceEpoch !== startedEpoch) return;
      if (error instanceof TakosMobileChatSendError) {
        if (error.progress.messageSent || error.progress.messageId) {
          props.onThreadPopulated?.(error.progress.threadId ?? threadId);
        }
        setPendingRetries((previous) => ({
          ...previous,
          [threadId]: {
            targetThreadId: threadId,
            content,
            progress: error.progress,
          },
        }));
      }
      setReplyStatuses((previous) => ({
        ...previous,
        [threadId]: mobileErrorMessage(error, "Failed to send."),
      }));
    } finally {
      if (props.workspaceEpoch === startedEpoch) {
        setSubmittingThreads((previous) => ({
          ...previous,
          [threadId]: false,
        }));
      }
    }
  }

  return (
    <section
      class="preview-section thread-browser"
      aria-label="Chat transcript"
    >
      <div class="preview-section-toolbar">
        <div>
          <h3>Chat transcript</h3>
          <small>
            {formatActiveThreadsSummary(
              threads().length,
              props.home?.activeThreadCount,
            )}
          </small>
        </div>
        <Show when={selectedThread()}>
          {(thread) => (
            <button
              type="button"
              class="text-button chat-open-button"
              onClick={() => void props.openHostRoute(thread().routePath)}
            >
              Open chat
            </button>
          )}
        </Show>
      </div>
      <label class="compose-target thread-browser-select">
        <span>Thread</span>
        <select
          ref={transcriptSelectRef}
          name="thread-transcript-target"
          value={selectedThreadId()}
          onChange={(event) => selectThread(event.currentTarget.value)}
        >
          <For each={threads()}>
            {(thread) => (
              <option
                value={thread.id}
                selected={thread.id === selectedThreadId()}
              >
                {thread.title}
              </option>
            )}
          </For>
        </select>
      </label>
      <Show when={selectedThread()}>
        {(thread) => (
          <div class="thread-browser-panel">
            <div class="chat-thread-detail-actions">
              <button
                type="button"
                class="text-button chat-load-older-button"
                disabled={Boolean(
                  detailState().loading || detailState().loadingOlder,
                )}
                onClick={() => void loadTranscript("latest")}
              >
                {detailState().loading ? "Loading" : "Load latest"}
              </button>
              <Show when={detailState().hasOlder}>
                <button
                  type="button"
                  class="text-button chat-load-older-button"
                  disabled={Boolean(
                    detailState().loading || detailState().loadingOlder,
                  )}
                  onClick={() => void loadTranscript("older")}
                >
                  {detailState().loadingOlder ? "Loading" : "Load older"}
                </button>
              </Show>
              <Show when={typeof detailState().total === "number"}>
                <small>
                  {visibleThreadMessages().length} / {detailState().total}{" "}
                  messages
                </small>
              </Show>
              <Show when={thread().updatedAt}>
                {(updatedAt) => (
                  <small>{formatMobilePreviewDate(updatedAt())}</small>
                )}
              </Show>
            </div>
            <Show
              when={visibleThreadMessages().length}
              fallback={<p class="status">Load the latest transcript.</p>}
            >
              <ol class="thread-message-preview-list thread-browser-message-list">
                <For each={visibleThreadMessages()}>
                  {(message) => (
                    <li class={`thread-message thread-message-${message.role}`}>
                      <span>{formatMessageRole(message.role)}</span>
                      <p>{message.text}</p>
                      <Show when={message.createdAt}>
                        {(createdAt) => (
                          <small>{formatMobilePreviewDate(createdAt())}</small>
                        )}
                      </Show>
                    </li>
                  )}
                </For>
              </ol>
            </Show>
            <Show when={detailState().status}>
              {(message) => <p class="status">{message()}</p>}
            </Show>
            <ThreadInlineReplyComposer
              thread={thread()}
              draft={replyDrafts()[thread().id] ?? ""}
              status={replyStatuses()[thread().id] ?? ""}
              submitting={Boolean(submittingThreads()[thread().id])}
              setDraft={(value) => setThreadReplyDraft(thread().id, value)}
              submitReply={() => void submitReply(thread().id)}
              cancel={() => {
                const threadId = thread().id;
                setThreadReplyDraft(threadId, "");
                setReplyStatuses((previous) => ({ ...previous, [threadId]: "" }));
                setLastReplyRoutes((previous) => {
                  const next = { ...previous };
                  delete next[threadId];
                  return next;
                });
                setPendingRetries((previous) => {
                  const next = { ...previous };
                  delete next[threadId];
                  return next;
                });
              }}
            />
            <Show when={lastReplyRoutes()[thread().id]}>
              {(routePath) => (
                <button
                  type="button"
                  class="text-button chat-open-button"
                  onClick={() => void props.openHostRoute(routePath())}
                >
                  Open sent chat
                </button>
              )}
            </Show>
          </div>
        )}
      </Show>
    </section>
  );
}

function AgentTasksPreview(props: {
  readonly tasks?: readonly TakosMobileAgentTaskPreview[];
  readonly session: Parameters<
    typeof updateTakosMobileAgentTaskStatus
  >[0]["session"];
  readonly workspaceEpoch: number;
  readonly refreshHome: () => Promise<void>;
  readonly openHostRoute: (path: string) => Promise<void>;
}) {
  const [taskStates, setTaskStates] = createSignal<
    Record<string, AgentTaskActionState>
  >({});

  createEffect(
    on(
      () => props.workspaceEpoch,
      () => {
        setTaskStates({});
      },
      { defer: true },
    ),
  );

  // Clear non-loading optimistic overrides whenever refreshed server tasks arrive.
  createEffect(
    on(
      () => props.tasks,
      () => {
        setTaskStates((previous) => {
          let changed = false;
          const next: Record<string, AgentTaskActionState> = {};
          for (const [id, entry] of Object.entries(previous)) {
            if (entry.loading) next[id] = entry;
            else changed = true;
          }
          return changed ? next : previous;
        });
      },
      { defer: true },
    ),
  );

  function taskStatus(task: TakosMobileAgentTaskPreview): string | undefined {
    return taskStates()[task.id]?.status ?? task.status;
  }

  function taskMessage(task: TakosMobileAgentTaskPreview): string | undefined {
    return taskStates()[task.id]?.message;
  }

  function taskLoading(
    task: TakosMobileAgentTaskPreview,
  ): TakosMobileAgentTaskStatus | undefined {
    return taskStates()[task.id]?.loading;
  }

  async function updateTask(
    task: TakosMobileAgentTaskPreview,
    status: TakosMobileAgentTaskStatus,
  ) {
    if (taskLoading(task)) return;
    setTaskStates((previous) => ({
      ...previous,
      [task.id]: { ...previous[task.id], loading: status, message: undefined },
    }));
    try {
      const updated = await updateTakosMobileAgentTaskStatus({
        session: props.session,
        taskId: task.id,
        status,
      });
      setTaskStates((previous) => ({
        ...previous,
        [task.id]: {
          status: updated.status as TakosMobileAgentTaskStatus | undefined,
          loading: undefined,
          message: "Task updated.",
        },
      }));
      await props.refreshHome();
    } catch (error) {
      setTaskStates((previous) => ({
        ...previous,
        [task.id]: {
          ...previous[task.id],
          loading: undefined,
          message: mobileErrorMessage(error, "Failed to update task."),
        },
      }));
    }
  }

  return (
    <section class="preview-section" aria-label="Agent tasks">
      <h3>Agent tasks</h3>
      <ul class="preview-list">
        <For each={props.tasks}>
          {(task) => (
            <li>
              <div class="preview-item agent-task-preview-card">
                <button
                  type="button"
                  class="agent-task-open"
                  aria-label={`Open agent task: ${task.title}`}
                  onClick={() => void props.openHostRoute(task.routePath)}
                >
                  <AgentTaskPreviewContent
                    task={task}
                    status={taskStatus(task)}
                  />
                </button>
                <div class="agent-task-actions">
                  <Show
                    when={
                      taskStatus(task) !== "in_progress" &&
                      taskStatus(task) !== "completed" &&
                      taskStatus(task) !== "cancelled"
                    }
                  >
                    <button
                      type="button"
                      class="text-button"
                      disabled={Boolean(taskLoading(task))}
                      onClick={() => void updateTask(task, "in_progress")}
                    >
                      {taskLoading(task) === "in_progress"
                        ? "Starting"
                        : "Start"}
                    </button>
                  </Show>
                  <Show
                    when={
                      taskStatus(task) !== "completed" &&
                      taskStatus(task) !== "cancelled"
                    }
                  >
                    <button
                      type="button"
                      class="text-button"
                      disabled={Boolean(taskLoading(task))}
                      onClick={() => void updateTask(task, "completed")}
                    >
                      {taskLoading(task) === "completed" ? "Saving" : "Done"}
                    </button>
                  </Show>
                  <Show
                    when={
                      taskStatus(task) !== "blocked" &&
                      taskStatus(task) !== "completed" &&
                      taskStatus(task) !== "cancelled"
                    }
                  >
                    <button
                      type="button"
                      class="text-button"
                      disabled={Boolean(taskLoading(task))}
                      onClick={() => void updateTask(task, "blocked")}
                    >
                      {taskLoading(task) === "blocked" ? "Saving" : "Block"}
                    </button>
                  </Show>
                  <button
                    type="button"
                    class="text-button"
                    onClick={() => void props.openHostRoute(task.routePath)}
                  >
                    Open
                  </button>
                  <Show when={taskMessage(task)}>
                    {(message) => (
                      <small class="agent-task-action-status">
                        {message()}
                      </small>
                    )}
                  </Show>
                </div>
              </div>
            </li>
          )}
        </For>
      </ul>
    </section>
  );
}

function AgentTaskPreviewContent(props: {
  readonly task: TakosMobileAgentTaskPreview;
  readonly status?: string;
}) {
  return (
    <>
      <div class="preview-content">
        <strong>{props.task.title}</strong>
        <Show when={props.task.description}>
          {(description) => <p>{description()}</p>}
        </Show>
        <div class="preview-inline-meta">
          <Show when={props.task.threadTitle}>
            {(threadTitle) => <span>{threadTitle()}</span>}
          </Show>
          <Show when={props.task.updatedAt}>
            {(updatedAt) => <span>{formatMobilePreviewDate(updatedAt())}</span>}
          </Show>
        </div>
      </div>
      <div class="preview-badge-stack" aria-label="Task state">
        <Show when={props.status}>
          {(status) => (
            <span class="preview-badge">{formatStatus(status())}</span>
          )}
        </Show>
        <Show when={props.task.priority}>
          {(priority) => (
            <span class="preview-badge preview-badge-muted">
              {formatStatus(priority())}
            </span>
          )}
        </Show>
        <Show when={props.task.latestRunStatus}>
          {(status) => (
            <span class="preview-badge preview-badge-muted">
              Run {formatStatus(status())}
            </span>
          )}
        </Show>
      </div>
    </>
  );
}

function MemoryPreview(props: {
  readonly memories?: readonly TakosMobileMemoryPreview[];
  readonly session: Parameters<typeof deleteTakosMobileMemory>[0]["session"];
  readonly workspaceEpoch: number;
  readonly refreshHome: () => Promise<void>;
  readonly openHostRoute: (path: string) => Promise<void>;
}) {
  const [memoryStates, setMemoryStates] = createSignal<
    Record<string, { readonly message?: string; readonly deleting?: boolean }>
  >({});

  createEffect(
    on(
      () => props.workspaceEpoch,
      () => {
        setMemoryStates({});
      },
      { defer: true },
    ),
  );
  const memoryState = (memory: TakosMobileMemoryPreview) =>
    memoryStates()[memory.id] ?? {};

  async function deleteMemory(memory: TakosMobileMemoryPreview) {
    const state = memoryState(memory);
    if (state.deleting) return;
    setMemoryStates((current) => ({
      ...current,
      [memory.id]: { deleting: true },
    }));
    try {
      await deleteTakosMobileMemory({
        session: props.session,
        memoryId: memory.id,
      });
      setMemoryStates((current) => ({
        ...current,
        [memory.id]: { message: "Deleted." },
      }));
      await props.refreshHome();
    } catch (error) {
      setMemoryStates((current) => ({
        ...current,
        [memory.id]: {
          message: mobileErrorMessage(error, "Failed to delete memory."),
        },
      }));
    }
  }

  return (
    <section class="preview-section" aria-label="Memory">
      <h3>Memory</h3>
      <ul class="preview-list">
        <For each={props.memories}>
          {(memory) => (
            <li>
              <div class="preview-item memory-preview-card">
                <button
                  type="button"
                  class="memory-preview-open"
                  aria-label={`Open memory: ${memory.text}`}
                  onClick={() => void props.openHostRoute(memory.routePath)}
                >
                  <MemoryPreviewContent memory={memory} />
                </button>
                <div class="memory-preview-actions">
                  <button
                    type="button"
                    class="text-button"
                    onClick={() => void props.openHostRoute(memory.routePath)}
                  >
                    Open
                  </button>
                  <button
                    type="button"
                    class="text-button"
                    disabled={Boolean(memoryState(memory).deleting)}
                    onClick={() => void deleteMemory(memory)}
                  >
                    {memoryState(memory).deleting ? "Deleting" : "Delete"}
                  </button>
                  <Show when={memoryState(memory).message}>
                    {(message) => (
                      <small class="memory-action-status">{message()}</small>
                    )}
                  </Show>
                </div>
              </div>
            </li>
          )}
        </For>
      </ul>
    </section>
  );
}

function MemoryPreviewContent(props: {
  readonly memory: TakosMobileMemoryPreview;
}) {
  return (
    <>
      <div class="preview-content">
        <strong>{formatMemoryType(props.memory.type)}</strong>
        <p>{props.memory.text}</p>
        <div class="preview-inline-meta">
          <Show when={props.memory.category}>
            {(category) => <span>{category()}</span>}
          </Show>
          <Show when={props.memory.createdAt}>
            {(createdAt) => <span>{formatMobilePreviewDate(createdAt())}</span>}
          </Show>
        </div>
      </div>
      <Show when={props.memory.importance}>
        {(importance) => (
          <span class="preview-badge">{Math.round(importance() * 100)}%</span>
        )}
      </Show>
    </>
  );
}

function RecentChatsPreview(props: {
  readonly home: TakosMobileHome | undefined;
  readonly session: Parameters<
    typeof createTakosMobileChatMessage
  >[0]["session"];
  readonly workspaceEpoch: number;
  readonly onThreadPopulated?: (threadId: string) => void;
  readonly openHostRoute: (path: string) => Promise<void>;
}) {
  const [replyingToThreadId, setReplyingToThreadId] = createSignal<
    string | undefined
  >();
  const [replyDrafts, setReplyDrafts] = createSignal<Record<string, string>>(
    {},
  );
  const [replyDraftRevisions, setReplyDraftRevisions] = createSignal<
    Record<string, number>
  >({});
  const [replyStatuses, setReplyStatuses] = createSignal<
    Record<string, string>
  >({});
  const [lastReplyRoutes, setLastReplyRoutes] = createSignal<
    Record<string, string>
  >({});
  const [submittingThreads, setSubmittingThreads] = createSignal<
    Record<string, boolean>
  >({});
  const [pendingRetries, setPendingRetries] = createSignal<
    Record<string, PendingChatRetry>
  >({});
  const [localMessages, setLocalMessages] = createSignal<
    Record<string, readonly TakosMobileThreadMessagePreview[]>
  >({});
  const [threadDetails, setThreadDetails] = createSignal<
    Record<string, ThreadDetailState>
  >({});
  const [previewOverrides, setPreviewOverrides] = createSignal<
    Record<
      string,
      {
        readonly messages?: readonly TakosMobileThreadMessagePreview[];
        readonly loading?: boolean;
        readonly error?: string;
      }
    >
  >({});
  const loadRequestVersions = new Map<string, number>();

  createEffect(
    on(
      () => props.workspaceEpoch,
      () => {
        loadRequestVersions.clear();
        setReplyingToThreadId(undefined);
        setReplyDrafts({});
        setReplyDraftRevisions({});
        setReplyStatuses({});
        setLastReplyRoutes({});
        setSubmittingThreads({});
        setPendingRetries({});
        setLocalMessages({});
        setThreadDetails({});
        setPreviewOverrides({});
      },
      { defer: true },
    ),
  );

  let recentThreadsVersion = 0;

  // Retire stale preview overrides, invalidate/refresh cached thread details
  // whose latest message changed, and prune confirmed local replies whenever
  // fresh home recentThreads arrive.
  createEffect(
    on(
      () => props.home?.recentThreads,
      (recentThreads) => {
        recentThreadsVersion += 1;
        setPreviewOverrides({});
        if (!recentThreads?.length) return;
        const reconciled = reconcileThreadDetailsForRecentThreads(
          untrack(() => threadDetails()),
          recentThreads,
        );
        if (reconciled.changed) {
          setThreadDetails(reconciled.next);
        }
        for (const threadId of reconciled.invalidatedThreadIds) {
          loadRequestVersions.set(
            threadId,
            (loadRequestVersions.get(threadId) ?? 0) + 1,
          );
        }
        const details = reconciled.next;
        setLocalMessages((previous) => {
          let changed = false;
          const next: Record<string, readonly TakosMobileThreadMessagePreview[]> =
            { ...previous };
          for (const thread of recentThreads) {
            const currentLocal = next[thread.id];
            if (!currentLocal?.length || !thread.recentMessages?.length) {
              continue;
            }
            if (details[thread.id]?.messages?.length) {
              continue;
            }
            const pruned = pruneConfirmedLocalMessages(
              currentLocal,
              thread.recentMessages,
            );
            if (pruned !== currentLocal) {
              changed = true;
              if (pruned.length === 0) delete next[thread.id];
              else next[thread.id] = pruned;
            }
          }
          return changed ? next : previous;
        });
        for (const thread of reconciled.refreshThreads) {
          void loadThreadMessages(thread, "latest");
        }
      },
      { defer: true },
    ),
  );

  function setReplyDraft(threadId: string, value: string) {
    setReplyDrafts((previous) => ({
      ...previous,
      [threadId]: value,
    }));
    setReplyDraftRevisions((previous) => ({
      ...previous,
      [threadId]: (previous[threadId] ?? 0) + 1,
    }));
    setPendingRetries((previous) => {
      const updated = updateChatRetryOnDraftEdit(previous[threadId], value);
      if (updated === previous[threadId]) return previous;
      const next = { ...previous };
      if (updated) next[threadId] = updated;
      else delete next[threadId];
      return next;
    });
  }

  function detailState(thread: TakosMobileThreadPreview): ThreadDetailState {
    return threadDetails()[thread.id] ?? {};
  }

  function visibleThreadMessages(thread: TakosMobileThreadPreview) {
    const detail = detailState(thread);
    const previewOverride = previewOverrides()[thread.id];
    const base =
      detail.expanded && detail.messages
        ? detail.messages
        : (previewOverride?.messages ?? thread.recentMessages ?? []);
    return mergeThreadMessages(base, localMessages()[thread.id] ?? []);
  }

  function previewError(thread: TakosMobileThreadPreview): string | undefined {
    const override = previewOverrides()[thread.id];
    if (override) return override.error;
    return thread.previewError;
  }

  async function retryThreadPreview(thread: TakosMobileThreadPreview) {
    if (previewOverrides()[thread.id]?.loading) return;
    const startedEpoch = props.workspaceEpoch;
    const startedRecentVersion = recentThreadsVersion;
    setPreviewOverrides((previous) => ({
      ...previous,
      [thread.id]: { ...previous[thread.id], loading: true, error: undefined },
    }));
    try {
      const page = await loadTakosMobileThreadMessages({
        session: props.session,
        threadId: thread.id,
        limit: 5,
        latest: true,
      });
      if (
        props.workspaceEpoch !== startedEpoch ||
        recentThreadsVersion !== startedRecentVersion
      ) {
        return;
      }
      setPreviewOverrides((previous) => ({
        ...previous,
        [thread.id]: {
          messages: page.messages,
          loading: false,
          error: undefined,
        },
      }));
    } catch (error) {
      if (
        props.workspaceEpoch !== startedEpoch ||
        recentThreadsVersion !== startedRecentVersion
      ) {
        return;
      }
      setPreviewOverrides((previous) => ({
        ...previous,
        [thread.id]: {
          ...previous[thread.id],
          loading: false,
          error: mobileErrorMessage(error, "Failed to load chat preview."),
        },
      }));
    }
  }

  async function toggleThreadDetails(thread: TakosMobileThreadPreview) {
    const current = detailState(thread);
    if (current.expanded) {
      setThreadDetails((previous) => ({
        ...previous,
        [thread.id]: {
          ...(previous[thread.id] ?? current),
          expanded: false,
        },
      }));
      return;
    }
    setThreadDetails((previous) => ({
      ...previous,
      [thread.id]: {
        ...(previous[thread.id] ?? current),
        expanded: true,
      },
    }));
    if (!current.messages?.length || current.stale) {
      await loadThreadMessages(thread, "latest");
    }
  }

  async function loadThreadMessages(
    thread: TakosMobileThreadPreview,
    mode: "latest" | "older",
  ) {
    const current = detailState(thread);
    if (!canStartThreadDetailLoad(current, mode)) return;
    const startedEpoch = props.workspaceEpoch;
    const startedRecentVersion = recentThreadsVersion;
    const requestVersion = (loadRequestVersions.get(thread.id) ?? 0) + 1;
    loadRequestVersions.set(thread.id, requestVersion);
    setThreadDetails((previous) => ({
      ...previous,
      [thread.id]: {
        ...(previous[thread.id] ?? current),
        status: "",
        loading: mode === "latest",
        loadingOlder: mode === "older",
      },
    }));
    try {
      const page = await loadTakosMobileThreadMessages({
        session: props.session,
        threadId: thread.id,
        limit: current.limit ?? 8,
        offset: mode === "older" ? current.nextOlderOffset : undefined,
        latest: mode === "latest",
      });
      if (
        props.workspaceEpoch !== startedEpoch ||
        loadRequestVersions.get(thread.id) !== requestVersion
      ) {
        return;
      }
      let nextDetail: ThreadDetailState | undefined;
      setThreadDetails((previous) => {
        nextDetail = applyThreadDetailPageResult(
          previous[thread.id] ?? {},
          page,
          mode,
        );
        return {
          ...previous,
          [thread.id]: nextDetail,
        };
      });
      setLocalMessages((previous) => {
        const currentLocal = previous[thread.id];
        if (!currentLocal?.length) return previous;
        const pruned = pruneConfirmedLocalMessages(currentLocal, page.messages);
        if (pruned === currentLocal) return previous;
        const next = { ...previous };
        if (pruned.length === 0) delete next[thread.id];
        else next[thread.id] = pruned;
        return next;
      });
      const latestPreviewThread = props.home?.recentThreads?.find(
        (candidate) => candidate.id === thread.id,
      );
      if (
        mode === "latest" &&
        recentThreadsVersion !== startedRecentVersion &&
        latestPreviewThread &&
        isThreadDetailStaleForPreview(nextDetail, latestPreviewThread)
      ) {
        if (nextDetail?.expanded) {
          setThreadDetails((previous) => ({
            ...previous,
            [thread.id]: {
              ...(previous[thread.id] ?? nextDetail),
              stale: true,
            },
          }));
          void loadThreadMessages(latestPreviewThread, "latest");
        } else {
          setThreadDetails((previous) => {
            if (!previous[thread.id]) return previous;
            const next = { ...previous };
            delete next[thread.id];
            return next;
          });
        }
      } else if (nextDetail?.expanded && mode === "older" && nextDetail.stale) {
        void loadThreadMessages(latestPreviewThread ?? thread, "latest");
      }
    } catch (error) {
      if (
        props.workspaceEpoch !== startedEpoch ||
        loadRequestVersions.get(thread.id) !== requestVersion
      ) {
        return;
      }
      setThreadDetails((previous) => ({
        ...previous,
        [thread.id]: applyThreadDetailLoadError(
          previous[thread.id] ?? current,
          mobileErrorMessage(error, "Failed to load messages."),
        ),
      }));
    }
  }

  async function submitReply(thread: TakosMobileThreadPreview) {
    const threadId = thread.id;
    const draft = replyDrafts()[threadId] ?? "";
    if (
      !canSubmitMobileText({
        value: draft,
        disabled: Boolean(submittingThreads()[threadId]),
        maxLength: 20000,
      })
    ) {
      return;
    }
    const content = draft.trim();
    const submittedRevision = replyDraftRevisions()[threadId] ?? 0;
    const startedEpoch = props.workspaceEpoch;
    const resume = resolveChatRetryProgress(
      pendingRetries()[threadId],
      threadId,
      content,
    );
    setSubmittingThreads((previous) => ({ ...previous, [threadId]: true }));
    setReplyStatuses((previous) => ({ ...previous, [threadId]: "" }));
    setLastReplyRoutes((previous) => {
      const next = { ...previous };
      delete next[threadId];
      return next;
    });
    try {
      const result = await createTakosMobileChatMessage({
        session: props.session,
        content,
        spaceId: resume?.spaceId ?? props.home?.chatTarget?.spaceId,
        threadId: resume?.threadId ?? threadId,
        resume,
        onProgress: (progress) => {
          if (props.workspaceEpoch !== startedEpoch) return;
          if (progress.messageSent || progress.messageId) {
            props.onThreadPopulated?.(progress.threadId ?? threadId);
          }
          setPendingRetries((previous) => ({
            ...previous,
            [threadId]: { targetThreadId: threadId, content, progress },
          }));
        },
      });
      if (props.workspaceEpoch !== startedEpoch) return;
      props.onThreadPopulated?.(result.threadId);
      setPendingRetries((previous) => {
        const next = { ...previous };
        delete next[threadId];
        return next;
      });
      if (
        shouldClearDraftAfterSend(
          replyDraftRevisions()[threadId],
          submittedRevision,
        )
      ) {
        setReplyDrafts((previous) => ({ ...previous, [threadId]: "" }));
      }
      setReplyStatuses((previous) => ({
        ...previous,
        [threadId]: "Sent.",
      }));
      setLastReplyRoutes((previous) => ({
        ...previous,
        [threadId]: result.routePath,
      }));
      setLocalMessages((previous) => ({
        ...previous,
        [threadId]: mergeThreadMessages(previous[threadId] ?? [], [
          createLocalUserMessage({
            messageId: result.messageId,
            text: content,
            previewMaxLength: 140,
          }),
        ]),
      }));
    } catch (error) {
      if (props.workspaceEpoch !== startedEpoch) return;
      if (error instanceof TakosMobileChatSendError) {
        if (error.progress.messageSent || error.progress.messageId) {
          props.onThreadPopulated?.(error.progress.threadId ?? threadId);
        }
        setPendingRetries((previous) => ({
          ...previous,
          [threadId]: {
            targetThreadId: threadId,
            content,
            progress: error.progress,
          },
        }));
      }
      setReplyStatuses((previous) => ({
        ...previous,
        [threadId]: mobileErrorMessage(error, "Failed to send."),
      }));
    } finally {
      if (props.workspaceEpoch === startedEpoch) {
        setSubmittingThreads((previous) => ({
          ...previous,
          [threadId]: false,
        }));
      }
    }
  }

  return (
    <section class="preview-section" aria-label="Recent chats">
      <h3>Recent chats</h3>
      <ul class="preview-list">
        <For each={props.home?.recentThreads}>
          {(thread) => (
            <li>
              <div class="preview-item chat-preview-card">
                <button
                  type="button"
                  class="chat-preview-open"
                  aria-expanded={detailState(thread).expanded ?? false}
                  aria-label={`Show chat messages: ${thread.title}`}
                  onClick={() => void toggleThreadDetails(thread)}
                >
                  <div class="preview-content">
                    <strong>{thread.title}</strong>
                    <Show when={thread.updatedAt}>
                      {(updatedAt) => (
                        <small>{formatMobilePreviewDate(updatedAt())}</small>
                      )}
                    </Show>
                  </div>
                </button>
                <Show when={previewError(thread)}>
                  {(errorMessage) => (
                    <div class="chat-thread-detail-actions">
                      <small>{errorMessage()}</small>
                      <button
                        type="button"
                        class="text-button"
                        disabled={Boolean(previewOverrides()[thread.id]?.loading)}
                        onClick={() => void retryThreadPreview(thread)}
                      >
                        {previewOverrides()[thread.id]?.loading
                          ? "Retrying"
                          : "Retry preview"}
                      </button>
                    </div>
                  )}
                </Show>
                <Show when={visibleThreadMessages(thread).length}>
                  <ol class="thread-message-preview-list">
                    <For each={visibleThreadMessages(thread)}>
                      {(message) => (
                        <li
                          class={`thread-message thread-message-${message.role}`}
                        >
                          <span>{formatMessageRole(message.role)}</span>
                          <p>{message.text}</p>
                        </li>
                      )}
                    </For>
                  </ol>
                </Show>
                <Show when={detailState(thread).expanded}>
                  <div class="chat-thread-detail-actions">
                    <Show when={detailState(thread).loading}>
                      <p class="status">Loading messages.</p>
                    </Show>
                    <Show when={detailState(thread).hasOlder}>
                      <button
                        type="button"
                        class="text-button chat-load-older-button"
                        disabled={Boolean(
                          detailState(thread).loading ||
                            detailState(thread).loadingOlder,
                        )}
                        onClick={() => void loadThreadMessages(thread, "older")}
                      >
                        {detailState(thread).loadingOlder
                          ? "Loading"
                          : "Load older"}
                      </button>
                    </Show>
                    <Show when={typeof detailState(thread).total === "number"}>
                      <small>
                        {visibleThreadMessages(thread).length} /{" "}
                        {detailState(thread).total} messages
                      </small>
                    </Show>
                    <Show when={detailState(thread).status}>
                      {(message) => <p class="status">{message()}</p>}
                    </Show>
                  </div>
                </Show>
                <div class="chat-preview-actions">
                  <button
                    type="button"
                    class="text-button chat-reply-button"
                    aria-expanded={replyingToThreadId() === thread.id}
                    onClick={() =>
                      setReplyingToThreadId((current) =>
                        current === thread.id ? undefined : thread.id,
                      )
                    }
                  >
                    Reply
                  </button>
                  <button
                    type="button"
                    class="text-button chat-open-button"
                    onClick={() => void props.openHostRoute(thread.routePath)}
                  >
                    Open chat
                  </button>
                  <Show when={lastReplyRoutes()[thread.id]}>
                    {(routePath) => (
                      <button
                        type="button"
                        class="text-button chat-open-button"
                        onClick={() => void props.openHostRoute(routePath())}
                      >
                        Open chat
                      </button>
                    )}
                  </Show>
                </div>
                <Show when={replyingToThreadId() === thread.id}>
                  <ThreadInlineReplyComposer
                    thread={thread}
                    draft={replyDrafts()[thread.id] ?? ""}
                    status={replyStatuses()[thread.id] ?? ""}
                    submitting={Boolean(submittingThreads()[thread.id])}
                    setDraft={(value) => setReplyDraft(thread.id, value)}
                    submitReply={() => void submitReply(thread)}
                    cancel={() => setReplyingToThreadId(undefined)}
                  />
                </Show>
              </div>
            </li>
          )}
        </For>
      </ul>
    </section>
  );
}

function ThreadInlineReplyComposer(props: {
  readonly thread: TakosMobileThreadPreview;
  readonly draft: string;
  readonly status: string;
  readonly submitting: boolean;
  readonly setDraft: (value: string) => void;
  readonly submitReply: () => void;
  readonly cancel: () => void;
}) {
  const remaining = () => mobileTextRemaining(props.draft, 20000);
  const canReply = () =>
    canSubmitMobileText({
      value: props.draft,
      disabled: props.submitting,
      maxLength: 20000,
    });

  return (
    <form
      class="inline-chat-reply-form"
      aria-label={`Reply to chat: ${props.thread.title}`}
      onSubmit={(event) => {
        event.preventDefault();
        if (canReply()) props.submitReply();
      }}
    >
      <textarea
        name="thread-reply"
        value={props.draft}
        maxLength={20000}
        placeholder={`Reply to ${props.thread.title}`}
        disabled={props.submitting}
        onInput={(event) => props.setDraft(event.currentTarget.value)}
      />
      <div class="inline-chat-reply-footer">
        <small>{remaining()}</small>
        <div>
          <button
            type="button"
            class="text-button"
            disabled={props.submitting}
            onClick={props.cancel}
          >
            Cancel
          </button>
          <button type="submit" class="primary" disabled={!canReply()}>
            {props.submitting ? "Sending" : "Send"}
          </button>
        </div>
      </div>
      <Show when={props.status}>
        {(message) => <p class="status">{message()}</p>}
      </Show>
    </form>
  );
}

type TakosMobileNotificationPreview = NonNullable<
  TakosMobileHome["recentNotifications"]
>[number];

interface NotificationBulkState {
  readonly action?: "read";
  readonly status?: string;
  readonly error?: string;
}

function NotificationsInboxPreview(props: {
  readonly initialNotifications: readonly TakosMobileNotificationPreview[];
  readonly initialCursor?: TakosMobileNotificationsCursor;
  readonly session: Parameters<
    typeof markTakosMobileNotificationRead
  >[0]["session"];
  readonly workspaceEpoch: number;
  readonly refreshHome: () => Promise<void>;
  readonly onNotificationMarkedRead: () => void;
  readonly onAllNotificationsMarkedRead: () => void;
  readonly openHostRoute: (path: string) => Promise<void>;
}) {
  const [notifications, setNotifications] = createSignal<
    readonly TakosMobileNotificationPreview[]
  >([]);
  const [readState, setReadState] = createSignal<
    Record<string, NotificationReadState>
  >({});
  const [cursor, setCursor] = createSignal<
    TakosMobileNotificationsCursor | undefined
  >();
  const [hasLoadedMore, setHasLoadedMore] = createSignal(false);
  const [loadingMore, setLoadingMore] = createSignal(false);
  const [loadError, setLoadError] = createSignal<string | undefined>();
  const [bulkState, setBulkState] = createSignal<NotificationBulkState>({});
  let markAllGeneration = 0;
  let paginationGeneration = 0;

  createEffect(
    on(
      () => props.workspaceEpoch,
      () => {
        markAllGeneration += 1;
        paginationGeneration += 1;
        setNotifications(props.initialNotifications);
        setReadState({});
        setCursor(
          props.initialCursor ??
            resolveNotificationCursor(props.initialNotifications, 3),
        );
        setHasLoadedMore(false);
        setLoadingMore(false);
        setLoadError(undefined);
        setBulkState({});
      },
      { defer: true },
    ),
  );

  const initialNotificationsMemo = createMemo(() => props.initialNotifications);
  const initialCursorMemo = createMemo(() => props.initialCursor);

  // Only reconcile when initial notifications / cursor actually change;
  // track each memo individually so unrelated section retries never reset
  // pagination. Preserve the existing tail while overlapping, but reset both
  // list and pagination cursor when a refreshed head is disjoint from the
  // existing items so intervening arrivals are never skipped.
  createEffect(
    on(
      [initialNotificationsMemo, initialCursorMemo],
      ([fresh, initialCursor]) => {
        const preserveTail = untrack(() => hasLoadedMore() || loadingMore());
        const freshCursor =
          initialCursor ?? resolveNotificationCursor(fresh, 3);
        const reconciled = reconcileNotificationInboxRefresh({
          existing: untrack(() => notifications()),
          freshHead: fresh,
          preserveTail,
          currentCursor: untrack(() => cursor()),
          freshCursor,
        });
        if (reconciled.resetPagination) {
          paginationGeneration += 1;
          setHasLoadedMore(false);
          setLoadingMore(false);
        }
        setNotifications(reconciled.notifications);
        setCursor(reconciled.cursor);
        setReadState((previous) =>
          pruneResolvedNotificationReadStates(previous, fresh),
        );
        setLoadError(undefined);
      },
    ),
  );

  function notificationState(
    notification: TakosMobileNotificationPreview,
  ): NotificationReadState {
    const override = readState()[notification.id];
    return {
      unread: override?.unread ?? notification.unread,
      loading: override?.loading ?? false,
      error: override?.error,
    };
  }

  async function markRead(notification: TakosMobileNotificationPreview) {
    const current = notificationState(notification);
    if (!current.unread || current.loading || bulkState().action) return;
    const startedEpoch = props.workspaceEpoch;
    const startedMarkAllGeneration = markAllGeneration;
    setReadState((previous) => ({
      ...previous,
      [notification.id]: {
        unread: current.unread,
        loading: true,
      },
    }));
    try {
      await markTakosMobileNotificationRead({
        session: props.session,
        notificationId: notification.id,
      });
      if (props.workspaceEpoch !== startedEpoch) return;
      setReadState((previous) => ({
        ...previous,
        [notification.id]: {
          unread: false,
          loading: false,
        },
      }));
      if (markAllGeneration === startedMarkAllGeneration) {
        props.onNotificationMarkedRead();
        void props.refreshHome();
      }
    } catch (error) {
      if (props.workspaceEpoch !== startedEpoch) return;
      setReadState((previous) =>
        applyMarkReadFailure(previous, {
          notificationId: notification.id,
          previousUnread: current.unread,
          errorMessage: mobileErrorMessage(
            error,
            "Failed to mark notification read.",
          ),
          startedMarkAllGeneration,
          currentMarkAllGeneration: markAllGeneration,
        }),
      );
    }
  }

  async function markAllRead() {
    if (bulkState().action) return;
    const startedEpoch = props.workspaceEpoch;
    setBulkState({ action: "read" });
    try {
      await markAllTakosMobileNotificationsRead({
        session: props.session,
      });
      if (props.workspaceEpoch !== startedEpoch) return;
      markAllGeneration += 1;
      setNotifications((previous) =>
        previous.map((notification) => ({
          ...notification,
          unread: false,
        })),
      );
      setReadState({});
      setBulkState({ status: "All notifications marked read" });
      props.onAllNotificationsMarkedRead();
      void props.refreshHome();
    } catch (error) {
      if (props.workspaceEpoch !== startedEpoch) return;
      setBulkState({
        error: mobileErrorMessage(error, "Failed to mark notifications read."),
      });
    }
  }

  async function loadMore() {
    const pageCursor = cursor();
    if (!pageCursor || loadingMore()) return;
    const startedEpoch = props.workspaceEpoch;
    const startedMarkAllGeneration = markAllGeneration;
    const startedPaginationGeneration = paginationGeneration;
    setLoadingMore(true);
    setLoadError(undefined);
    try {
      const page = await loadTakosMobileNotificationsPage({
        session: props.session,
        limit: 10,
        cursor: pageCursor,
      });
      if (
        props.workspaceEpoch !== startedEpoch ||
        paginationGeneration !== startedPaginationGeneration
      ) {
        return;
      }
      setHasLoadedMore(true);
      setNotifications((previous) =>
        applyPaginatedNotifications(previous, page.notifications, {
          startedMarkAllGeneration,
          currentMarkAllGeneration: markAllGeneration,
        }),
      );
      setCursor(page.nextCursor);
    } catch (error) {
      if (
        props.workspaceEpoch !== startedEpoch ||
        paginationGeneration !== startedPaginationGeneration
      ) {
        return;
      }
      setLoadError(mobileErrorMessage(error, "Failed to load notifications."));
    } finally {
      if (
        props.workspaceEpoch === startedEpoch &&
        paginationGeneration === startedPaginationGeneration
      ) {
        setLoadingMore(false);
      }
    }
  }

  return (
    <section class="preview-section" aria-label="Notifications inbox">
      <div class="preview-section-toolbar">
        <div>
          <h3>Notifications</h3>
          <small>{notifications().length} loaded</small>
        </div>
        <div class="notification-inbox-toolbar-actions">
          <button
            type="button"
            class="text-button"
            disabled={Boolean(bulkState().action)}
            onClick={() => void markAllRead()}
          >
            {bulkState().action === "read" ? "Marking" : "Mark all read"}
          </button>
          <button
            type="button"
            class="text-button"
            onClick={() => void props.openHostRoute("/notifications")}
          >
            Open host
          </button>
        </div>
      </div>
      <Show when={bulkState().status}>
        {(message) => <p class="notification-action-status">{message()}</p>}
      </Show>
      <Show when={bulkState().error}>
        {(message) => <p class="notification-action-error">{message()}</p>}
      </Show>
      <Show
        when={notifications().length > 0}
        fallback={<p class="notification-inbox-empty">No notifications</p>}
      >
        <ul class="preview-list">
          <For each={notifications()}>
            {(notification) => (
              <li>
                <div class="preview-item notification-preview-card">
                  <button
                    type="button"
                    class="notification-preview-open"
                    aria-label={`Open notification: ${notification.title}`}
                    onClick={() =>
                      void props.openHostRoute(notification.routePath)
                    }
                  >
                    <NotificationPreviewContent notification={notification} />
                  </button>
                  <div class="notification-preview-actions">
                    <Show when={notificationState(notification).unread}>
                      <span class="preview-badge">Unread</span>
                      <button
                        type="button"
                        class="text-button notification-read-button"
                        disabled={
                          notificationState(notification).loading ||
                          Boolean(bulkState().action)
                        }
                        onClick={() => void markRead(notification)}
                      >
                        Mark read
                      </button>
                    </Show>
                    <Show when={notificationState(notification).error}>
                      {(message) => (
                        <small class="notification-action-error">
                          {message()}
                        </small>
                      )}
                    </Show>
                  </div>
                </div>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <div class="notification-inbox-footer">
        <Show when={cursor()}>
          <button
            type="button"
            class="text-button notification-load-more-button"
            disabled={loadingMore()}
            onClick={() => void loadMore()}
          >
            {loadingMore() ? "Loading" : "Load more"}
          </button>
        </Show>
        <Show when={loadError()}>
          {(message) => (
            <small class="notification-action-error">{message()}</small>
          )}
        </Show>
      </div>
    </section>
  );
}

function resolveNotificationCursor(
  notifications: readonly TakosMobileNotificationPreview[],
  pageSize: number,
): TakosMobileNotificationsCursor | undefined {
  if (notifications.length < pageSize) return undefined;
  const lastNotification = notifications[notifications.length - 1];
  if (!lastNotification?.createdAt) return undefined;
  return {
    before: lastNotification.createdAt,
    beforeId: lastNotification.id,
  };
}

function NotificationSettingsPreview(props: {
  readonly session: Parameters<
    typeof loadTakosMobileNotificationSettings
  >[0]["session"];
  readonly workspaceEpoch: number;
  readonly openHostRoute: (path: string) => Promise<void>;
}) {
  const [state, setState] = createSignal<NotificationSettingsState>({
    loading: true,
    savingKeys: {},
  });

  const coordinator = createNotificationSettingsCoordinator(
    {
      loadSettings: () =>
        loadTakosMobileNotificationSettings({ session: props.session }),
      updatePreference: ({ type, channel, enabled }) =>
        updateTakosMobileNotificationPreference({
          session: props.session,
          type,
          channel,
          enabled,
        }),
      setMutedUntil: (mutedUntil) =>
        setTakosMobileNotificationsMutedUntil({
          session: props.session,
          mutedUntil,
        }),
    },
    setState,
  );

  // Load settings initially and whenever the active workspace/account changes,
  // not on every refreshHome() token refresh.
  createEffect(
    on(
      () => props.workspaceEpoch,
      (epoch, previousEpoch) => {
        if (previousEpoch !== undefined) {
          coordinator.reset();
        }
        void coordinator.refresh();
      },
    ),
  );

  function setMute(minutes: number | null) {
    const mutedUntil =
      minutes === null
        ? undefined
        : new Date(Date.now() + minutes * 60 * 1000).toISOString();
    void coordinator.setMutedUntil(mutedUntil);
  }

  function togglePreference(
    type: TakosMobileNotificationType,
    channel: TakosMobileNotificationChannel,
  ) {
    void coordinator.togglePreference(type, channel);
  }

  return (
    <section class="preview-section" aria-label="Notification settings">
      <div class="preview-section-toolbar">
        <div>
          <h3>Notification settings</h3>
          <small>Push is limited to Agent run completion and failure.</small>
          <Show
            when={state().mutedUntil}
            fallback={<small>Alerts active</small>}
          >
            {(mutedUntil) => (
              <small>Muted until {formatMobilePreviewDate(mutedUntil())}</small>
            )}
          </Show>
        </div>
        <button
          type="button"
          class="text-button"
          onClick={() => void props.openHostRoute("/notifications")}
        >
          Open host
        </button>
      </div>
      <div class="notification-settings-actions">
        <button
          type="button"
          class="text-button"
          disabled={Boolean(state().savingKeys.mute)}
          onClick={() => setMute(60)}
        >
          Mute 1h
        </button>
        <button
          type="button"
          class="text-button"
          disabled={Boolean(state().savingKeys.mute)}
          onClick={() => setMute(8 * 60)}
        >
          Mute 8h
        </button>
        <button
          type="button"
          class="text-button"
          disabled={Boolean(state().savingKeys.mute)}
          onClick={() => setMute(null)}
        >
          Unmute
        </button>
        <button
          type="button"
          class="text-button"
          disabled={state().loading}
          onClick={() => void coordinator.refresh()}
        >
          Refresh
        </button>
      </div>
      <Show when={state().loading}>
        <p class="notification-settings-status">Loading settings</p>
      </Show>
      <Show when={state().preferences}>
        {(preferences) => (
          <div class="notification-preference-list">
            <For each={takosMobileNotificationTypes}>
              {(type) => (
                <div class="notification-preference-row">
                  <strong>{notificationTypeLabel(type)}</strong>
                  <div class="notification-preference-channels">
                    <For each={takosMobileNotificationChannels}>
                      {(channel) => {
                        const savingKey = () => `${type}:${channel}`;
                        const pushUnavailable = () =>
                          channel === "push" &&
                          !state().pushSupportedTypes?.includes(type);
                        return (
                          <label
                            title={
                              pushUnavailable()
                                ? "Takos push is available only for Agent run results."
                                : undefined
                            }
                          >
                            <input
                              type="checkbox"
                              checked={preferences()[type][channel]}
                              disabled={
                                Boolean(state().savingKeys[savingKey()]) ||
                                pushUnavailable()
                              }
                              onChange={() => togglePreference(type, channel)}
                            />
                            <span>{notificationChannelLabel(channel)}</span>
                          </label>
                        );
                      }}
                    </For>
                  </div>
                </div>
              )}
            </For>
          </div>
        )}
      </Show>
      <Show when={state().status}>
        {(message) => <p class="notification-settings-status">{message()}</p>}
      </Show>
      <Show when={state().error}>
        {(message) => <p class="notification-action-error">{message()}</p>}
      </Show>
    </section>
  );
}

function notificationTypeLabel(type: TakosMobileNotificationType): string {
  switch (type) {
    case "deploy.completed":
      return "Deploy completed";
    case "deploy.failed":
      return "Deploy failed";
    case "run.completed":
      return "Agent run completed";
    case "run.failed":
      return "Agent run failed";
    case "pr.review.requested":
      return "Review requested";
    case "pr.comment":
      return "Pull request comment";
    case "workspace.invite":
      return "Workspace invite";
    case "billing.quota_warning":
      return "Quota warning";
    case "security.new_login":
      return "New login";
  }
}

function notificationChannelLabel(
  channel: TakosMobileNotificationChannel,
): string {
  switch (channel) {
    case "in_app":
      return "In-app";
    case "email":
      return "Email";
    case "push":
      return "Push";
  }
}

function NotificationPreviewContent(props: {
  readonly notification: TakosMobileNotificationPreview;
}) {
  return (
    <div class="preview-content">
      <strong>{props.notification.title}</strong>
      <Show when={props.notification.body}>{(body) => <p>{body()}</p>}</Show>
      <Show when={props.notification.createdAt}>
        {(createdAt) => <small>{formatMobilePreviewDate(createdAt())}</small>}
      </Show>
    </div>
  );
}

function InstalledAppsPreview(props: {
  readonly apps: readonly TakosMobileAppPreview[];
  readonly openHostRoute: (path: string) => Promise<void>;
  readonly openExternalUrl: (url: string) => Promise<void>;
}) {
  const [expanded, setExpanded] = createSignal(false);
  const visibleApps = () =>
    expanded() ? props.apps : props.apps.slice(0, APP_PREVIEW_LIMIT);
  const hiddenCount = () => Math.max(0, props.apps.length - APP_PREVIEW_LIMIT);

  return (
    <MobilePreviewSection
      title="Installed apps"
      detail={`${props.apps.length} available`}
      actions={
        <button
          type="button"
          class="text-button"
          onClick={() => void props.openHostRoute("/apps")}
        >
          Open launcher
        </button>
      }
    >
      <MobilePreviewList>
        <For each={visibleApps()}>
          {(app) => (
            <li>
              <MobilePreviewCard class="app-preview-card">
                <div class="app-preview-summary">
                  <AppPreviewContent app={app} />
                </div>
                <div class="app-preview-actions">
                  <button
                    type="button"
                    class="text-button"
                    disabled={app.launchTarget.kind === "unavailable"}
                    onClick={() =>
                      void openAppLaunchTarget(
                        app.launchTarget,
                        props.openHostRoute,
                        props.openExternalUrl,
                      )
                    }
                  >
                    {formatAppLaunchAction(app.launchTarget)}
                  </button>
                  <button
                    type="button"
                    class="text-button"
                    onClick={() => void props.openHostRoute(app.launcherPath)}
                  >
                    Details
                  </button>
                </div>
              </MobilePreviewCard>
            </li>
          )}
        </For>
      </MobilePreviewList>
      <Show when={hiddenCount() > 0}>
        <button
          type="button"
          class="text-button app-preview-more"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded() ? "Show fewer" : `Show ${hiddenCount()} more`}
        </button>
      </Show>
    </MobilePreviewSection>
  );
}

function AppPreviewContent(props: { readonly app: TakosMobileAppPreview }) {
  return (
    <>
      <div class="preview-content">
        <strong>{props.app.name}</strong>
        <Show when={props.app.description}>
          {(description) => <p>{description()}</p>}
        </Show>
        <div class="preview-inline-meta">
          <Show when={props.app.spaceName}>
            {(spaceName) => <span>{spaceName()}</span>}
          </Show>
          <Show when={props.app.category}>
            {(category) => <span>{formatStatus(category())}</span>}
          </Show>
        </div>
      </div>
      <div class="preview-badge-stack">
        <Show when={props.app.status}>
          {(status) => (
            <span class="preview-badge">{formatStatus(status())}</span>
          )}
        </Show>
        <span
          class={
            props.app.launchTarget.kind === "unavailable"
              ? "preview-badge preview-badge-muted"
              : "preview-badge"
          }
        >
          {formatAppLaunchBadge(props.app.launchTarget)}
        </span>
      </div>
    </>
  );
}

async function openAppLaunchTarget(
  target: TakosMobileAppLaunchTarget,
  openHostRoute: (path: string) => Promise<void>,
  openExternalUrl: (url: string) => Promise<void>,
): Promise<void> {
  switch (target.kind) {
    case "host":
      await openHostRoute(target.path);
      return;
    case "external":
      await openExternalUrl(target.url);
      return;
    case "unavailable":
      return;
  }
}

function formatAppLaunchAction(target: TakosMobileAppLaunchTarget): string {
  switch (target.kind) {
    case "host":
      return "Open";
    case "external":
      return "Open external";
    case "unavailable":
      return "No URL";
  }
}

function formatAppLaunchBadge(target: TakosMobileAppLaunchTarget): string {
  switch (target.kind) {
    case "host":
      return "Host";
    case "external":
      return "External";
    case "unavailable":
      return "No URL";
  }
}

function sourceDisplayName(gitUrl: string): string {
  try {
    const parsed = new URL(gitUrl);
    return parsed.pathname.split("/").filter(Boolean).at(-1) ?? gitUrl;
  } catch {
    return gitUrl;
  }
}

function formatStatus(value: string): string {
  return value
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((part) => part[0]?.toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
}

function formatRunEventType(value: string): string {
  return value
    .split(/[._\s-]+/)
    .filter(Boolean)
    .map((part) => part[0]?.toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
}

function formatRunTranscriptRole(
  value: TakosMobileRunEventMessageRole,
): string {
  return value === "assistant"
    ? "Assistant"
    : value === "user"
      ? "You"
      : formatStatus(value);
}

function formatMessageRole(value: "assistant" | "user"): string {
  return value === "assistant" ? "Assistant: " : "You: ";
}

function formatMemoryType(value: TakosMobileMemoryPreview["type"]): string {
  switch (value) {
    case "episode":
      return "Episode";
    case "procedural":
      return "Procedure";
    case "semantic":
      return "Knowledge";
  }
}
