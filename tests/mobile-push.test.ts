import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createTauriMobilePushPluginAdapter } from "@takosjp/mobile-kit";
import type {
  PluginListener,
  addPluginListener,
  invoke,
} from "@tauri-apps/api/core";

import { createTakosMobilePushPluginModule } from "../src/mobile-push.ts";

test("Takos native push reads FCM installation metadata and unregisters", async () => {
  const calls: Array<{ command: string; args?: unknown }> = [];
  const module = createTakosMobilePushPluginModule({
    invoke: (async (command: string, args?: unknown) => {
      calls.push({ command, args });
      if (command.endsWith("request_permission")) return { granted: true };
      if (command.endsWith("get_token")) {
        return {
          token: " fcm-installation-id ",
          provider: "fcm",
          environment: "production",
        };
      }
      return undefined;
    }) as typeof invoke,
    addPluginListener: (async () => listener()) as typeof addPluginListener,
  });

  expect(await module.requestPermission()).toEqual({ granted: true });
  expect(await module.getToken()).toEqual({
    token: "fcm-installation-id",
    provider: "fcm",
    environment: "production",
  });
  await module.unregister?.();
  expect(calls.map((call) => call.command)).toEqual([
    "plugin:mobile-push|request_permission",
    "plugin:mobile-push|get_token",
    "plugin:mobile-push|unregister",
  ]);
});

test("Takos native push activates after registering and clears after unlisten", async () => {
  const order: string[] = [];
  let receivedHandler: ((payload: unknown) => void) | undefined;
  const module = createTakosMobilePushPluginModule({
    invoke: (async (command: string, args?: unknown) => {
      order.push(`${command}:${JSON.stringify(args)}`);
    }) as typeof invoke,
    addPluginListener: (async <T>(
      plugin: string,
      event: string,
      handler: (payload: T) => void,
    ) => {
      order.push(`listen:${plugin}:${event}`);
      receivedHandler = handler as (payload: unknown) => void;
      return listener(() => order.push("unlisten"));
    }) as typeof addPluginListener,
  });

  const seen: unknown[] = [];
  const subscription = await module.onNotificationReceived!((payload) => {
    seen.push(payload);
  });
  receivedHandler?.({ title: "New message", data: { event_id: "event-1" } });
  await subscription.unregister();
  await subscription.unregister();

  expect(seen).toEqual([
    { title: "New message", data: { event_id: "event-1" } },
  ]);
  expect(order).toEqual([
    "listen:mobile-push:notification-received",
    'plugin:mobile-push|activate_event:{"payload":{"event":"notification-received"}}',
    "unlisten",
    'plugin:mobile-push|deactivate_event:{"payload":{"event":"notification-received"}}',
  ]);
});

test("Takos native push rejects malformed provider metadata", async () => {
  const module = createTakosMobilePushPluginModule({
    invoke: (async (command: string) => {
      if (command === "plugin:mobile-push|request_permission") {
        return { granted: true };
      }
      return {
        token: "device-token",
        provider: "unknown",
        environment: "production",
      };
    }) as typeof invoke,
    addPluginListener: (async () => listener()) as typeof addPluginListener,
  });

  expect(await module.requestPermission()).toEqual({ granted: true });
  await expect(module.getToken()).rejects.toThrow("provider is invalid");
});

test("Takos native push removes a listener when native activation fails", async () => {
  let unregistered = 0;
  const commands: string[] = [];
  const module = createTakosMobilePushPluginModule({
    invoke: (async (command: string) => {
      commands.push(command);
      if (command === "plugin:mobile-push|activate_event") {
        throw new Error("activation failed");
      }
    }) as typeof invoke,
    addPluginListener: (async () =>
      listener(() => {
        unregistered += 1;
      })) as typeof addPluginListener,
  });

  expect(module.onTokenRefresh!(() => undefined)).rejects.toThrow(
    "activation failed",
  );
  expect(unregistered).toBe(1);
  expect(commands).toEqual([
    "plugin:mobile-push|activate_event",
    "plugin:mobile-push|deactivate_event",
  ]);
});

test("Takos native push retries listener and native cleanup boundaries", async () => {
  let unregisterAttempts = 0;
  let deactivateAttempts = 0;
  const module = createTakosMobilePushPluginModule({
    invoke: (async (command: string) => {
      if (command === "plugin:mobile-push|deactivate_event") {
        deactivateAttempts += 1;
        if (deactivateAttempts === 1) throw new Error("response lost");
      }
    }) as typeof invoke,
    addPluginListener: (async () =>
      listener(() => {
        unregisterAttempts += 1;
        if (unregisterAttempts === 1) throw new Error("response lost");
      })) as typeof addPluginListener,
  });

  const subscription = await module.onNotificationTapped!(() => undefined);
  await subscription.unregister();

  expect(unregisterAttempts).toBe(2);
  expect(deactivateAttempts).toBe(2);
});

