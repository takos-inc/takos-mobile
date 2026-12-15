import {
  createMobileApiClient,
  MobileApiError,
  mobileErrorMessage,
  mobileNumber,
  mobileOptionalText,
  mobileRecord,
  type FetchLike,
  type MobileSession,
} from "@takosjp/mobile-kit";
import {
  loadTakosMobileCapsules,
  type TakosMobileCapsulePreview,
} from "./apps.ts";
import {
  loadTakosMobileThreadMessages,
  type TakosMobileThreadMessagePreview,
} from "./chat.ts";
import {
  resolveRawNotificationPageCursor,
  summarizeTakosMobileNotification,
  type TakosMobileNotificationPreview,
  type TakosMobileNotificationsCursor,
} from "./notifications.ts";

export type { TakosMobileThreadMessagePreview } from "./chat.ts";
export type { TakosMobileCapsulePreview } from "./apps.ts";
export type { TakosMobileNotificationPreview } from "./notifications.ts";

export type TakosMobileHomeSectionKey =
  | "chats"
  | "agentTasks"
  | "memories"
  | "capsules"
  | "apps";

export type TakosMobileHomeSectionErrors = Partial<
  Record<TakosMobileHomeSectionKey, string>
>;

export interface TakosMobileHome {
  readonly userName?: string;
  readonly workspaceCount?: number;
  readonly appCount?: number;
  readonly unreadNotifications?: number;
  readonly chatTarget?: TakosMobileChatTarget;
  readonly threadList?: readonly TakosMobileThreadPreview[];
  readonly activeThreadCount?: number;
  readonly recentThreads?: readonly TakosMobileThreadPreview[];
  readonly agentTasks?: readonly TakosMobileAgentTaskPreview[];
  readonly memories?: readonly TakosMobileMemoryPreview[];
  readonly apps?: readonly TakosMobileAppPreview[];
  readonly capsules?: readonly TakosMobileCapsulePreview[];
  readonly recentNotifications?: readonly TakosMobileNotificationPreview[];
  readonly recentNotificationsNextCursor?: TakosMobileNotificationsCursor;
  readonly sectionErrors?: TakosMobileHomeSectionErrors;
}

export interface TakosMobileChatTarget {
  readonly spaceId: string;
  readonly spaceIdentity?: string;
  readonly spaceName?: string;
}

export class TakosMobileWorkspaceUnavailableError extends Error {
  constructor(message = "No Takos workspace is available.") {
    super(message);
    this.name = "TakosMobileWorkspaceUnavailableError";
  }
}

export interface TakosMobileThreadPreview {
  readonly id: string;
  readonly title: string;
  readonly updatedAt?: string;
  readonly routePath: string;
  readonly recentMessages?: readonly TakosMobileThreadMessagePreview[];
  readonly lastMessage?: TakosMobileThreadMessagePreview;
  readonly previewError?: string;
}

export interface TakosMobileAppPreview {
  readonly id: string;
  readonly interfaceId?: string;
  readonly name: string;
  readonly description?: string;
  readonly category?: string;
  readonly spaceId?: string;
  readonly spaceName?: string;
  readonly status?: string;
  readonly launcherPath: string;
  readonly launchTarget: TakosMobileAppLaunchTarget;
}

export type TakosMobileAppLaunchTarget =
  | { readonly kind: "host"; readonly path: string }
  | { readonly kind: "external"; readonly url: string }
  | { readonly kind: "unavailable" };

export interface TakosMobileAgentTaskPreview {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly status?: string;
  readonly priority?: string;
  readonly threadTitle?: string;
  readonly latestRunStatus?: string;
  readonly updatedAt?: string;
  readonly routePath: string;
}

export interface TakosMobileMemoryPreview {
  readonly id: string;
  readonly type: "episode" | "semantic" | "procedural";
  readonly text: string;
  readonly category?: string;
  readonly importance?: number;
  readonly createdAt?: string;
  readonly routePath: string;
}

