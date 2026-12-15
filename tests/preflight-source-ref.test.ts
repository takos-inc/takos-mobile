import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  buildMobilePreflightSourceRefStatus,
  extractPinnedMobileKitSourceRef,
  REQUIRED_MOBILE_KIT_PATHS,
} from "../scripts/check-mobile-preflight-source-ref.mjs";
import { inspectManifestXmlTree } from "../scripts/inspect-android-apk.mjs";
import {
  compareSemverMinimum,
  inspectIosInfoPlistObject,
  inspectOpaqueRgbPng,
} from "../scripts/inspect-ios-app.mjs";

const pinnedRef = "1".repeat(40);
const overrideRef = "3".repeat(40);

test("mobile preflight source ref parser accepts quoted, unquoted, and expression pins", () => {
  expect(
    extractPinnedMobileKitSourceRef(
      `MOBILE_KIT_SOURCE_REF: \${{ inputs.ref || '${pinnedRef}' }}`,
    ),
  ).toBe(pinnedRef);
  expect(
    extractPinnedMobileKitSourceRef(
      `  MOBILE_KIT_SOURCE_REF: "\${{ inputs.ref || '${pinnedRef}' }}"`,
    ),
  ).toBe(pinnedRef);
  expect(
    extractPinnedMobileKitSourceRef(`  MOBILE_KIT_SOURCE_REF: ${pinnedRef}`),
  ).toBe(pinnedRef);
  expect(
    extractPinnedMobileKitSourceRef(`  MOBILE_KIT_SOURCE_REF: "${pinnedRef}"`),
  ).toBe(pinnedRef);
  expect(
    extractPinnedMobileKitSourceRef(`  MOBILE_KIT_SOURCE_REF: '${pinnedRef}'`),
  ).toBe(pinnedRef);
  expect(
    extractPinnedMobileKitSourceRef(
      `  MOBILE_KIT_SOURCE_REF: ${pinnedRef} # pinned`,
    ),
  ).toBe(pinnedRef);
  expect(
    extractPinnedMobileKitSourceRef("MOBILE_KIT_SOURCE_REF: main"),
  ).toBeNull();
  expect(
    extractPinnedMobileKitSourceRef(`# MOBILE_KIT_SOURCE_REF: ${pinnedRef}`),
  ).toBeNull();
  expect(
    extractPinnedMobileKitSourceRef(`MOBILE_KIT_SOURCE_REF: ${pinnedRef}a`),
  ).toBeNull();
  expect(
    extractPinnedMobileKitSourceRef(
      `MOBILE_KIT_SOURCE_REF: \${{ inputs.ref || 'main' || '${pinnedRef}' }}`,
    ),
  ).toBeNull();
});

test("mobile preflight source status reports only local committed parity", () => {
  const status = buildMobilePreflightSourceRefStatus({
    pinnedRef,
    mobileKitHead: pinnedRef,
  });

  expect(status).toMatchObject({
    schema: "takos.mobile-preflight-source-ref-status.v1",
    scope: "local-committed-parity",
    status: "local-parity-ready",
    localParityReady: true,
    remoteReachability: {
      status: "not-checked",
      requiredProof: "successful-hosted-actions-checkout",
    },
    blockers: [],
  });
  expect(status).not.toHaveProperty("ready");
  expect(status.requiredPaths).toEqual([...REQUIRED_MOBILE_KIT_PATHS]);
});

test("mobile preflight source status handles workflow_dispatch override refs cleanly", () => {
  const ready = buildMobilePreflightSourceRefStatus({
    pinnedRef,
    overrideRef,
    mobileKitHead: overrideRef,
  });
  expect(ready.localParityReady).toBe(true);
  expect(ready.overrideRef).toBe(overrideRef);
  expect(ready.blockers).toEqual([]);

  const drifted = buildMobilePreflightSourceRefStatus({
    pinnedRef,
    overrideRef,
    mobileKitHead: pinnedRef,
  });
  expect(drifted.localParityReady).toBe(false);
  expect(drifted.blockers[0].reasons).toEqual([
    expect.objectContaining({ id: "pin_drift" }),
  ]);

  const invalid = buildMobilePreflightSourceRefStatus({
    pinnedRef,
    overrideRef: "main",
    mobileKitHead: pinnedRef,
  });
  expect(invalid.localParityReady).toBe(false);
  expect(invalid.blockers[0].reasons).toEqual([
    expect.objectContaining({ id: "invalid_override_ref" }),
  ]);
});