test("Takos native push does not leak push handle or deliver events after 2 failed unlisten calls", async () => {
  let deliveredAfterUnregister = 0;
  let emittedHandler: ((payload: unknown) => void) | undefined;
  let unlistenCalls = 0;
  let deactivateCalls = 0;
  const module = createTakosMobilePushPluginModule({
    invoke: (async (command: string) => {
      if (command === "plugin:mobile-push|deactivate_event") {
        deactivateCalls += 1;
      }
    }) as typeof invoke,
    addPluginListener: (async <T>(
      _plugin: string,
      _event: string,
      handler: (payload: T) => void,
    ) => {
      emittedHandler = handler as (payload: unknown) => void;
      return listener(() => {
        unlistenCalls += 1;
        if (unlistenCalls <= 2) {
          throw new Error("transient unlisten failure");
        }
      });
    }) as typeof addPluginListener,
  });

  const subscription = await module.onNotificationReceived!(() => {
    deliveredAfterUnregister += 1;
  });

  // First unregister fails both unlisten attempts, but still deactivates native
  // event and immediately silences JS delivery while keeping custody for retry.
  await expect(subscription.unregister()).rejects.toThrow(
    "transient unlisten failure",
  );
  expect(unlistenCalls).toBe(2);
  expect(deactivateCalls).toBe(1);

  // Events delivered on the lingering listener after unregister must be dropped.
  emittedHandler?.({ title: "Stale push", data: {} });
  expect(deliveredAfterUnregister).toBe(0);

  // Subsequent retry finishes releasing the listener without repeating deactivate.
  await subscription.unregister();
  expect(unlistenCalls).toBe(3);
  expect(deactivateCalls).toBe(1);
});

test("Takos native push retries deactivate independently when listener already unregistered", async () => {
  let unlistenCalls = 0;
  let deactivateCalls = 0;
  const module = createTakosMobilePushPluginModule({
    invoke: (async (command: string) => {
      if (command === "plugin:mobile-push|deactivate_event") {
        deactivateCalls += 1;
        if (deactivateCalls <= 2) throw new Error("deactivate lost");
      }
    }) as typeof invoke,
    addPluginListener: (async () =>
      listener(() => {
        unlistenCalls += 1;
      })) as typeof addPluginListener,
  });

  const subscription = await module.onTokenRefresh!(() => undefined);
  await expect(subscription.unregister()).rejects.toThrow("deactivate lost");
  expect(unlistenCalls).toBe(1);
  expect(deactivateCalls).toBe(2);

  // Second call must skip listener.unregister() and complete deactivate_event.
  await subscription.unregister();
  expect(unlistenCalls).toBe(1);
  expect(deactivateCalls).toBe(3);
});

test("Takos native push deduplicates concurrent unregister() calls", async () => {
  let unlistenCalls = 0;
  let deactivateCalls = 0;
  let releaseUnlisten!: () => void;
  const module = createTakosMobilePushPluginModule({
    invoke: (async (command: string) => {
      if (command === "plugin:mobile-push|deactivate_event") {
        deactivateCalls += 1;
      }
    }) as typeof invoke,
    addPluginListener: (async () => ({
      plugin: "mobile-push",
      event: "notification-tapped",
      channelId: 1,
      async unregister() {
        unlistenCalls += 1;
        await new Promise<void>((resolve) => {
          releaseUnlisten = resolve;
        });
      },
    } as PluginListener)) as typeof addPluginListener,
  });

  const subscription = await module.onNotificationTapped!(() => undefined);
  const first = subscription.unregister();
  const second = subscription.unregister();
  releaseUnlisten();
  await Promise.all([first, second]);

  expect(unlistenCalls).toBe(1);
  expect(deactivateCalls).toBe(1);
});

test("Takos native push prevents late listener activation or getToken from undoing sign-out suppression", async () => {
  const invoked: string[] = [];
  let listenerUnregistered = 0;
  let releaseAddListener!: () => void;
  let releaseGetToken!: () => void;

  const module = createTakosMobilePushPluginModule({
    invoke: (async (command: string) => {
      invoked.push(command);
      if (command === "plugin:mobile-push|request_permission") {
        return { granted: true };
      }
      if (command === "plugin:mobile-push|get_token") {
        await new Promise<void>((resolve) => {
          releaseGetToken = resolve;
        });
        return { token: "late-token", provider: "apns", environment: "sandbox" };
      }
      return undefined;
    }) as typeof invoke,
    addPluginListener: (async () => {
      await new Promise<void>((resolve) => {
        releaseAddListener = resolve;
      });
      return listener(() => {
        listenerUnregistered += 1;
      });
    }) as typeof addPluginListener,
  });

  // Grant permission, then start listener registration and getToken BEFORE sign-out.
  expect(await module.requestPermission()).toEqual({ granted: true });
  const subPromise = module.onNotificationReceived!(() => undefined);
  const tokenPromise = module.getToken();

  // Sign-out completes while both are still in flight.
  await module.unregister!();
  expect(invoked).toContain("plugin:mobile-push|unregister");

  // Delayed addPluginListener resolves AFTER sign-out: must NOT call activate_event!
  releaseAddListener();
  const handle = await subPromise;
  await handle.unregister();
  expect(invoked).not.toContain("plugin:mobile-push|activate_event");
  expect(listenerUnregistered).toBe(1);

  // Delayed getToken resolves AFTER sign-out: must reject and re-invoke unregister!
  releaseGetToken();
  await expect(tokenPromise).rejects.toThrow("cancelled by sign-out");
  expect(
    invoked.filter((command) => command === "plugin:mobile-push|unregister"),
  ).toHaveLength(2);
});

