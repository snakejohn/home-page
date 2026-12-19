/**
 * Run the workspace-pinned Wrangler CLI from the repository root.
 *
 * Loads optional credentials from `.dev.vars` (without overriding variables
 * already present in `process.env`) so both local development (`pnpm cf:dev`,
 * `pnpm cf:migrate:local`) and CI/Workers Builds work consistently without
 * downloading an unpinned Wrangler via `npx`.
 *
 * Usage: node scripts/cf-wrangler.mjs <wrangler-args...>
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { parseDevVars } from "./cf-run.mjs";

export const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

/**
 * Resolve the pinned workspace Wrangler binary so root scripts never pull an
 * arbitrary remote Wrangler version via `npx`.
 */
export function resolveWranglerCommand(
  repoRoot = REPO_ROOT,
  platform = process.platform,
) {
  const binName = platform === "win32" ? "wrangler.cmd" : "wrangler";
  const candidates = [
    path.join(repoRoot, "apps", "server", "node_modules", ".bin", binName),
    path.join(repoRoot, "node_modules", ".bin", binName),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return { cmd: candidate, prefixArgs: [] };
    }
  }
  return { cmd: platform === "win32" ? "npx.cmd" : "npx", prefixArgs: ["wrangler"] };
}

/**
 * Load `.dev.vars` if present; returns an empty map when missing.
 */
export function loadOptionalDevVars(repoRoot = REPO_ROOT) {
  const devVarsPath = path.join(repoRoot, ".dev.vars");
  if (!existsSync(devVarsPath)) return {};
  try {
    return parseDevVars(readFileSync(devVarsPath, "utf8"));
  } catch {
    return {};
  }
}

/**
 * Merge `.dev.vars` values as fallbacks under existing `process.env`.
 */
export function buildCloudflareEnv(
  baseEnv = process.env,
  devVars = loadOptionalDevVars(),
) {
  const merged = { ...baseEnv };
  for (const key of ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]) {
    if (!merged[key] && devVars[key]) {
      merged[key] = devVars[key];
    }
  }
  return merged;
}

const isMain = process.argv[1]
  ? path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  : false;

if (isMain) {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error("usage: node scripts/cf-wrangler.mjs <wrangler-args...>");
    process.exit(1);
  }
  const { cmd, prefixArgs } = resolveWranglerCommand(REPO_ROOT);
  const child = spawn(cmd, [...prefixArgs, ...args], {
    cwd: REPO_ROOT,
    stdio: "inherit",
    shell: process.platform === "win32",
    env: buildCloudflareEnv(),
  });
  child.on("exit", (code, signal) => {
    if (signal) {
      console.error(`[cf-wrangler] killed by ${signal}`);
      process.exit(1);
    }
    process.exit(code ?? 0);
  });
  child.on("error", (err) => {
    console.error(`[cf-wrangler] failed to start wrangler: ${err.message}`);
    process.exit(1);
  });
}
