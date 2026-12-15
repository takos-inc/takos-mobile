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
  detectTauriRuntime,
  installTauriSafeGlobalFetch,
  type NativeBridge,
  type TauriPushNotificationsAdapter,
} from "@takosjp/mobile-kit";
import { takosMobilePushPlugin } from "./mobile-push.ts";
import { productAdapter } from "./product.ts";

export interface ProductNativeBridgeOptions {
  readonly pushNotifications?: TauriPushNotificationsAdapter;
}

export function createProductNativeBridge(
  options: ProductNativeBridgeOptions = {},
): NativeBridge {
  // Host traffic must leave the native side, not the WebView: the WebView
  // origin is `tauri://` / `http://tauri.localhost`, which no Takos host
  // allows through CORS. mobile-kit's installTauriSafeGlobalFetch routes
  // external HTTP(S) traffic through `@tauri-apps/plugin-http` with redirect
  // guards while preserving WebView fetch for Tauri IPC and local assets.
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
