import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  buildMobilePreflightSourceRefStatus,
  extractPinnedMobileKitSourceRef,
  REQUIRED_MOBILE_KIT_PATHS,
} from "../scripts/check-mobile-preflight-source-ref.mjs";

const pinnedRef = "1".repeat(40);

test("mobile preflight source ref parser requires the immutable workflow default", () => {
  expect(
    extractPinnedMobileKitSourceRef(
      `MOBILE_KIT_SOURCE_REF: \${{ inputs.ref || '${pinnedRef}' }}`,
    ),
  ).toBe(pinnedRef);
  expect(
    extractPinnedMobileKitSourceRef("MOBILE_KIT_SOURCE_REF: main"),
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

test("CI and native preflight workflows pin and check out the same mobile-kit commit", () => {
  type WorkflowDoc = {
    env?: Record<string, string>;
    jobs?: Record<
      string,
      { steps?: Array<{ uses?: string; with?: Record<string, unknown> }> }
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

  const expectedKitRef = "5f178a47d0cf97c5e47f88fb2620dbc8b82e87f2";
  const expectedTakosRef = "d88bf3978b1ec883aa2f72c85cc3fc479a311266";
  const ci = readWorkflow("ci.yml");
  const mobileNative = readWorkflow("mobile-native-preflight.yml");
  const nativePreflight = readWorkflow("native-preflight.yml");

  expect(ci.doc.env?.MOBILE_KIT_SOURCE_REF).toBe(expectedKitRef);
  expect(
    extractPinnedMobileKitSourceRef(
      `MOBILE_KIT_SOURCE_REF: ${mobileNative.doc.env?.MOBILE_KIT_SOURCE_REF ?? ""}`,
    ),
  ).toBe(expectedKitRef);
  expect(nativePreflight.doc.env?.MOBILE_KIT_SOURCE_REF).toBe(expectedKitRef);
  expect(nativePreflight.doc.env?.TAKOS_SOURCE_REF).toBe(expectedTakosRef);

  const findCheckout = (doc: WorkflowDoc, jobId: string, repository: string) =>
    doc.jobs?.[jobId]?.steps?.find(
      (step) =>
        step.uses?.startsWith("actions/checkout@") &&
        step.with?.repository === repository,
    );

  expect(findCheckout(ci.doc, "quality", "tako0614/mobile-kit")?.with).toMatchObject({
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
});