test("Takos native push guards delayed permission grant after sign-out and prevents stale getToken from unregistering a new session", async () => {
  const invoked: string[] = [];
  let releasePermission!: () => void;
  let releaseOldToken!: () => void;
  let permissionCalls = 0;
  let getTokenCalls = 0;

  const module = createTakosMobilePushPluginModule({
    invoke: (async (command: string) => {
      invoked.push(command);
      if (command === "plugin:mobile-push|request_permission") {
        permissionCalls += 1;
        if (permissionCalls === 2) {
          await new Promise<void>((resolve) => {
            releasePermission = resolve;
          });
        }
        return { granted: true };
      }
      if (command === "plugin:mobile-push|get_token") {
        getTokenCalls += 1;
        if (getTokenCalls === 1) {
          await new Promise<void>((resolve) => {
            releaseOldToken = resolve;
          });
          return { token: "session-a-token", provider: "fcm", environment: "production" };
        }
        return { token: "session-b-token", provider: "fcm", environment: "production" };
      }
      return undefined;
    }) as typeof invoke,
    addPluginListener: (async () => listener()) as typeof addPluginListener,
  });

  // Session A obtains permission, starts getToken, and has a pending permission prompt before sign-out.
  expect(await module.requestPermission()).toEqual({ granted: true });
  const oldTokenPromise = module.getToken();
  const permPromise = module.requestPermission();

  // Session A signs out.
  await module.unregister!();
  expect(
    invoked.filter((command) => command === "plugin:mobile-push|unregister"),
  ).toHaveLength(1);

  // Delayed permission grant from Session A must return granted=false after sign-out.
  releasePermission();
  expect(await permPromise).toEqual({ granted: false });

  // Session B signs in, grants permission, and obtains its token.
  expect(await module.requestPermission()).toEqual({ granted: true });
  const sessionBToken = await module.getToken();
  expect(sessionBToken.token).toBe("session-b-token");

  // Session A's old getToken finally resolves: must reject WITHOUT unregistering Session B!
  releaseOldToken();
  await expect(oldTokenPromise).rejects.toThrow("cancelled by sign-out");
  expect(
    invoked.filter((command) => command === "plugin:mobile-push|unregister"),
  ).toHaveLength(1);
});

test("Takos native push prevents stale token or old subscription teardown from disturbing Session B listeners", async () => {
  const invoked: string[] = [];
  let releaseOldToken!: () => void;
  let listenerACleaned = 0;
  let listenerBCleaned = 0;
  let listenerCount = 0;

  const module = createTakosMobilePushPluginModule({
    invoke: (async (command: string) => {
      invoked.push(command);
      if (command === "plugin:mobile-push|request_permission") {
        return { granted: true };
      }
      if (command === "plugin:mobile-push|get_token") {
        await new Promise<void>((resolve) => {
          releaseOldToken = resolve;
        });
        return { token: "session-a-token", provider: "fcm", environment: "production" };
      }
      return undefined;
    }) as typeof invoke,
    addPluginListener: (async () => {
      listenerCount += 1;
      const id = listenerCount;
      return listener(() => {
        if (id === 1) listenerACleaned += 1;
        else listenerBCleaned += 1;
      });
    }) as typeof addPluginListener,
  });

  // Session A activates listener, obtains permission, and starts getToken, then signs out.
  const subA = await module.onNotificationTapped!(() => undefined);
  expect(await module.requestPermission()).toEqual({ granted: true });
  const oldTokenPromise = module.getToken();
  await module.unregister!();

  // Session B activates its tap listener BEFORE calling getToken().
  const subB = await module.onNotificationTapped!(() => undefined);
  expect(
    invoked.filter((command) => command === "plugin:mobile-push|activate_event"),
  ).toHaveLength(2);

  // Session A's delayed getToken resolves: must NOT call unregister() on Session B!
  releaseOldToken();
  await expect(oldTokenPromise).rejects.toThrow("cancelled by sign-out");
  expect(
    invoked.filter((command) => command === "plugin:mobile-push|unregister"),
  ).toHaveLength(1);

  // Session A's old handle tears down late: must clean listener A WITHOUT deactivating Session B!
  await subA.unregister();
  expect(listenerACleaned).toBe(1);
  expect(listenerBCleaned).toBe(0);
  expect(
    invoked.filter((command) => command === "plugin:mobile-push|deactivate_event"),
  ).toHaveLength(0);

  // Session B's own teardown still deactivates normally.
  await subB.unregister();
  expect(listenerBCleaned).toBe(1);
  expect(
    invoked.filter((command) => command === "plugin:mobile-push|deactivate_event"),
  ).toHaveLength(1);
});