export async function loadTakosMobileHome(
  session: MobileSession,
  options: { readonly fetch?: FetchLike } = {},
): Promise<TakosMobileHome> {
  const client = createMobileApiClient({ session, fetch: options.fetch });
  const [meResult, spacesResult, unreadResult, notificationsResult] =
    await Promise.allSettled([
      client.json<TakosMe>("/api/auth/me"),
      client.json<TakosSpaces>("/api/spaces"),
      client.json<TakosUnread>("/api/notifications/unread-count"),
      client.json<TakosNotifications>("/api/notifications?limit=3"),
    ]);

  // Surface definitive authorization (401/403) and workspace-unavailable
  // failures ahead of any concurrent transient 5xx so a fast transient error
  // on notifications/unread never masks workspace invalidation.
  for (const settled of [
    meResult,
    spacesResult,
    unreadResult,
    notificationsResult,
  ]) {
    if (settled.status === "rejected" && isAuthorizationError(settled.reason)) {
      throw settled.reason;
    }
  }

  const validatedSpacesChatTarget =
    spacesResult.status === "fulfilled" &&
    Array.isArray(spacesResult.value?.spaces)
      ? summarizeChatTarget(spacesResult.value.spaces)
      : undefined;

  for (const settled of [
    meResult,
    spacesResult,
    unreadResult,
    notificationsResult,
  ]) {
    if (settled.status === "rejected") {
      throw settled.reason;
    }
  }

  const me = (meResult as PromiseFulfilledResult<TakosMe>).value;
  const spaces = (spacesResult as PromiseFulfilledResult<TakosSpaces>).value;
  const unread = (unreadResult as PromiseFulfilledResult<TakosUnread>).value;
  const notifications = (
    notificationsResult as PromiseFulfilledResult<TakosNotifications>
  ).value;
  const chatTarget =
    validatedSpacesChatTarget ?? summarizeChatTarget(spaces?.spaces);
  let threads: TakosThreads | undefined;
  let agentTasks: TakosAgentTasks | undefined;
  let memories: TakosMemories | undefined;
  let capsules: readonly TakosMobileCapsulePreview[] | undefined;
  let launcherSurfaces: TakosApps | undefined;
  const sectionErrors: Record<TakosMobileHomeSectionKey, string> = {} as Record<
    TakosMobileHomeSectionKey,
    string
  >;

  if (chatTarget) {
    const [
      threadsResult,
      agentTasksResult,
      memoriesResult,
      capsulesResult,
      launcherSurfacesResult,
    ] = await Promise.allSettled([
      client.json<TakosThreads>(
        `/api/spaces/${encodePathSegment(chatTarget.spaceId)}/threads?status=active`,
      ),
      client.json<TakosAgentTasks>(
        `/api/spaces/${encodePathSegment(chatTarget.spaceId)}/agent-tasks?limit=4`,
      ),
      client.json<TakosMemories>(
        `/api/spaces/${encodePathSegment(chatTarget.spaceId)}/memories?limit=4`,
      ),
      loadTakosMobileCapsules({
        session,
        spaceId: chatTarget.spaceId,
        fetch: options.fetch,
      }),
      client.json<TakosApps>("/api/apps", {
        headers: { "x-takos-space-id": chatTarget.spaceId },
      }),
    ]);

    for (const settled of [
      threadsResult,
      agentTasksResult,
      memoriesResult,
      capsulesResult,
      launcherSurfacesResult,
    ]) {
      if (settled.status === "rejected" && isAuthorizationError(settled.reason)) {
        throw settled.reason;
      }
    }

    if (threadsResult.status === "fulfilled") {
      threads = threadsResult.value;
    } else {
      sectionErrors.chats = mobileErrorMessage(
        threadsResult.reason,
        "Failed to load chats.",
      );
    }
    if (agentTasksResult.status === "fulfilled") {
      agentTasks = agentTasksResult.value;
    } else {
      sectionErrors.agentTasks = mobileErrorMessage(
        agentTasksResult.reason,
        "Failed to load agent tasks.",
      );
    }
    if (memoriesResult.status === "fulfilled") {
      memories = memoriesResult.value;
    } else {
      sectionErrors.memories = mobileErrorMessage(
        memoriesResult.reason,
        "Failed to load memories.",
      );
    }
    if (capsulesResult.status === "fulfilled") {
      capsules = capsulesResult.value;
    } else {
      sectionErrors.capsules = mobileErrorMessage(
        capsulesResult.reason,
        "Failed to load Capsules.",
      );
    }
    if (launcherSurfacesResult.status === "fulfilled") {
      launcherSurfaces = launcherSurfacesResult.value;
    } else {
      sectionErrors.apps = mobileErrorMessage(
        launcherSurfacesResult.reason,
        "Failed to load installed apps.",
      );
    }
  }

  const threadList =
    chatTarget && Array.isArray(threads?.threads)
      ? threads.threads
          .map((thread) => summarizeThread(thread, chatTarget.spaceId))
          .filter((thread): thread is TakosMobileThreadPreview =>
            Boolean(thread),
          )
      : undefined;
  const activeThreadCount =
    typeof threads?.total === "number" && Number.isFinite(threads.total)
      ? Math.max(threadList?.length ?? 0, Math.trunc(threads.total))
      : undefined;
  const recentThreads = threadList
    ? await hydrateThreadPreviews(session, threadList.slice(0, 3), options.fetch)
    : undefined;
  const routeSpaceId = chatTarget?.spaceId ?? "me";

  const rawNotifications = Array.isArray(notifications?.notifications)
    ? notifications.notifications
    : undefined;
  const recentNotifications = rawNotifications
    ? rawNotifications
        .map((notification) => summarizeTakosMobileNotification(notification))
        .filter(
          (notification): notification is TakosMobileNotificationPreview =>
            Boolean(notification),
        )
    : undefined;
  const recentNotificationsNextCursor =
    rawNotifications &&
    recentNotifications &&
    rawNotifications.length >= 3 &&
    recentNotifications.length < 3
      ? resolveRawNotificationPageCursor(
          rawNotifications,
          recentNotifications,
          3,
        )
      : undefined;

  const hasSectionErrors = Object.keys(sectionErrors).length > 0;

  return {
    userName:
      me?.user?.display_name ??
      me?.user?.username ??
      me?.user?.email ??
      undefined,
    workspaceCount: Array.isArray(spaces?.spaces)
      ? spaces.spaces.length
      : undefined,
    appCount: capsules?.length,
    unreadNotifications:
      typeof unread?.unread_count === "number"
        ? unread.unread_count
        : undefined,
    chatTarget,
    threadList,
    ...(activeThreadCount !== undefined ? { activeThreadCount } : {}),
    recentThreads,
    agentTasks: Array.isArray(agentTasks?.tasks)
      ? agentTasks.tasks
          .map((task) => summarizeAgentTask(task, routeSpaceId))
          .filter((task): task is TakosMobileAgentTaskPreview => Boolean(task))
      : undefined,
    memories: Array.isArray(memories?.memories)
      ? memories.memories
          .map((memory) => summarizeMemory(memory))
          .filter((memory): memory is TakosMobileMemoryPreview =>
            Boolean(memory),
          )
      : undefined,
    apps:
      capsules && !sectionErrors.apps
        ? summarizeInstalledApps(
            capsules,
            launcherSurfaces?.apps,
            session.hostUrl,
            chatTarget,
          )
        : undefined,
    capsules,
    recentNotifications,
    ...(recentNotificationsNextCursor
      ? { recentNotificationsNextCursor }
      : {}),
    ...(hasSectionErrors ? { sectionErrors } : {}),
  };
}

