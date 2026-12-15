import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import {
  createFirstRunActions,
  createHostCenterHref,
  createMobileClientController,
  createTakosumiAppConnectHref,
  createTauriRoutedFetch,
  installTauriSafeGlobalFetch,
  parseMobileConnectInput,
  parseTakosumiConnectCallback,
  takosumiAppHandoffFromSearch,
} from "@takosjp/mobile-kit";

import { takosMobileClientCopy, takosMobileShellCopy } from "../src/copy.ts";
import { productAdapter } from "../src/product.ts";
import { inspectOpaqueRgbPng } from "../scripts/inspect-ios-app.mjs";

test("Takos mobile exposes Takosumi Host Center install roundtrip", () => {
  expect(createFirstRunActions(productAdapter).map((action) => action.id)).toEqual(
    ["url", "qr", "host"],
  );
  const nonce = "nonce_0123456789ABCDEF";
  const hostCenter = new URL(
    createHostCenterHref({
      adapter: productAdapter,
      returnUri: "takos://connect",
      handoffNonce: nonce,
    }),
  );
  expect(hostCenter.origin + hostCenter.pathname).toBe(
    "https://app.takosumi.com/install",
  );
  expect(hostCenter.searchParams.get("git")).toBe(
    "https://github.com/takos-inc/takos.git",
  );
  expect(hostCenter.searchParams.get("path")).toBe("deploy/takoform-edge-v1");
  expect(hostCenter.searchParams.get("product")).toBe("takos");
  expect(hostCenter.searchParams.get("return_uri")).toBe("takos://connect");
  expect(hostCenter.searchParams.get("handoff_nonce")).toBe(nonce);

  const handoff = takosumiAppHandoffFromSearch(hostCenter.search);
  expect(handoff).toBeDefined();
  const returnHref = createTakosumiAppConnectHref({
    handoff: handoff!,
    hostUrl: "https://workspace.example.com",
  });
  expect(returnHref).toBeDefined();
  const payload = parseMobileConnectInput(returnHref!);
  expect(payload.hostUrl).toBe("https://workspace.example.com");
  expect(payload.product).toBe("takos");
  expect(payload.handoffNonce).toBe(nonce);

  const verified = parseTakosumiConnectCallback({
    callbackUrl: returnHref!,
    adapter: productAdapter,
    expectedNonce: nonce,
    requireVerifiedNonce: true,
  });
  expect(verified.roundtripVerified).toBe(true);
  expect(verified.payload.hostUrl).toBe("https://workspace.example.com");

  for (const spoofed of [
    `yurucommu://connect?host_url=https%3A%2F%2Fworkspace.example.com&product=takos&handoff_nonce=${nonce}`,
    `takos://connect?host_url=https%3A%2F%2Fworkspace.example.com&product=yurucommu&handoff_nonce=${nonce}`,
    `takos://connect?host_url=https%3A%2F%2Fworkspace.example.com&host_url=https%3A%2F%2Fevil.example&handoff_nonce=${nonce}`,
    `takos://connect?host_url=http%3A%2F%2F127.0.0.1%3A8787&product=takos&handoff_nonce=${nonce}`,
  ]) {
    expect(
      () =>
        parseTakosumiConnectCallback({
          callbackUrl: spoofed,
          adapter: productAdapter,
          expectedNonce: nonce,
          requireVerifiedNonce: true,
        }),
      spoofed,
    ).toThrow();
  }
});

test("Takos mobile requests Takos API and Capsule delegation scopes", () => {
  expect(productAdapter.oidcScopes).toEqual(
    expect.arrayContaining([
      "openid",
      "profile",
      "email",
      "offline_access",
      "capsules:read",
      "capsules:write",
      "spaces:read",
      "spaces:write",
      "threads:read",
      "threads:write",
      "runs:read",
      "runs:write",
    ]),
  );
});