test("mobile preflight source status exposes one repo-owned pending blocker", () => {
  const head = "2".repeat(40);
  const requiredPath = REQUIRED_MOBILE_KIT_PATHS[0];
  const status = buildMobilePreflightSourceRefStatus({
    pinnedRef,
    mobileKitHead: head,
    dirtyMobileKitEntries: [`?? ${requiredPath}`],
    missingFromHead: [requiredPath],
    missingFromPinnedRef: [requiredPath],
  });

  expect(status).toMatchObject({
    scope: "local-committed-parity",
    status: "source-ref-pending",
    localParityReady: false,
    remoteReachability: {
      status: "not-checked",
      requiredProof: "successful-hosted-actions-checkout",
    },
    blockers: [
      {
        id: "native_preflight.source_ref_pending",
        actionability: "repo",
        owner: "cross-repo-release-maintainer",
        reasons: [
          { id: "pin_drift" },
          { id: "mobile_kit_uncommitted" },
          { id: "head_missing_required_paths" },
          { id: "pin_missing_required_paths" },
        ],
      },
    ],
  });
});

test("CI and native preflight workflows pin mobile-kit, takos, and actions consistently", () => {
  type WorkflowDoc = {
    on?: Record<string, unknown>;
    env?: Record<string, string>;
    jobs?: Record<
      string,
      {
        steps?: Array<{
          uses?: string;
          run?: string;
          env?: Record<string, string>;
          with?: Record<string, unknown>;
        }>;
      }
    >;
  };
  const parseYaml = (source: string) =>
    (Bun as unknown as { YAML: { parse(text: string): WorkflowDoc } }).YAML.parse(
      source,
    );
  const readWorkflow = (name: string) => {
    const raw = readFileSync(
      new URL(`../.github/workflows/${name}`, import.meta.url),
      "utf8",
    );
    return { raw, doc: parseYaml(raw) };
  };

  const expectedKitRef = "b9d82f8e91c27175f4bbd8d7bc7ca6d2b3625a61";
  const expectedTakosRef = "d88bf3978b1ec883aa2f72c85cc3fc479a311266";
  const ci = readWorkflow("ci.yml");
  const mobileNative = readWorkflow("mobile-native-preflight.yml");
  const nativePreflight = readWorkflow("native-preflight.yml");

  expect(extractPinnedMobileKitSourceRef(ci.raw)).toBe(expectedKitRef);
  expect(extractPinnedMobileKitSourceRef(mobileNative.raw)).toBe(
    expectedKitRef,
  );
  expect(extractPinnedMobileKitSourceRef(nativePreflight.raw)).toBe(
    expectedKitRef,
  );
  expect(nativePreflight.doc.env?.TAKOS_SOURCE_REF).toBe(expectedTakosRef);
  expect(mobileNative.doc.env?.TAKOS_SOURCE_REF).toBe(expectedTakosRef);
  expect(mobileNative.doc.on).toHaveProperty("pull_request");
  expect(mobileNative.doc.on).toHaveProperty("workflow_dispatch");

  const findCheckout = (doc: WorkflowDoc, jobId: string, repository: string) =>
    doc.jobs?.[jobId]?.steps?.find(
      (step) =>
        step.uses?.startsWith("actions/checkout@") &&
        step.with?.repository === repository,
    );

  expect(
    findCheckout(ci.doc, "quality", "tako0614/mobile-kit")?.with,
  ).toMatchObject({
    ref: "${{ env.MOBILE_KIT_SOURCE_REF }}",
    path: "mobile-kit",
    "persist-credentials": false,
  });
  expect(
    findCheckout(nativePreflight.doc, "preflight", "tako0614/mobile-kit")?.with,
  ).toMatchObject({
    ref: "${{ env.MOBILE_KIT_SOURCE_REF }}",
    path: "mobile-kit",
    "persist-credentials": false,
  });
  expect(
    findCheckout(nativePreflight.doc, "preflight", "takos-inc/takos")?.with,
  ).toMatchObject({
    ref: "${{ env.TAKOS_SOURCE_REF }}",
    path: "takos",
    "persist-credentials": false,
  });
  expect(
    findCheckout(mobileNative.doc, "repository-contract", "takos-inc/takos")
      ?.with,
  ).toMatchObject({
    ref: "${{ env.TAKOS_SOURCE_REF }}",
    path: "takos",
    "persist-credentials": false,
  });

  // Verify every GitHub Action reference across all workflows is 40-char SHA-pinned.
  for (const workflow of [ci, nativePreflight, mobileNative]) {
    for (const job of Object.values(workflow.doc.jobs ?? {})) {
      for (const step of job.steps ?? []) {
        if (step.uses) {
          expect(step.uses).toMatch(/@[0-9a-f]{40}$/u);
        }
      }
    }
  }

  // Verify rust-security ignores ONLY the two Stronghold-locked advisories.
  const auditStep = mobileNative.doc.jobs?.["rust-security"]?.steps?.find(
    (step) => step.run?.includes("cargo audit"),
  );
  const ignoredAdvisories = [
    ...(auditStep?.run?.matchAll(/--ignore\s+(RUSTSEC-\d{4}-\d{4})/gu) ?? []),
  ].map((match) => match[1]);
  expect(ignoredAdvisories).toEqual([
    "RUSTSEC-2026-0387",
    "RUSTSEC-2026-0620",
  ]);

  // Verify every job that checks out mobile-kit validates MOBILE_KIT_SOURCE_REF
  // is a 40-char SHA BEFORE running actions/checkout, and pins the checkout ref.
  for (const jobId of ["repository-contract", "android", "ios"]) {
    const steps = mobileNative.doc.jobs?.[jobId]?.steps ?? [];
    const validateIdx = steps.findIndex((step) =>
      step.run?.includes("^[0-9a-f]{40}$"),
    );
    const checkoutIdx = steps.findIndex(
      (step) =>
        step.uses?.startsWith("actions/checkout@") &&
        step.with?.repository === "tako0614/mobile-kit",
    );
    expect(validateIdx).toBeGreaterThanOrEqual(0);
    expect(checkoutIdx).toBeGreaterThan(validateIdx);
    expect(steps[checkoutIdx]?.with).toMatchObject({
      ref: "${{ env.MOBILE_KIT_SOURCE_REF }}",
      path: "mobile-kit",
      "persist-credentials": false,
    });
  }

  // Verify Rust toolchain meets Cargo MSRV and JS/Rust Tauri plugin minor
  // versions stay in lockstep across package.json and src-tauri/Cargo.lock.
  expect(
    compareSemverMinimum(nativePreflight.doc.env?.RUST_TOOLCHAIN ?? "", "1.94"),
  ).toBe(true);
  expect(
    compareSemverMinimum(mobileNative.doc.env?.RUST_TOOLCHAIN ?? "", "1.94"),
  ).toBe(true);
  const pkg = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const cargoLock = readFileSync(
    new URL("../src-tauri/Cargo.lock", import.meta.url),
    "utf8",
  );
  const cargoVersions = new Map<string, string>();
  for (const match of cargoLock.matchAll(
    /\[\[package\]\]\nname = "(tauri[^"]*)"\nversion = "([^"]+)"/gu,
  )) {
    cargoVersions.set(match[1], match[2]);
  }
  const majorMinor = (version: string) =>
    version.replace(/^[^0-9]*/u, "").split(".").slice(0, 2).join(".");
  const pairedPlugins = [
    ["@tauri-apps/api", "tauri"],
    ["@tauri-apps/cli", "tauri"],
    ["@tauri-apps/plugin-barcode-scanner", "tauri-plugin-barcode-scanner"],
    ["@tauri-apps/plugin-biometric", "tauri-plugin-biometric"],
    ["@tauri-apps/plugin-clipboard-manager", "tauri-plugin-clipboard-manager"],
    ["@tauri-apps/plugin-deep-link", "tauri-plugin-deep-link"],
    ["@tauri-apps/plugin-http", "tauri-plugin-http"],
    ["@tauri-apps/plugin-notification", "tauri-plugin-notification"],
    ["@tauri-apps/plugin-opener", "tauri-plugin-opener"],
    ["@tauri-apps/plugin-os", "tauri-plugin-os"],
    ["@tauri-apps/plugin-store", "tauri-plugin-store"],
    ["@tauri-apps/plugin-stronghold", "tauri-plugin-stronghold"],
  ] as const;
  for (const [jsPkg, rustCrate] of pairedPlugins) {
    const jsSpec = pkg.dependencies?.[jsPkg] ?? pkg.devDependencies?.[jsPkg];
    const rustVer = cargoVersions.get(rustCrate);
    expect(jsSpec).toBeDefined();
    expect(rustVer).toBeDefined();
    expect(majorMinor(jsSpec!)).toBe(majorMinor(rustVer!));
  }
});