test("Takos native push aborts stale deactivate_event retry if Session B activates while first attempt is pending", async () => {
  let deactivateAttempts = 0;
  let rejectFirstDeactivate!: (error: Error) => void;

  const module = createTakosMobilePushPluginModule({
    invoke: (async (command: string) => {
      if (command === "plugin:mobile-push|deactivate_event") {
        deactivateAttempts += 1;
        if (deactivateAttempts === 1) {
          await new Promise<void>((_, reject) => {
            rejectFirstDeactivate = reject;
          });
        }
      }
      return undefined;
    }) as typeof invoke,
    addPluginListener: (async () => listener()) as typeof addPluginListener,
  });

  const subA = await module.onNotificationReceived!(() => undefined);
  // Session A starts unregister; first deactivate_event attempt is pending.
  const subAUnregister = subA.unregister();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(deactivateAttempts).toBe(1);

  // Session B installs a newer listener while Session A's first deactivate attempt is in flight.
  await module.onNotificationReceived!(() => undefined);

  // Session A's first deactivate attempt fails: retry MUST abort without a second deactivate_event!
  rejectFirstDeactivate(new Error("transient deactivate failure"));
  await subAUnregister;
  expect(deactivateAttempts).toBe(1);
});

test("iOS native push uses public-API APNs environment and foreground presentation without SecTask", () => {
  const source = readFileSync(
    new URL(
      "../src-tauri/plugins/mobile-push/ios/Sources/MobilePushPlugin.swift",
      import.meta.url,
    ),
    "utf8",
  );
  expect(source).toContain(
    "UIApplication.shared.registerForRemoteNotifications()",
  );
  expect(source).toContain(
    "UIApplication.shared.unregisterForRemoteNotifications()",
  );
  expect(source).toContain("registrationRequested = false");
  expect(source).toContain(
    "Registration is session-bound and starts from getToken()",
  );
  expect(source).toContain('forResource: "embedded", withExtension: "mobileprovision"');
  expect(source).toContain("PropertyListSerialization.propertyList");
  expect(source).toContain('plist["Entitlements"]');
  expect(source).toContain('entitlements["aps-environment"]');
  expect(source).toContain('forInfoDictionaryKey: "TakosApnsEnvironment"');
  expect(source).toContain('case "development":');
  expect(source).toContain('return "sandbox"');
  expect(source).toContain('case "production":');
  expect(source).toContain('return "production"');
  expect(source).not.toContain("SecTaskCreateFromSelf");
  expect(source).not.toContain("SecTaskCopyValueForEntitlement");
  expect(source).not.toContain("import Security");
  expect(source).not.toContain("#if DEBUG");
  expect(source).not.toContain('?? "production"');
  expect(source).not.toMatch(/default:\s*return\s+"production"/);
  expect(source).not.toContain("UserDefaults");
  expect(
    source.match(/invoke\.reject\("APNs device token is unavailable\."\)/g),
  ).toHaveLength(1);
  // Foreground APNs push notifications must be presented directly instead of
  // being forwarded to tauri-plugin-notification (which suppresses banners).
  const willPresentMatch = source.match(
    /func userNotificationCenter\([\s\S]*?willPresent[\s\S]*?\n    \}/,
  );
  expect(willPresentMatch).not.toBeNull();
  const willPresentBody = willPresentMatch![0];
  expect(willPresentBody).toContain("UNPushNotificationTrigger.self");
  expect(willPresentBody).toContain("isSessionPushSuppressed()");
  const bannerIdx = willPresentBody.indexOf("[.banner, .list, .sound, .badge]");
  const forwardIdx = willPresentBody.indexOf("forwardedDelegate");
  expect(bannerIdx).toBeGreaterThanOrEqual(0);
  expect(forwardIdx).toBeGreaterThan(bannerIdx);
  // Explicit sign-out (unregister) clears and suppresses all session-scoped events
  // even before JS listeners are activated.
  expect(source).toContain("self.pendingEvents.removeAll()");
  expect(source).toContain("self.suppressedEvents.formUnion(allowedEvents)");
});

