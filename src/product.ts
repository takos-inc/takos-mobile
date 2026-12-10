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
  // Takos brand red, kept equal to the `theme-color` the Takos web app
  // declares in `takos/web/index.html`.
  accentColor: "#E53935",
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