test("Android APK manifest inspector enforces backup, camera, deep-link, and FCM rules", () => {
  const validManifest = `
E: manifest (line=1)
  E: uses-feature (line=2)
    A: android:name(0x01010003)="android.hardware.camera.any" (Raw: "android.hardware.camera.any")
    A: android:required(0x0101028e)=(type 0x12)0x0
  E: uses-feature (line=3)
    A: android:name(0x01010003)="android.hardware.camera" (Raw: "android.hardware.camera")
    A: android:required(0x0101028e)=(type 0x12)0x0
  E: uses-feature (line=4)
    A: android:name(0x01010003)="android.hardware.camera.autofocus" (Raw: "android.hardware.camera.autofocus")
    A: android:required(0x0101028e)=(type 0x12)0x0
  E: application (line=5)
    A: android:allowBackup(0x01010280)=(type 0x12)0x0
    A: android:dataExtractionRules(0x0101063e)=@0x7f100000
    A: android:debuggable(0x0101000f)=(type 0x12)0xffffffff
    E: activity (line=6)
      A: android:exported(0x01010010)=(type 0x12)0xffffffff
      E: intent-filter (line=7)
        E: action (line=8)
          A: android:name(0x01010003)="android.intent.action.VIEW"
        E: category (line=9)
          A: android:name(0x01010003)="android.intent.category.DEFAULT"
        E: category (line=10)
          A: android:name(0x01010003)="android.intent.category.BROWSABLE"
        E: data (line=11)
          A: android:scheme(0x01010027)="takos"
    E: service (line=12)
      A: android:name(0x01010003)="jp.takos.mobile.push.TakosFirebaseMessagingService"
      A: android:exported(0x01010010)=(type 0x12)0x0
      E: intent-filter (line=13)
        E: action (line=14)
          A: android:name(0x01010003)="com.google.firebase.MESSAGING_EVENT"
    E: meta-data (line=15)
      A: android:name(0x01010003)="firebase_messaging_installation_id_enabled"
      A: android:value(0x01010024)=(type 0x12)0xffffffff
    E: meta-data (line=16)
      A: android:name(0x01010003)="firebase_messaging_auto_init_enabled"
      A: android:value(0x01010024)=(type 0x12)0x0
`;

  expect(
    inspectManifestXmlTree(validManifest, {
      schemes: ["takos"],
      allowDebuggable: true,
    }),
  ).toEqual([]);
  expect(
    inspectManifestXmlTree(validManifest, {
      schemes: ["takos"],
      allowDebuggable: false,
    }),
  ).toContain("Release APK is debuggable");

  const brokenManifest = validManifest
    .replace(
      'A: android:allowBackup(0x01010280)=(type 0x12)0x0',
      'A: android:allowBackup(0x01010280)=(type 0x12)0xffffffff',
    )
    .replace(
      'A: android:required(0x0101028e)=(type 0x12)0x0',
      'A: android:required(0x0101028e)=(type 0x12)0xffffffff',
    )
    .replace(
      'A: android:name(0x01010003)="jp.takos.mobile.push.TakosFirebaseMessagingService"',
      'A: android:name(0x01010003)="com.example.OtherMessagingService"',
    );
  const brokenIssues = inspectManifestXmlTree(brokenManifest, {
    schemes: ["takos"],
    allowDebuggable: true,
  });
  expect(brokenIssues).toContain('APK must set android:allowBackup="false"');
  expect(brokenIssues).toContain(
    'Camera feature android.hardware.camera.any must set android:required="false"',
  );
  expect(brokenIssues).toContain(
    "TakosFirebaseMessagingService declaration is missing from MESSAGING_EVENT services",
  );
});

