import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  createFirstRunActions,
  createHostCenterHref,
  createTakosumiAppConnectHref,
  parseMobileConnectInput,
  parseTakosumiConnectCallback,
  takosumiAppHandoffFromSearch,
} from "@takosjp/mobile-kit";

import { productAdapter } from "../src/product.ts";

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