export async function loadTakosMobileChatsSection(input: {
  readonly session: MobileSession;
  readonly chatTarget: TakosMobileChatTarget;
  readonly fetch?: FetchLike;
}): Promise<{
  readonly threadList: readonly TakosMobileThreadPreview[];
  readonly activeThreadCount?: number;
  readonly recentThreads: readonly TakosMobileThreadPreview[];
}> {
  const client = createMobileApiClient({
    session: input.session,
    fetch: input.fetch,
  });
  const threads = await client.json<TakosThreads>(
    `/api/spaces/${encodePathSegment(input.chatTarget.spaceId)}/threads?status=active`,
  );
  const threadList = Array.isArray(threads?.threads)
    ? threads.threads
        .map((thread) => summarizeThread(thread, input.chatTarget.spaceId))
        .filter((thread): thread is TakosMobileThreadPreview => Boolean(thread))
    : [];
  const activeThreadCount =
    typeof threads?.total === "number" && Number.isFinite(threads.total)
      ? Math.max(threadList.length, Math.trunc(threads.total))
      : undefined;
  const recentThreads = await hydrateThreadPreviews(
    input.session,
    threadList.slice(0, 3),
    input.fetch,
  );
  return {
    threadList,
    ...(activeThreadCount !== undefined ? { activeThreadCount } : {}),
    recentThreads,
  };
}

