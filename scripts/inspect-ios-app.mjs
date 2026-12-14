#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appDir = fileURLToPath(new URL("../", import.meta.url));
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const HELP = `Inspect a built Takos iOS .app simulator bundle without signing or publishing.

Usage: bun scripts/inspect-ios-app.mjs --app <path-to-.app>
       [--expected-apns-env <development|production>]
`;

export function inspectOpaqueRgbPng(bytes) {
  if (
    bytes.length < 33 ||
    PNG_SIGNATURE.some((expected, index) => bytes[index] !== expected)
  ) {
    return "invalid PNG signature";
  }
  let offset = 8;
  let colorType;
  let sawIhdr = false;
  let sawIdat = false;
  let sawIend = false;
  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) return "truncated PNG chunk header";
    const length = bytes.readUInt32BE(offset);
    if (offset + 12 + length > bytes.length) {
      return "truncated PNG chunk payload";
    }
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    if (!sawIhdr) {
      if (type !== "IHDR" || length !== 13) return "invalid PNG IHDR chunk";
      sawIhdr = true;
      colorType = bytes[offset + 8 + 9];
      if (colorType !== 2) {
        return `expected opaque RGB colorType=2, found colorType=${colorType}`;
      }
    } else if (type === "tRNS") {
      return "PNG includes tRNS transparency chunk";
    } else if (type === "IDAT") {
      sawIdat = true;
    } else if (type === "IEND") {
      if (length !== 0) return "invalid PNG IEND chunk length";
      sawIend = true;
      offset += 12 + length;
      break;
    }
    offset += 12 + length;
  }
  if (!sawIhdr || !sawIdat || !sawIend) {
    return "incomplete PNG missing required IHDR/IDAT/IEND chunks";
  }
  return null;
}