test("iOS app bundle inspector validates Info.plist, MinimumOSVersion, and opaque RGB icons", () => {
  expect(compareSemverMinimum("15.4", "15.4")).toBe(true);
  expect(compareSemverMinimum("16.0", "15.4")).toBe(true);
  expect(compareSemverMinimum("15.3", "15.4")).toBe(false);
  expect(compareSemverMinimum("15.4beta", "15.4")).toBe(false);
  expect(compareSemverMinimum("", "15.4")).toBe(false);

  expect(
    inspectIosInfoPlistObject(
      {
        CFBundleIdentifier: "jp.takos.mobile",
        CFBundleShortVersionString: "0.10.33",
        CFBundleExecutable: "takos-mobile",
        NSCameraUsageDescription: "Scan QR codes.",
        NSFaceIDUsageDescription: "Unlock session.",
        TakosApnsEnvironment: "development",
        MinimumOSVersion: "15.4",
        CFBundleURLTypes: [{ CFBundleURLSchemes: ["takos"] }],
      },
      {
        expectedBundleId: "jp.takos.mobile",
        expectedVersion: "0.10.33",
        expectedSchemes: ["takos"],
        expectedMinOs: "15.4",
        expectedApnsEnv: "development",
      },
    ),
  ).toEqual([]);

  const iconBytes = readFileSync(
    new URL("../src-tauri/icons/ios/AppIcon-512@2x.png", import.meta.url),
  );
  expect(inspectOpaqueRgbPng(iconBytes)).toBeNull();
});