export async function loadTakosMobileAgentTasksSection(input: {
  readonly session: MobileSession;
  readonly spaceId: string;
  readonly fetch?: FetchLike;
}): Promise<readonly TakosMobileAgentTaskPreview[]> {
  const client = createMobileApiClient({
    session: input.session,
    fetch: input.fetch,
  });
  const response = await client.json<TakosAgentTasks>(
    `/api/spaces/${encodePathSegment(input.spaceId)}/agent-tasks?limit=4`,
  );
  return Array.isArray(response?.tasks)
    ? response.tasks
        .map((task) => summarizeAgentTask(task, input.spaceId))
        .filter((task): task is TakosMobileAgentTaskPreview => Boolean(task))
    : [];
}

export async function loadTakosMobileMemoriesSection(input: {
  readonly session: MobileSession;
  readonly spaceId: string;
  readonly fetch?: FetchLike;
}): Promise<readonly TakosMobileMemoryPreview[]> {
  const client = createMobileApiClient({
    session: input.session,
    fetch: input.fetch,
  });
  const response = await client.json<TakosMemories>(
    `/api/spaces/${encodePathSegment(input.spaceId)}/memories?limit=4`,
  );
  return Array.isArray(response?.memories)
    ? response.memories
        .map((memory) => summarizeMemory(memory))
        .filter((memory): memory is TakosMobileMemoryPreview => Boolean(memory))
    : [];
}

export async function loadTakosMobileCapsulesSection(input: {
  readonly session: MobileSession;
  readonly spaceId: string;
  readonly fetch?: FetchLike;
}): Promise<readonly TakosMobileCapsulePreview[]> {
  return await loadTakosMobileCapsules({
    session: input.session,
    spaceId: input.spaceId,
    fetch: input.fetch,
  });
}

export async function loadTakosMobileAppsSection(input: {
  readonly session: MobileSession;
  readonly chatTarget: TakosMobileChatTarget;
  readonly capsules?: readonly TakosMobileCapsulePreview[];
  readonly fetch?: FetchLike;
}): Promise<{
  readonly capsules: readonly TakosMobileCapsulePreview[];
  readonly apps: readonly TakosMobileAppPreview[];
}> {
  const client = createMobileApiClient({
    session: input.session,
    fetch: input.fetch,
  });
  const [capsules, launcherSurfaces] = await Promise.all([
    input.capsules
      ? Promise.resolve(input.capsules)
      : loadTakosMobileCapsules({
          session: input.session,
          spaceId: input.chatTarget.spaceId,
          fetch: input.fetch,
        }),
    client.json<TakosApps>("/api/apps", {
      headers: { "x-takos-space-id": input.chatTarget.spaceId },
    }),
  ]);
  return {
    capsules,
    apps: summarizeInstalledApps(
      capsules,
      launcherSurfaces?.apps,
      input.session.hostUrl,
      input.chatTarget,
    ),
  };
}

export async function loadTakosMobileCapsulesAndAppsSection(input: {
  readonly session: MobileSession;
  readonly chatTarget: TakosMobileChatTarget;
  readonly fetch?: FetchLike;
}): Promise<{
  readonly capsules: readonly TakosMobileCapsulePreview[];
  readonly apps: readonly TakosMobileAppPreview[];
}> {
  return await loadTakosMobileAppsSection(input);
}

interface TakosMe {
  readonly user?: {
    readonly email?: string;
    readonly username?: string;
    readonly display_name?: string;
  };
}

interface TakosSpaces {
  readonly spaces?: readonly unknown[];
}

interface TakosThreads {
  readonly threads?: readonly unknown[];
  readonly total?: number;
}

interface TakosApps {
  readonly apps?: readonly unknown[];
}

interface TakosAgentTasks {
  readonly tasks?: readonly unknown[];
}

interface TakosMemories {
  readonly memories?: readonly unknown[];
}

interface TakosUnread {
  readonly unread_count?: number;
}

interface TakosNotifications {
  readonly notifications?: readonly unknown[];
}

function isAuthorizationError(error: unknown): boolean {
  return (
    error instanceof MobileApiError &&
    (error.status === 401 || error.status === 403)
  );
}