export function compareSemverMinimum(actual, minimum) {
  const actualStr = String(actual).trim();
  const minimumStr = String(minimum).trim();
  if (!/^\d+(?:\.\d+)*$/u.test(actualStr) || !/^\d+(?:\.\d+)*$/u.test(minimumStr)) {
    return false;
  }
  const left = actualStr.split(".").map((part) => Number.parseInt(part, 10));
  const right = minimumStr.split(".").map((part) => Number.parseInt(part, 10));
  const maxLen = Math.max(left.length, right.length);
  for (let index = 0; index < maxLen; index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

export function inspectIosInfoPlistObject(
  plist,
  { expectedBundleId, expectedVersion, expectedSchemes, expectedMinOs, expectedApnsEnv },
) {
  const issues = [];
  if (plist.CFBundleIdentifier !== expectedBundleId) {
    issues.push(
      `CFBundleIdentifier (${plist.CFBundleIdentifier}) does not match ${expectedBundleId}`,
    );
  }
  if (plist.CFBundleShortVersionString !== expectedVersion) {
    issues.push(
      `CFBundleShortVersionString (${plist.CFBundleShortVersionString}) does not match ${expectedVersion}`,
    );
  }
  if (
    typeof plist.CFBundleExecutable !== "string" ||
    !plist.CFBundleExecutable.trim()
  ) {
    issues.push("CFBundleExecutable is missing");
  }
  if (
    typeof plist.NSCameraUsageDescription !== "string" ||
    !plist.NSCameraUsageDescription.trim()
  ) {
    issues.push("NSCameraUsageDescription is missing or empty");
  }
  if (
    typeof plist.NSFaceIDUsageDescription !== "string" ||
    !plist.NSFaceIDUsageDescription.trim()
  ) {
    issues.push("NSFaceIDUsageDescription is missing or empty");
  }
  if (plist.TakosApnsEnvironment !== expectedApnsEnv) {
    issues.push(
      `TakosApnsEnvironment (${plist.TakosApnsEnvironment ?? "missing"}) does not match ${expectedApnsEnv}`,
    );
  }
  if (expectedMinOs) {
    if (
      typeof plist.MinimumOSVersion !== "string" ||
      !compareSemverMinimum(plist.MinimumOSVersion, expectedMinOs)
    ) {
      issues.push(
        `MinimumOSVersion (${plist.MinimumOSVersion ?? "missing"}) is below ${expectedMinOs}`,
      );
    }
  }
  const urlSchemes = new Set(
    (Array.isArray(plist.CFBundleURLTypes) ? plist.CFBundleURLTypes : []).flatMap(
      (entry) =>
        Array.isArray(entry?.CFBundleURLSchemes) ? entry.CFBundleURLSchemes : [],
    ),
  );
  for (const scheme of expectedSchemes) {
    if (!urlSchemes.has(scheme)) {
      issues.push(`CFBundleURLTypes is missing required scheme: ${scheme}`);
    }
  }
  return issues;
}

function readPlistAsJson(plistPath) {
  const result = spawnSync("plutil", ["-convert", "json", "-o", "-", plistPath], {
    encoding: "utf8",
    timeout: 15_000,
  });
  if (result.error) {
    throw new Error(`plutil failed: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `plutil exited ${result.status}: ${(result.stderr ?? "").trim()}`,
    );
  }
  return JSON.parse(result.stdout);
}

function collectPngs(dir) {
  if (!existsSync(dir)) return [];
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectPngs(full));
    else if (entry.isFile() && entry.name.toLowerCase().endsWith(".png")) {
      files.push(full);
    }
  }
  return files;
}

export function inspectIosApp({
  appPath,
  expectedApnsEnv = "development",
  expectedArch,
  projectDir = appDir,
  readPlist = readPlistAsJson,
}) {
  const tauriConf = JSON.parse(
    readFileSync(path.join(projectDir, "src-tauri/tauri.conf.json"), "utf8"),
  );
  const expectedBundleId = tauriConf.identifier;
  const expectedVersion = tauriConf.version;
  const expectedMinOs = tauriConf.bundle?.iOS?.minimumSystemVersion ?? "15.4";
  const expectedSchemes = [
    ...new Set(
      (tauriConf.plugins?.["deep-link"]?.mobile ?? []).flatMap(
        (entry) => entry.scheme ?? [],
      ),
    ),
  ];

  const resolvedApp = path.resolve(appPath);
  if (!existsSync(resolvedApp) || !statSync(resolvedApp).isDirectory()) {
    throw new Error(`iOS .app bundle directory not found: ${resolvedApp}`);
  }
  const infoPlistPath = path.join(resolvedApp, "Info.plist");
  if (!existsSync(infoPlistPath)) {
    throw new Error(`iOS Info.plist missing inside bundle: ${infoPlistPath}`);
  }

  const plist = readPlist(infoPlistPath);
  const issues = inspectIosInfoPlistObject(plist, {
    expectedBundleId,
    expectedVersion,
    expectedSchemes,
    expectedMinOs,
    expectedApnsEnv,
  });

  let executableArchitectures;
  if (typeof plist.CFBundleExecutable === "string" && plist.CFBundleExecutable) {
    const execPath = path.join(resolvedApp, plist.CFBundleExecutable);
    if (!existsSync(execPath) || !statSync(execPath).isFile()) {
      issues.push(`App executable is missing inside bundle: ${execPath}`);
    } else if (process.platform === "darwin") {
      const lipo = spawnSync("lipo", ["-info", execPath], {
        encoding: "utf8",
        timeout: 15_000,
      });
      if (lipo.status !== 0) {
        issues.push(
          `App executable is not a valid Mach-O binary (${(lipo.stderr ?? "").trim()})`,
        );
      } else {
        executableArchitectures = (lipo.stdout ?? "").trim();
        if (
          expectedArch &&
          !new RegExp(`\\b${expectedArch.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\b`, "u").test(
            executableArchitectures,
          )
        ) {
          issues.push(
            `App executable architectures (${executableArchitectures}) do not include ${expectedArch}`,
          );
        }
      }
    }
  }

  // Verify compiled asset catalog or AppIcon PNGs exist inside .app.
  const assetsCarPath = path.join(resolvedApp, "Assets.car");
  const hasAssetsCar = existsSync(assetsCarPath);
  const bundledAppIcons = readdirSync(resolvedApp)
    .filter((name) => /^AppIcon.*\.png$/iu.test(name))
    .map((name) => path.join(resolvedApp, name));
  if (!hasAssetsCar && bundledAppIcons.length === 0) {
    issues.push("iOS .app bundle contains neither Assets.car nor AppIcon PNGs");
  }
  if (hasAssetsCar && process.platform === "darwin") {
    const assetutil = spawnSync(
      "xcrun",
      ["assetutil", "--info", assetsCarPath],
      {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        timeout: 30_000,
      },
    );
    if (assetutil.status !== 0) {
      issues.push(
        `xcrun assetutil failed inspecting Assets.car (${(assetutil.stderr ?? "").trim()})`,
      );
    } else {
      try {
        const entries = JSON.parse(assetutil.stdout ?? "[]");
        const hasCompiledAppIcon =
          Array.isArray(entries) &&
          entries.some(
            (entry) =>
              entry &&
              typeof entry === "object" &&
              (entry.Name === "AppIcon" ||
                (typeof entry.RenditionName === "string" &&
                  entry.RenditionName.startsWith("AppIcon"))),
          );
        if (!hasCompiledAppIcon) {
          issues.push("Compiled Assets.car does not contain AppIcon assets");
        }
      } catch {
        issues.push("xcrun assetutil returned unreadable JSON for Assets.car");
      }
    }
  }

  // Verify generated AppIcon.appiconset PNGs are opaque RGB (colorType=2, no tRNS).
  const iconsetDir = path.join(
    projectDir,
    "src-tauri/gen/apple/Assets.xcassets/AppIcon.appiconset",
  );
  const iconsetPngs = collectPngs(iconsetDir);
  if (iconsetPngs.length === 0) {
    issues.push(`No AppIcon PNGs found in ${iconsetDir}`);
  }
  for (const pngPath of iconsetPngs) {
    const pngIssue = inspectOpaqueRgbPng(readFileSync(pngPath));
    if (pngIssue) {
      issues.push(
        `Non-opaque iOS AppIcon ${path.relative(projectDir, pngPath)}: ${pngIssue}`,
      );
    }
  }
  for (const pngPath of bundledAppIcons) {
    const bytes = readFileSync(pngPath);
    // Xcode's actool/copypng can encode bundled iOS PNGs with Apple's CgBI
    // pre-IHDR chunk; verify via sips on macOS when CgBI is present.
    const isCgbi =
      bytes.length >= 16 && bytes.toString("ascii", 12, 16) === "CgBI";
    if (isCgbi) {
      const sips = spawnSync("sips", ["-g", "hasAlpha", pngPath], {
        encoding: "utf8",
        timeout: 15_000,
      });
      if (sips.status !== 0 || !/hasAlpha:\s*no\b/u.test(sips.stdout ?? "")) {
        issues.push(
          `Bundled iOS AppIcon ${path.basename(pngPath)} reports alpha channel`,
        );
      }
    } else {
      const pngIssue = inspectOpaqueRgbPng(bytes);
      if (pngIssue) {
        issues.push(
          `Non-opaque bundled iOS AppIcon ${path.basename(pngPath)}: ${pngIssue}`,
        );
      }
    }
  }

  return {
    kind: "takos.ios-app-inspection@v1",
    appPath: resolvedApp,
    expected: {
      bundleId: expectedBundleId,
      version: expectedVersion,
      schemes: expectedSchemes,
      minimumSystemVersion: expectedMinOs,
      apnsEnvironment: expectedApnsEnv,
    },
    actual: {
      bundleId: plist.CFBundleIdentifier,
      version: plist.CFBundleShortVersionString,
      minimumOsVersion: plist.MinimumOSVersion,
      apnsEnvironment: plist.TakosApnsEnvironment,
      ...(executableArchitectures ? { executableArchitectures } : {}),
      hasAssetsCar,
      iconsetPngCount: iconsetPngs.length,
      bundledAppIconCount: bundledAppIcons.length,
    },
    issues,
    ok: issues.length === 0,
  };
}

export function main(args = process.argv.slice(2)) {
  const argv = [...args];
  if (argv[0] === "--") argv.shift();
  if (argv.length === 1 && ["--help", "-h"].includes(argv[0])) {
    process.stdout.write(HELP);
    return 0;
  }
  const options = {};
  while (argv.length) {
    const flag = argv.shift();
    if (flag === "--app" && argv.length) {
      options.appPath = argv.shift();
    } else if (flag === "--expected-apns-env" && argv.length) {
      options.expectedApnsEnv = argv.shift();
    } else if (flag === "--expected-arch" && argv.length) {
      options.expectedArch = argv.shift();
    } else {
      throw new Error(`Unknown or incomplete argument: ${flag}`);
    }
  }
  if (!options.appPath) throw new Error(HELP);
  const report = inspectIosApp(options);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return report.ok ? 0 : 1;
}

if (import.meta.main) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