test("Takos mobile has an exact callback scheme and a fail-closed WebView CSP", () => {
  const config = JSON.parse(
    readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"),
  ) as {
    readonly app?: { readonly security?: { readonly csp?: unknown } };
    readonly plugins?: {
      readonly "deep-link"?: {
        readonly mobile?: readonly { readonly scheme?: readonly string[] }[];
      };
    };
  };
  const csp = config.app?.security?.csp;
  expect(productAdapter.mobileScheme).toBe("takos");
  expect(config.plugins?.["deep-link"]?.mobile?.[0]?.scheme).toContain("takos");
  expect(typeof csp).toBe("string");
  expect(csp).toContain("default-src 'self'");
  expect(csp).toContain("object-src 'none'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).toContain("http://ipc.localhost");
  expect(csp).not.toContain("http://*");
});

test("Takos desktop stores the Stronghold seed in an OS credential store", () => {
  const cargo = readFileSync(
    new URL("../src-tauri/Cargo.toml", import.meta.url),
    "utf8",
  );
  const pluginCargo = readFileSync(
    new URL("../src-tauri/plugins/keystore/Cargo.toml", import.meta.url),
    "utf8",
  );
  const rustEntry = readFileSync(
    new URL("../src-tauri/src/lib.rs", import.meta.url),
    "utf8",
  );
  const plugin = readFileSync(
    new URL("../src-tauri/plugins/keystore/src/lib.rs", import.meta.url),
    "utf8",
  );

  expect(cargo).toContain(
    'tauri-plugin-keystore = { path = "plugins/keystore" }',
  );
  expect(pluginCargo).toContain('keyring = { version = "3.6.3"');
  expect(rustEntry).toContain(".plugin(tauri_plugin_keystore::init())");
  expect(plugin).not.toContain("#![cfg(mobile)]");
});

test("Takos mobile hardens redirect guard, biometric status, CSP, viewport safe-area, and iOS minimum version", () => {
  const nativeSource = readFileSync(
    new URL("../src/native.ts", import.meta.url),
    "utf8",
  );
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const mainSource = readFileSync(
    new URL("../src/main.tsx", import.meta.url),
    "utf8",
  );
  const tauriConf = JSON.parse(
    readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"),
  ) as {
    readonly bundle?: {
      readonly iOS?: { readonly minimumSystemVersion?: string };
    };
  };

  expect(nativeSource).toContain("installTauriSafeGlobalFetch");
  expect(nativeSource).toContain("installTauriSafeGlobalFetch(tauriFetch)");
  expect(nativeSource).not.toContain("export function createTauriRoutedFetch");
  expect(nativeSource).not.toContain("export function installTauriSafeGlobalFetch");
  expect(nativeSource).not.toMatch(/\bglobalThis\.fetch\s*=/u);
  expect(nativeSource).toContain("checkStatus");
  expect(html).toContain("viewport-fit=cover");
  // No inline <script> blocks (all script tags must have an external src).
  const scripts = [...html.matchAll(/<script\b([^>]*)>/giu)];
  expect(scripts.length).toBeGreaterThan(0);
  for (const script of scripts) {
    expect(script[1]).toMatch(/\bsrc=/iu);
  }
  expect(mainSource).toContain("document.documentElement.lang");
  expect(mainSource).toContain("reactiveHomeExtra: true");
  expect(mainSource).not.toMatch(/renderHomeExtra:\s*\(\s*\{/u);
  expect(tauriConf.bundle?.iOS?.minimumSystemVersion).toBe("15.4");
});

test("Takos mobile provides complete English copy overrides with no Japanese controller fallbacks", () => {
  const japaneseRe = /[\u3040-\u30ff\u3400-\u9fff]/u;
  const clientEntries = Object.entries(takosMobileClientCopy);
  expect(clientEntries.length).toBe(46);
  for (const [key, value] of clientEntries) {
    expect(typeof value, key).toBe("string");
    expect(value.trim().length, key).toBeGreaterThan(0);
    expect(japaneseRe.test(value), `Japanese text in clientCopy.${key}`).toBe(
      false,
    );
  }
  for (const [key, value] of Object.entries(takosMobileShellCopy)) {
    if (typeof value === "string") {
      expect(japaneseRe.test(value), `Japanese text in shellCopy.${key}`).toBe(
        false,
      );
    }
  }
  expect(takosMobileShellCopy.clientCopy).toBe(takosMobileClientCopy);

  const controller = createMobileClientController({
    adapter: productAdapter,
    nativeBridge: {
      capabilities: {
        deepLinks: false,
        externalBrowser: false,
        qrScanner: false,
        persistentStorage: false,
        secureStorage: false,
        biometricAuth: false,
        localNotifications: false,
        pushNotifications: false,
        nativeCall: false,
      },
      getLaunchPayload: async () => undefined,
      openExternalUrl: async () => undefined,
    },
    copy: takosMobileClientCopy,
    homeLabel: "workspace",
  });
  expect(japaneseRe.test(controller.getState().status)).toBe(false);
  expect(controller.getState().status).toBe(takosMobileClientCopy.initialStatus);
});

test("Takos mobile accent color satisfies WCAG AA normal-text contrast (>= 4.5:1)", () => {
  function relativeLuminance(hex: string): number {
    const clean = hex.replace(/^#/, "");
    const channels = [0, 2, 4].map((offset) => {
      const value = Number.parseInt(clean.slice(offset, offset + 2), 16) / 255;
      return value <= 0.04045
        ? value / 12.92
        : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  }
  function contrastRatio(left: string, right: string): number {
    const l1 = relativeLuminance(left);
    const l2 = relativeLuminance(right);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  }

  expect(productAdapter.accentColor).toBe("#C62828");
  expect(contrastRatio(productAdapter.accentColor, "#ffffff")).toBeGreaterThanOrEqual(4.5);
  expect(contrastRatio(productAdapter.accentColor, "#f7f8f4")).toBeGreaterThanOrEqual(4.5);
});

test("All checked-in iOS AppIcons are opaque RGB PNGs (colorType=2, no alpha/tRNS)", () => {
  const iosIconsDir = new URL("../src-tauri/icons/ios/", import.meta.url);
  const files = readdirSync(iosIconsDir).filter((name) => name.endsWith(".png"));
  expect(files.length).toBeGreaterThan(0);
  for (const name of files) {
    const bytes = readFileSync(new URL(name, iosIconsDir));
    expect(inspectOpaqueRgbPng(bytes), name).toBeNull();
  }
});

test("mobile-kit installTauriSafeGlobalFetch preserves WebView IPC transport without recursion while blocking external redirects", async () => {
  let ipcFetchCalls = 0;
  let nativeFetchCalls = 0;
  let observedMaxRedirections: number | undefined;
  let routedFetch!: typeof fetch;

  // Simulate Tauri's iOS IPC transport calling routed global fetch("ipc://localhost/...")
  // from inside plugin:http|fetch and plugin:store|load.
  const simulatedWebViewFetch = async (input: RequestInfo | URL) => {
    ipcFetchCalls += 1;
    expect(ipcFetchCalls).toBeLessThanOrEqual(4);
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    expect(
      url.startsWith("ipc://localhost/") ||
        url.startsWith("http://ipc.localhost/") ||
        url.startsWith("tauri://localhost/") ||
        url === "/assets/logo.svg",
    ).toBe(true);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const simulatedTauriHttpFetch = async (
    _input: RequestInfo | URL,
    init?: RequestInit & { maxRedirections?: number },
  ) => {
    nativeFetchCalls += 1;
    observedMaxRedirections = init?.maxRedirections;
    // Trigger Tauri IPC through the replaced global fetch (would infinitely recurse
    // if ipc://localhost were routed back into nativeFetch!).
    const ipcResponse = await routedFetch(
      "ipc://localhost/plugin%3Ahttp%7Cfetch",
      { method: "POST" },
    );
    expect(ipcResponse.status).toBe(200);
    return new Response(JSON.stringify({ spaces: [] }), { status: 200 });
  };

  const target = { fetch: simulatedWebViewFetch as typeof fetch };
  const baseHref = () => "tauri://localhost/";
  const installed = installTauriSafeGlobalFetch(simulatedTauriHttpFetch, {
    target,
    baseHref,
  });
  expect(installed.installed).toBe(true);
  routedFetch = target.fetch;

  // Idempotent re-install returns the exact same routed fetch function.
  const reinstalled = installTauriSafeGlobalFetch(simulatedTauriHttpFetch, {
    target,
    baseHref,
  });
  expect(reinstalled.fetch).toBe(installed.fetch);

  // 1. Direct Tauri IPC & local asset URLs go straight to WebView fetch (0 nativeFetch calls).
  const storeRes = await routedFetch("ipc://localhost/plugin%3Astore%7Cload", {
    method: "POST",
  });
  expect(storeRes.status).toBe(200);
  const localAssetRes = await routedFetch("/assets/logo.svg");
  expect(localAssetRes.status).toBe(200);
  expect(ipcFetchCalls).toBe(2);
  expect(nativeFetchCalls).toBe(0);

  // 2. External host request goes through safe native fetch (with maxRedirections: 0),
  //    whose internal IPC call resolves cleanly via WebView fetch in 1 hop.
  const apiRes = await routedFetch("https://takos.example/api/spaces", {
    redirect: "error",
  });
  expect(apiRes.status).toBe(200);
  expect(nativeFetchCalls).toBe(1);
  expect(ipcFetchCalls).toBe(3);
  expect(observedMaxRedirections).toBe(0);

  // 3. Direct createTauriRoutedFetch also routes http://ipc.localhost natively.
  const directRouted = createTauriRoutedFetch(simulatedTauriHttpFetch, {
    nativeFetch: simulatedWebViewFetch,
    baseHref: "tauri://localhost/",
  });
  const httpIpcRes = await directRouted(
    "http://ipc.localhost/plugin%3Ahttp%7Cfetch",
    { method: "POST" },
  );
  expect(httpIpcRes.status).toBe(200);
  expect(ipcFetchCalls).toBe(4);
  expect(nativeFetchCalls).toBe(1);

  installed.restore();
  expect(target.fetch).toBe(simulatedWebViewFetch);
});