function summarizeAgentTask(
  task: unknown,
  spaceId: string,
): TakosMobileAgentTaskPreview | undefined {
  if (!task || typeof task !== "object") return undefined;
  const record = task as Record<string, unknown>;
  const id = mobileOptionalText(record.id);
  const title = mobileOptionalText(record.title);
  if (!id || !title) return undefined;
  const resumeTarget = mobileRecord(record.resume_target);
  const threadId =
    mobileOptionalText(resumeTarget?.thread_id) ??
    mobileOptionalText(record.thread_id);
  const latestRun = mobileRecord(record.latest_run);
  return {
    id,
    title,
    description: mobileOptionalText(record.description)?.slice(0, 160),
    status: mobileOptionalText(record.status),
    priority: mobileOptionalText(record.priority),
    threadTitle: mobileOptionalText(record.thread_title),
    latestRunStatus: mobileOptionalText(latestRun?.status),
    updatedAt:
      mobileOptionalText(record.updated_at) ??
      mobileOptionalText(record.created_at),
    routePath: threadId
      ? `/chat/${encodePathSegment(spaceId)}/${encodePathSegment(threadId)}`
      : "/chat",
  };
}

function summarizeMemory(
  memory: unknown,
): TakosMobileMemoryPreview | undefined {
  if (!memory || typeof memory !== "object") return undefined;
  const record = memory as Record<string, unknown>;
  const id = mobileOptionalText(record.id);
  const type = readMemoryType(record.type);
  const text =
    mobileOptionalText(record.summary) ?? mobileOptionalText(record.content);
  if (!id || !type || !text) return undefined;
  return {
    id,
    type,
    text: text.slice(0, 180),
    category: mobileOptionalText(record.category),
    importance: mobileNumber(record.importance),
    createdAt: mobileOptionalText(record.created_at),
    routePath: "/memory",
  };
}

interface AuthorizedUiSurface {
  readonly id: string;
  readonly ownerId: string;
  readonly name: string;
  readonly description?: string;
  readonly category?: string;
  readonly launchTarget: Exclude<
    TakosMobileAppLaunchTarget,
    { readonly kind: "unavailable" }
  >;
}

function summarizeAuthorizedUiSurface(
  value: unknown,
  hostUrl: string,
): AuthorizedUiSurface | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (
    record.owner_kind !== "Capsule" ||
    record.interface_type !== "interface.ui.surface" ||
    record.interface_version !== "1"
  ) {
    return undefined;
  }
  const id = mobileOptionalText(record.id);
  const ownerId = mobileOptionalText(record.owner_id);
  const name = mobileOptionalText(record.name);
  const launchTarget = readAppLaunchTarget(record.url, hostUrl);
  if (!id || !ownerId || !name || launchTarget.kind === "unavailable") {
    return undefined;
  }
  return {
    id,
    ownerId,
    name,
    description: mobileOptionalText(record.description)?.slice(0, 120),
    category: mobileOptionalText(record.category),
    launchTarget,
  };
}

function summarizeInstalledApps(
  capsules: readonly TakosMobileCapsulePreview[],
  surfaceValues: readonly unknown[] | undefined,
  hostUrl: string,
  chatTarget: TakosMobileChatTarget | undefined,
): readonly TakosMobileAppPreview[] {
  const surfaceByCapsuleId = new Map<string, AuthorizedUiSurface>();
  if (Array.isArray(surfaceValues)) {
    for (const value of surfaceValues) {
      const surface = summarizeAuthorizedUiSurface(value, hostUrl);
      if (surface && !surfaceByCapsuleId.has(surface.ownerId)) {
        surfaceByCapsuleId.set(surface.ownerId, surface);
      }
    }
  }
  return capsules.map((capsule) => {
    const surface = surfaceByCapsuleId.get(capsule.id);
    return {
      id: capsule.id,
      ...(surface ? { interfaceId: surface.id } : {}),
      name: surface?.name ?? capsule.name,
      ...(surface?.description ? { description: surface.description } : {}),
      ...(surface?.category ? { category: surface.category } : {}),
      spaceId: capsule.spaceId,
      ...(chatTarget?.spaceName ? { spaceName: chatTarget.spaceName } : {}),
      status: capsule.status,
      launcherPath: capsule.routePath,
      launchTarget: surface?.launchTarget ?? { kind: "unavailable" },
    };
  });
}