test("Android mobile-push plugin declares appcompat, Firebase BoM 34.19.0, and guards uninitialized Firebase", () => {
  const gradle = readFileSync(
    new URL(
      "../src-tauri/plugins/mobile-push/android/build.gradle.kts",
      import.meta.url,
    ),
    "utf8",
  );
  const plugin = readFileSync(
    new URL(
      "../src-tauri/plugins/mobile-push/android/src/main/java/MobilePushPlugin.kt",
      import.meta.url,
    ),
    "utf8",
  );
  const runtime = readFileSync(
    new URL(
      "../src-tauri/plugins/mobile-push/android/src/main/java/MobilePushRuntime.kt",
      import.meta.url,
    ),
    "utf8",
  );

  expect(gradle).toContain('implementation("androidx.appcompat:appcompat:1.7.1")');
  expect(gradle).toContain(
    'implementation(platform("com.google.firebase:firebase-bom:34.19.0"))',
  );

  // P2-Firebase: check FirebaseApp.getApps(currentActivity).isNotEmpty() and catch
  // IllegalStateException before posting timeouts in getToken() and unregister().
  expect(plugin).toContain("FirebaseApp.getApps(currentActivity).isNotEmpty()");
  expect(plugin).toContain("Application.ActivityLifecycleCallbacks");
  expect(plugin).toContain("registerActivityLifecycleCallbacks");
  expect(plugin).toContain("override fun onRestart(activity: AppCompatActivity)");
  expect(plugin).toContain("catch (_: IllegalStateException)");
  const getTokenStart = plugin.indexOf("fun getToken(");
  const unregisterStart = plugin.indexOf("fun unregister(");
  const activateStart = plugin.indexOf("fun activateEvent(");
  expect(getTokenStart).toBeGreaterThanOrEqual(0);
  expect(unregisterStart).toBeGreaterThan(getTokenStart);
  expect(activateStart).toBeGreaterThan(unregisterStart);

  const getTokenBody = plugin.slice(getTokenStart, unregisterStart);
  const getTokenInitIdx = getTokenBody.indexOf("isFirebaseInitialized()");
  const getTokenCatchIdx = getTokenBody.indexOf("catch (_: IllegalStateException)");
  const getTokenTimeoutIdx = getTokenBody.indexOf("handler.postDelayed");
  expect(getTokenInitIdx).toBeGreaterThanOrEqual(0);
  expect(getTokenCatchIdx).toBeGreaterThanOrEqual(0);
  expect(getTokenTimeoutIdx).toBeGreaterThan(getTokenInitIdx);
  expect(getTokenTimeoutIdx).toBeGreaterThan(getTokenCatchIdx);
  expect(getTokenBody).toContain("disableFailedRegistration(generation");

  const unregisterBody = plugin.slice(unregisterStart, activateStart);
  const unregInitIdx = unregisterBody.indexOf("isFirebaseInitialized()");
  const unregCatchIdx = unregisterBody.indexOf("catch (_: IllegalStateException)");
  const unregTimeoutIdx = unregisterBody.indexOf("handler.postDelayed");
  expect(unregInitIdx).toBeGreaterThanOrEqual(0);
  expect(unregCatchIdx).toBeGreaterThanOrEqual(0);
  expect(unregTimeoutIdx).toBeGreaterThan(unregInitIdx);
  expect(unregTimeoutIdx).toBeGreaterThan(unregCatchIdx);

  // P1-08 & lifecycle invariants: listener activation tracked per
  // MobilePushPlugin instance, retained singleton plugins re-attach cleanly
  // after Activity recreation, replaced plugins are retired, sign-out clears
  // and suppresses all session events before listener activation, and each
  // registration attempt gets an independent generation.
  expect(runtime).toContain("WeakHashMap<MobilePushPlugin, MutableSet<String>>");
  expect(runtime).toContain("retiredPlugins");
  expect(runtime).toContain("fun disableRegistrationIfCurrent(generation: Long): Boolean");
  expect(runtime).toContain("suppressedEvents.addAll(ALL_PUSH_EVENTS)");
  expect(runtime).toContain("private val suppressedEvents = mutableSetOf<String>()");
  expect(runtime).not.toContain("suppressedEvents.clear()");
  expect(runtime).toContain("fun deactivate(event: String, current: MobilePushPlugin)");
  expect(runtime).toContain("if (plugin !== current) return");
  expect(runtime).toContain("return@synchronized emptyList<JSObject>()");
  expect(plugin).toContain("MobilePushRuntime.deactivate(event, this)");
  expect(plugin).toContain("MobilePushRuntime.attach(this)");
});

test("native push token requests have an explicit timeout", () => {
  const iosSource = readFileSync(
    new URL(
      "../src-tauri/plugins/mobile-push/ios/Sources/MobilePushPlugin.swift",
      import.meta.url,
    ),
    "utf8",
  );
  const androidSource = readFileSync(
    new URL(
      "../src-tauri/plugins/mobile-push/android/src/main/java/MobilePushPlugin.kt",
      import.meta.url,
    ),
    "utf8",
  );

  expect(iosSource).toContain("tokenRequestTimeoutSeconds: TimeInterval = 20");
  expect(iosSource).toContain(
    "pendingTokenInvokes.firstIndex(where: { $0 === invoke })",
  );
  expect(iosSource).toContain("APNs device token request timed out.");
  expect(androidSource).toContain(
    "REGISTRATION_REQUEST_TIMEOUT_MILLIS = 20_000L",
  );
  expect(androidSource).toContain("AtomicBoolean(false)");
  expect(androidSource).toContain("FCM registration request timed out.");
  expect(androidSource).toContain("FirebaseMessaging.getInstance().register()");
  expect(androidSource).toContain(
    "FirebaseMessaging.getInstance().unregister()",
  );
  expect(androidSource).toContain("FirebaseInstallations.getInstance().id");
  expect(androidSource).not.toContain("FirebaseMessaging.getInstance().token");
  expect(androidSource).not.toContain(".deleteToken()");
  expect(androidSource).toContain(
    "MobilePushRuntime.publish(EVENT_TOKEN_REFRESH, payload)",
  );
  expect(androidSource.indexOf("if (!registration.isSuccessful)")).toBeLessThan(
    androidSource.indexOf("val installationId = installation.result"),
  );
});

