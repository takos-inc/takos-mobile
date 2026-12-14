import type { MobileProductAdapter } from "@takosjp/mobile-kit";

export const productAdapter: MobileProductAdapter = {
  product: "takos",
  appName: "Takos",
  hostNoun: "Takos host",
  hostCenterLabel: "Takosumi",
  hostCenterUrl: "https://app.takosumi.com/install",
  hostCenterProduct: "takos",
  hostCenterSource: {
    git: "https://github.com/takos-inc/takos.git",
    path: "deploy/takoform-edge-v1",
  },
  urlPlaceholder: "https://workspace.example.com",
  primaryActionLabel: "Connect to Takos",
  // WCAG AA normal-text-compliant Takos crimson (5.62:1 vs #ffffff, 5.27:1 vs #f7f8f4).
  accentColor: "#C62828",
  mobileScheme: "takos",
  // A link for another saved host shows it and waits for the user to switch;
  // it never changes the account in use by itself.
  confirmRouteAccountSwitch: true,
  oidcScopes: [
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
    "agents:execute",
    "memories:read",
    "memories:write",
  ],
};
