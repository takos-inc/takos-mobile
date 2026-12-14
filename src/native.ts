import { invoke } from "@tauri-apps/api/core";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { appDataDir, join } from "@tauri-apps/api/path";
import {
  checkPermissions,
  Format,
  requestPermissions,
  scan,
} from "@tauri-apps/plugin-barcode-scanner";
import { authenticate, checkStatus } from "@tauri-apps/plugin-biometric";
import { getCurrent, onOpenUrl } from "@tauri-apps/plugin-deep-link";
import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
} from "@tauri-apps/plugin-notification";
import { openUrl } from "@tauri-apps/plugin-opener";
import { platform } from "@tauri-apps/plugin-os";
import { load } from "@tauri-apps/plugin-store";
import { Stronghold } from "@tauri-apps/plugin-stronghold";
import {
  createTauriMobileDefaultProductBridge,
  createTauriSafeFetch,
  detectTauriRuntime,
  type FetchLike,
  type NativeBridge,
  type TauriHttpFetchLike,
  type TauriPushNotificationsAdapter,
} from "@takosjp/mobile-kit";
import { takosMobilePushPlugin } from "./mobile-push.ts";
import { productAdapter } from "./product.ts";

export interface ProductNativeBridgeOptions {
  readonly pushNotifications?: TauriPushNotificationsAdapter;
}

const TAURI_INTERNAL_HOSTS = new Set([
  "ipc.localhost",
  "tauri.localhost",
  "asset.localhost",
]);

const TAURI_ROUTED_FETCH_MARKER = Symbol.for(
  "takos.mobile.tauriRoutedFetch",
);

let capturedOriginalWebViewFetch: typeof fetch | undefined;

export function isTauriInternalOrLocalRequest(
  input: RequestInfo | URL,
  baseHref?: string,
): boolean {
  const rawUrl =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  let parsed: URL;
  try {
    parsed = baseHref ? new URL(rawUrl, baseHref) : new URL(rawUrl);
  } catch {
    return true;
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "http:" && protocol !== "https:") {
    // Tauri custom protocols (ipc:, tauri:, asset:), data:, blob:, etc. must
    // always stay on the WebView's native fetch transport.
    return true;
  }
  const hostname = parsed.hostname.toLowerCase();
  return (
    TAURI_INTERNAL_HOSTS.has(hostname) ||
    hostname.endsWith(".ipc.localhost")
  );
}

/**
 * Routes external HTTP(S) host traffic through `@tauri-apps/plugin-http`
 * (wrapped with `createTauriSafeFetch` to enforce `redirect: "error"` /
 * `"manual"`), while preserving the original WebView `fetch` for Tauri's own
 * internal IPC (`ipc://localhost/...`, `http(s)://ipc.localhost/...`) and
 * WebView-local asset URLs so Tauri's IPC transport never recurses into
 * `plugin:http|fetch`.
 */
export function createTauriRoutedFetch(options: {
  readonly webViewFetch: FetchLike;
  readonly nativeFetch: TauriHttpFetchLike;
  readonly getBaseHref?: () => string | undefined;
}): FetchLike {
  const safeNativeFetch = createTauriSafeFetch(options.nativeFetch);
  const routedFetch: FetchLike = (input, init) => {
    const baseHref = options.getBaseHref?.();
    if (isTauriInternalOrLocalRequest(input, baseHref)) {
      return options.webViewFetch(input, init);
    }
    return safeNativeFetch(input, init);
  };
  Object.defineProperty(routedFetch, TAURI_ROUTED_FETCH_MARKER, {
    value: true,
    enumerable: false,
  });
  return routedFetch;
}

export function installTauriSafeGlobalFetch(
  nativeFetch: TauriHttpFetchLike = tauriFetch,
): void {
  const current = globalThis.fetch as
    | (typeof fetch & { readonly [TAURI_ROUTED_FETCH_MARKER]?: boolean })
    | undefined;
  if (!current || current[TAURI_ROUTED_FETCH_MARKER]) {
    return;
  }
  if (!capturedOriginalWebViewFetch) {
    capturedOriginalWebViewFetch = current.bind(globalThis);
  }
  globalThis.fetch = createTauriRoutedFetch({
    webViewFetch: capturedOriginalWebViewFetch,
    nativeFetch,
    getBaseHref: () => globalThis.location?.href,
  }) as typeof fetch;
}

export function createProductNativeBridge(
  options: ProductNativeBridgeOptions = {},
): NativeBridge {
  // Host traffic must leave the native side, not the WebView: the WebView
  // origin is `tauri://` / `http://tauri.localhost`, which no Takos host
  // allows through CORS. Keep Tauri's own IPC and local WebView URLs on the
  // original WebView fetch so iOS/desktop IPC never recurses.
  if (detectTauriRuntime()) {
    installTauriSafeGlobalFetch(tauriFetch);
  }
  const opener = { openUrl };
  const store = { load };
  return createTauriMobileDefaultProductBridge({
    productAdapter,
    keychainService: "jp.takos.mobile",
    invoke,
    path: {
      appDataDir,
      join,
    },
    deepLink: {
      getCurrent,
      onOpenUrl,
    },
    opener,
    store,
    stronghold: Stronghold,
    platform: {
      platform,
    },
    notification: {
      isPermissionGranted,
      requestPermission,
      sendNotification,
    },
    barcodeScanner: {
      scan,
      qrCodeFormat: Format.QRCode,
      checkPermissions,
      requestPermissions,
    },
    pushNotifications: options.pushNotifications,
    mobilePush: takosMobilePushPlugin,
    biometric: {
      authenticate,
      checkStatus,
    },
    clipboard: {
      writeText,
    },
  });
}