test("Android FCM registration is FID-based and session-bound", () => {
  const service = readFileSync(
    new URL(
      "../src-tauri/plugins/mobile-push/android/src/main/java/TakosFirebaseMessagingService.kt",
      import.meta.url,
    ),
    "utf8",
  );
  const manifest = readFileSync(
    new URL(
      "../src-tauri/plugins/mobile-push/android/src/main/AndroidManifest.xml",
      import.meta.url,
    ),
    "utf8",
  );

  expect(service).toContain(
    "override fun onRegistered(installationId: String)",
  );
  expect(service).not.toContain("onNewToken");
  expect(manifest).toContain("firebase_messaging_installation_id_enabled");
  expect(manifest).toContain("firebase_messaging_auto_init_enabled");
  expect(manifest).toContain('android:value="false"');
});

test("native push event activation is an idempotent cross-session barrier", () => {
  const iosSource = readFileSync(
    new URL(
      "../src-tauri/plugins/mobile-push/ios/Sources/MobilePushPlugin.swift",
      import.meta.url,
    ),
    "utf8",
  );
  const androidSource = readFileSync(
    new URL(
      "../src-tauri/plugins/mobile-push/android/src/main/java/MobilePushRuntime.kt",
      import.meta.url,
    ),
    "utf8",
  );

  expect(iosSource).toContain("activatedEvents.contains(event)");
  expect(iosSource).toContain("UNPushNotificationTrigger.self");
  expect(iosSource).not.toContain("activeListeners");
  expect(androidSource).toContain("event in activatedEvents");
  expect(androidSource).not.toContain("activeListeners");
});