function summarizeChatTarget(
  spaces: readonly unknown[] | undefined,
): TakosMobileChatTarget | undefined {
  if (!Array.isArray(spaces)) {
    throw new TakosMobileWorkspaceUnavailableError();
  }
  const defaultSpaces = spaces.filter(isDefaultSpace);
  if (defaultSpaces.length !== 1) {
    throw new TakosMobileWorkspaceUnavailableError();
  }
  const target = summarizeSpaceAsChatTarget(defaultSpaces[0]);
  if (!target) {
    throw new TakosMobileWorkspaceUnavailableError();
  }
  return target;
}

function summarizeSpaceAsChatTarget(
  space: unknown,
): TakosMobileChatTarget | undefined {
  if (!space || typeof space !== "object") return undefined;
  const record = space as Record<string, unknown>;
  const spaceId =
    record.is_default === true
      ? "me"
      : (mobileOptionalText(record.slug) ?? mobileOptionalText(record.id));
  if (!spaceId) return undefined;
  const spaceIdentity =
    mobileOptionalText(record.id) ??
    mobileOptionalText(record.slug) ??
    spaceId;
  return {
    spaceId,
    ...(spaceIdentity !== spaceId ? { spaceIdentity } : {}),
    spaceName: mobileOptionalText(record.name),
  };
}

function isDefaultSpace(space: unknown): boolean {
  return mobileRecord(space)?.is_default === true;
}

function summarizeThread(
  thread: unknown,
  spaceId: string,
): TakosMobileThreadPreview | undefined {
  if (!thread || typeof thread !== "object") return undefined;
  const record = thread as Record<string, unknown>;
  const id = mobileOptionalText(record.id);
  if (!id) return undefined;
  return {
    id,
    title: mobileOptionalText(record.title) ?? "Untitled chat",
    updatedAt:
      mobileOptionalText(record.updated_at) ??
      mobileOptionalText(record.created_at),
    routePath: `/chat/${encodePathSegment(spaceId)}/${encodePathSegment(id)}`,
  };
}

async function hydrateThreadPreviews(
  session: MobileSession,
  threads: readonly TakosMobileThreadPreview[],
  fetch?: FetchLike,
): Promise<readonly TakosMobileThreadPreview[]> {
  const settled = await Promise.allSettled(
    threads.map(async (thread) => {
      const page = await loadTakosMobileThreadMessages({
        session,
        threadId: thread.id,
        limit: 5,
        latest: true,
        fetch,
      });
      const recentMessages = page.messages;
      const lastMessage = recentMessages[recentMessages.length - 1];
      return recentMessages.length > 0
        ? { ...thread, recentMessages, lastMessage }
        : thread;
    }),
  );

  const hydrated: TakosMobileThreadPreview[] = [];
  for (let index = 0; index < settled.length; index += 1) {
    const result = settled[index];
    const thread = threads[index];
    if (result.status === "fulfilled") {
      hydrated.push(result.value);
      continue;
    }
    if (isAuthorizationError(result.reason)) {
      throw result.reason;
    }
    hydrated.push({
      ...thread,
      previewError: mobileErrorMessage(
        result.reason,
        "Failed to load chat preview.",
      ),
    });
  }
  return hydrated;
}

function readAppLaunchTarget(
  value: unknown,
  hostUrl: string,
): TakosMobileAppLaunchTarget {
  if (typeof value !== "string") return { kind: "unavailable" };
  const raw = value.trim();
  if (!raw) return { kind: "unavailable" };
  if (raw.startsWith("/") && !raw.startsWith("//")) {
    return { kind: "host", path: raw };
  }
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return { kind: "unavailable" };
    }
    if (url.username || url.password) return { kind: "unavailable" };
    const host = new URL(hostUrl);
    if (url.origin === host.origin) {
      return {
        kind: "host",
        path: `${url.pathname}${url.search}${url.hash}`,
      };
    }
    return { kind: "external", url: url.toString() };
  } catch {
    return { kind: "unavailable" };
  }
}

function encodePathSegment(value: string): string {
  return encodeURIComponent(value);
}

function readMemoryType(
  value: unknown,
): TakosMobileMemoryPreview["type"] | undefined {
  return value === "episode" || value === "semantic" || value === "procedural"
    ? value
    : undefined;
}