test("R4 #3 [P2]: Android push checks pre-API-33 enabled state, binds live activityResultRegistry launcher, marshals publish onto main looper, and iOS serializes trigger onto main queue", () => {
  const androidPlugin = readFileSync(
    new URL(
      "../src-tauri/plugins/mobile-push/android/src/main/java/MobilePushPlugin.kt",
      import.meta.url,
    ),
    "utf8",
  );
  const androidRuntime = readFileSync(
    new URL(
      "../src-tauri/plugins/mobile-push/android/src/main/java/MobilePushRuntime.kt",
      import.meta.url,
    ),
    "utf8",
  );
  const iosPlugin = readFileSync(
    new URL(
      "../src-tauri/plugins/mobile-push/ios/Sources/MobilePushPlugin.swift",
      import.meta.url,
    ),
    "utf8",
  );

  // Android < API 33 checks NotificationManagerCompat.areNotificationsEnabled() instead of unconditional true.
  const requestPermissionStart = androidPlugin.indexOf("fun requestPermission(");
  const getTokenStart = androidPlugin.indexOf("fun getToken(");
  expect(requestPermissionStart).toBeGreaterThanOrEqual(0);
  expect(getTokenStart).toBeGreaterThan(requestPermissionStart);
  const requestPermissionBody = androidPlugin.slice(
    requestPermissionStart,
    getTokenStart,
  );
  expect(requestPermissionBody).toContain("Build.VERSION_CODES.TIRAMISU");
  expect(requestPermissionBody).toContain("NotificationManagerCompat.from(liveActivity)");
  expect(requestPermissionBody).toContain(".areNotificationsEnabled()");
  expect(requestPermissionBody).not.toContain("resolvePermission(invoke, true)");

  // Android >= API 33 binds ActivityResultLauncher to the live Activity's activityResultRegistry
  // and unregisters/rebinds across Activity destroy/recreation instead of stale requestPermissionForAlias.
  expect(androidPlugin).toContain("componentActivity.activityResultRegistry.register(");
  expect(androidPlugin).toContain("ActivityResultContracts.RequestPermission()");
  expect(androidPlugin).toContain("permissionLauncher?.unregister()");
  expect(androidPlugin).toContain("bindPermissionLauncher(next)");
  expect(androidPlugin).toContain("isChangingConfigurations");
  expect(androidPlugin).toContain("restoredFromSavedStateActivities");
  expect(androidPlugin).toContain("awaitingConfigChangeRestore");
  expect(androidPlugin).toContain(
    "cancelPending = permissionRequestInFlight && !canCarryPendingRequest",
  );
  expect(androidPlugin).not.toContain("requestPermissionForAlias");
  expect(androidPlugin).not.toContain("@PermissionCallback");

  // Android MobilePushRuntime marshals publish() target selection + queueing + emit onto main looper.
  expect(androidRuntime).toContain("Handler(Looper.getMainLooper())");
  const publishStart = androidRuntime.indexOf("fun publish(");
  const activateStart = androidRuntime.indexOf("fun activate(");
  expect(publishStart).toBeGreaterThanOrEqual(0);
  expect(activateStart).toBeGreaterThan(publishStart);
  const publishBody = androidRuntime.slice(publishStart, activateStart);
  expect(publishBody).toContain("runOnMainLooper {");
  expect(publishBody.indexOf("runOnMainLooper {")).toBeLessThan(
    publishBody.indexOf("synchronized(this)"),
  );
  expect(publishBody).toContain("target?.emit(event, payload)");

  // iOS MobilePushPlugin owns a stateLock-protected listener registry on DispatchQueue.main
  // instead of calling unsynchronized Plugin.trigger(...) / Plugin.listeners.
  const directTriggerCalls = [...iosPlugin.matchAll(/\btrigger\(/gu)];
  expect(directTriggerCalls).toHaveLength(0);
  expect(iosPlugin).not.toContain("super.trigger(");
  const emitEventStart = iosPlugin.indexOf("private func emitEvent(");
  expect(emitEventStart).toBeGreaterThanOrEqual(0);
  const iosActivateStart = iosPlugin.indexOf("func activateEvent(");
  const iosDeactivateStart = iosPlugin.indexOf("func deactivateEvent(");
  const iosPublishStart = iosPlugin.indexOf("private func publish(");
  expect(
    iosPlugin.slice(iosActivateStart, iosDeactivateStart),
  ).toContain("DispatchQueue.main.async");
  expect(
    iosPlugin.slice(iosActivateStart, iosDeactivateStart),
  ).toContain("self.emitEvent(request.event, data: payload)");
  expect(
    iosPlugin.slice(iosPublishStart, emitEventStart),
  ).toContain("DispatchQueue.main.async");
  expect(
    iosPlugin.slice(iosPublishStart, emitEventStart),
  ).toContain("self.emitEvent(event, data: payload)");
});

test("R6 [P1]: iOS MobilePushPlugin overrides registerListener/removeListener with stateLock-protected channel map and never touches unsynchronized Plugin.listeners", () => {
  const iosPlugin = readFileSync(
    new URL(
      "../src-tauri/plugins/mobile-push/ios/Sources/MobilePushPlugin.swift",
      import.meta.url,
    ),
    "utf8",
  );

  expect(iosPlugin).toContain(
    "private var listenersByEvent: [String: [Channel]] = [:]",
  );
  expect(iosPlugin).toContain("@objc(registerListener:completionHandler:)");
  expect(iosPlugin).toContain("@objc(removeListener:completionHandler:)");
  expect(iosPlugin).not.toContain("super.trigger(");
  expect([...iosPlugin.matchAll(/\btrigger\(/gu)]).toHaveLength(0);

  const registerStart = iosPlugin.indexOf(
    "@objc(registerListener:completionHandler:)",
  );
  const removeStart = iosPlugin.indexOf(
    "@objc(removeListener:completionHandler:)",
  );
  const requestPermStart = iosPlugin.indexOf(
    "@objc public func requestPermission(",
  );
  expect(registerStart).toBeGreaterThanOrEqual(0);
  expect(removeStart).toBeGreaterThan(registerStart);
  expect(requestPermStart).toBeGreaterThan(removeStart);

  const registerBody = iosPlugin.slice(registerStart, removeStart);
  expect(registerBody).toContain("DispatchQueue.main.async");
  expect(registerBody).toContain("self.stateLock.lock()");
  expect(registerBody).toContain("self.listenersByEvent[args.event]");
  expect(registerBody).toContain("self.stateLock.unlock()");
  expect(registerBody).toContain("invoke.resolve()");

  const removeBody = iosPlugin.slice(removeStart, requestPermStart);
  expect(removeBody).toContain("DispatchQueue.main.async");
  expect(removeBody).toContain("self.stateLock.lock()");
  expect(removeBody).toContain("self.listenersByEvent[args.event]");
  expect(removeBody).toContain("$0.id != args.channelId");
  expect(removeBody).toContain("self.stateLock.unlock()");
  expect(removeBody).toContain("invoke.resolve()");

  const emitEventStart = iosPlugin.indexOf("private func emitEvent(");
  const tokenPayloadStart = iosPlugin.indexOf("private func tokenPayload(");
  expect(emitEventStart).toBeGreaterThanOrEqual(0);
  expect(tokenPayloadStart).toBeGreaterThan(emitEventStart);

  const emitBody = iosPlugin.slice(emitEventStart, tokenPayloadStart);
  expect(emitBody).toContain("self.stateLock.lock()");
  expect(emitBody).toContain("self.listenersByEvent[event] ?? []");
  expect(emitBody).toContain("self.stateLock.unlock()");
  expect(emitBody).toContain("channel.send(data)");
  expect(emitBody.indexOf("self.stateLock.unlock()")).toBeLessThan(
    emitBody.indexOf("channel.send(data)"),
  );
  expect(emitBody).toContain("DispatchQueue.main.async");
});

test("R6 [P2]: sign-out between requestPermission() resolving granted and getToken() starting cancels without invoking native get_token", async () => {
  // 1) Adapter-level reproduction: requestPermission() resolves { granted: true },
  // then unregister() runs in the gap before adapter calls getToken().
  const adapterCommands: string[] = [];
  const baseModule = createTakosMobilePushPluginModule({
    invoke: (async (command: string) => {
      adapterCommands.push(command);
      if (command === "plugin:mobile-push|request_permission") {
        return { granted: true };
      }
      if (command === "plugin:mobile-push|get_token") {
        return {
          token: "must-never-be-requested",
          provider: "apns",
          environment: "production",
        };
      }
      return undefined;
    }) as typeof invoke,
    addPluginListener: (async () => listener()) as typeof addPluginListener,
  });

  const adapter = createTauriMobilePushPluginAdapter({
    mobilePush: {
      ...baseModule,
      async requestPermission() {
        const result = await baseModule.requestPermission();
        expect(result).toEqual({ granted: true });
        await baseModule.unregister!();
        return result;
      },
    },
  });

  await expect(
    adapter.register({
      product: "takos",
      hostUrl: "https://takos.example",
    }),
  ).rejects.toThrow("cancelled by sign-out");
  expect(adapterCommands).toEqual([
    "plugin:mobile-push|request_permission",
    "plugin:mobile-push|unregister",
  ]);

  // 2) Direct module sequence: Session A grant -> sign-out -> Session B grant/getToken/sign-out
  // -> delayed Session A getToken STILL cancels without invoking native get_token.
  const commands: string[] = [];
  const module = createTakosMobilePushPluginModule({
    invoke: (async (command: string) => {
      commands.push(command);
      if (command === "plugin:mobile-push|request_permission") {
        return { granted: true };
      }
      if (command === "plugin:mobile-push|get_token") {
        return {
          token: "session-b-token",
          provider: "fcm",
          environment: "production",
        };
      }
      return undefined;
    }) as typeof invoke,
    addPluginListener: (async () => listener()) as typeof addPluginListener,
  });

  // Calling getToken() without a granted requestPermission() in the current epoch must fail closed.
  await expect(module.getToken()).rejects.toThrow("cancelled by sign-out");
  expect(commands).toEqual([]);

  // Session A grant -> sign-out -> getToken() must not invoke native get_token.
  expect(await module.requestPermission()).toEqual({ granted: true });
  await module.unregister!();
  await expect(module.getToken()).rejects.toThrow("cancelled by sign-out");
  expect(commands).toEqual([
    "plugin:mobile-push|request_permission",
    "plugin:mobile-push|unregister",
  ]);

  // Session B grant -> getToken() succeeds -> sign-out -> delayed Session A getToken() still blocked.
  commands.length = 0;
  expect(await module.requestPermission()).toEqual({ granted: true });
  expect(await module.getToken()).toEqual({
    token: "session-b-token",
    provider: "fcm",
    environment: "production",
  });
  await module.unregister!();
  await expect(module.getToken()).rejects.toThrow("cancelled by sign-out");
  expect(commands).toEqual([
    "plugin:mobile-push|request_permission",
    "plugin:mobile-push|get_token",
    "plugin:mobile-push|unregister",
  ]);
});

test("R6 [P2]: same-session listener activity before sign-out does not suppress corrective unregister for a late getToken", async () => {
  const invoked: string[] = [];
  let releaseGetToken!: () => void;

  const module = createTakosMobilePushPluginModule({
    invoke: (async (command: string) => {
      invoked.push(command);
      if (command === "plugin:mobile-push|request_permission") {
        return { granted: true };
      }
      if (command === "plugin:mobile-push|get_token") {
        await new Promise<void>((resolve) => {
          releaseGetToken = resolve;
        });
        return {
          token: "late-same-session-token",
          provider: "fcm",
          environment: "production",
        };
      }
      return undefined;
    }) as typeof invoke,
    addPluginListener: (async () => listener()) as typeof addPluginListener,
  });

  expect(await module.requestPermission()).toEqual({ granted: true });
  const pendingToken = module.getToken();
  // Same-session listener activation occurs BEFORE sign-out.
  await module.onNotificationReceived!(() => undefined);
  await module.unregister!();

  releaseGetToken();
  await expect(pendingToken).rejects.toThrow("cancelled by sign-out");
  expect(invoked).toEqual([
    "plugin:mobile-push|request_permission",
    "plugin:mobile-push|get_token",
    "plugin:mobile-push|activate_event",
    "plugin:mobile-push|unregister",
    "plugin:mobile-push|unregister",
  ]);
});

function listener(onUnregister: () => void = () => undefined): PluginListener {
  return {
    plugin: "mobile-push",
    event: "test",
    channelId: 1,
    async unregister() {
      onUnregister();
    },
  } as PluginListener;
}
