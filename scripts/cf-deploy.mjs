/**
 * Automated Cloudflare Workers + D1 deployment script for Beacon.
 *
 * Safety invariants:
 *   1. Dry-run by default: running without `--apply` only bundles the Worker and
 *      validates configuration locally — zero remote D1 or Worker mutations.
 *   2. Environment-paired target sets & pre-write mismatch guards:
 *      - `--target production` and `--target preview` select `{ Worker, D1 name,
 *        D1 UUID, custom domains, health URL }` as an isolated per-environment
 *        tuple (`CLOUDFLARE_*` vs `CLOUDFLARE_PREVIEW_*`), so preview/test runs
 *        never inherit production's `database_id`, custom domains, or health URL.
 *      - Any partial override or cross-environment collision (e.g. overriding
 *        D1 name while inheriting a fixed `database_id`, overriding Worker name
 *        while inheriting production routes/D1/health URL, or mismatched custom
 *        domain vs health URL host) aborts BEFORE any build or remote write.
 *      - On `--apply`, read-only `wrangler d1 list --json` verifies that any
 *        non-placeholder `database_id` actually belongs to `databaseName` on
 *        Cloudflare BEFORE `d1 create`, `d1 migrations apply`, or `deploy`.
 *   3. Fail-fast secret preflight: `AUTH_PEPPER` is validated BEFORE any remote
 *      write (`d1 create`, `d1 migrations apply`, or `wrangler deploy`).
 *   4. Atomic code + secret publish: when `--sync-secrets` is enabled, secrets
 *      are written to an ephemeral `0600` JSON file and uploaded TOGETHER with
 *      the Worker bundle via `wrangler deploy --secrets-file`.
 *   5. Mandatory post-deploy `/api/health` verification on every `--apply` run.
 *   6. Never dirties tracked `wrangler.jsonc` (writes temporary overrides to
 *      gitignored per-run `.wrangler/cf-deploy-<run>/deploy.json`).
 *
 * Usage:
 *   node scripts/cf-deploy.mjs [options]
 *
 * Options:
 *   --dry-run                Bundle Worker and validate config locally (default)
 *   --apply                  Execute remote D1 migrations, atomic Worker+secret deploy, and /api/health check
 *   --target <env>           Target environment set: "production" (default) or "preview" (env: CLOUDFLARE_TARGET_ENV)
 *   --skip-build             Skip `pnpm build`
 *   --skip-build-if-present  Skip `pnpm build` when apps/web/dist/index.html already exists
 *   --skip-migrations        Skip `wrangler d1 migrations apply DB --remote`
 *   --create-db              Auto-create the D1 database if no real database_id is found
 *   --sync-secrets           Bundle AUTH_PEPPER (and optional weather/origin vars) via --secrets-file
 *   --worker-name <name>     Override Worker name (must pair coherently with D1/domain/health flags)
 *   --database-name <name>   Override D1 database name (must pair coherently with --database-id)
 *   --database-id <uuid>     Override D1 database ID
 *   --custom-domain <hosts>  Comma-separated custom domain(s)
 *   --health-url <url>       Explicit Worker URL or /api/health URL
 *   --env <name>             Wrangler environment name
 *   --help                   Show this message
 */

import { spawn } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import {
  REPO_ROOT,
  buildCloudflareEnv,
  loadOptionalDevVars,
  resolveWranglerCommand,
} from "./cf-wrangler.mjs";

export const PLACEHOLDER_D1_ID = "00000000-0000-0000-0000-000000000000";
export const UUID_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const STRICT_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const DEPLOY_TARGETS = ["production", "preview"];

const MIN_AUTH_PEPPER_LENGTH = 16;

const PLACEHOLDER_PEPPER_VALUES = new Set([
  "change-me",
  "change-me-to-a-long-random-secret",
  "your-long-random-secret",
  "replace-with-a-long-random-secret",
]);

const SECRET_KEYS = [
  "AUTH_PEPPER",
  "CAIYUN_WEATHER_TOKEN",
  "OPENWEATHER_API_KEY",
  "ALLOWED_ORIGINS",
  "COOKIE_SECURE",
];

// Matches ANSI CSI escape sequences emitted by Wrangler CLI output.
const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;

/** Remove ANSI color/control codes from CLI output before parsing URLs. */
export function stripAnsi(raw) {
  if (typeof raw !== "string") return "";
  return raw.replace(ANSI_ESCAPE_RE, "");
}

function cleanStr(raw) {
  return typeof raw === "string" ? raw.trim() : "";
}

/**
 * Strip `//` and `/* ... *\/` comments and trailing commas from JSONC text
 * while keeping string literals intact.
 */
export function stripJsoncComments(raw) {
  let out = "";
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += ch;
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    out += ch;
  }

  // Remove trailing commas before closing `}` or `]`.
  return out.replace(/,(\s*[}\]])/g, "$1");
}

/** Parse a Wrangler `.jsonc` file into a plain JS object. */
export function parseWranglerJsonc(raw) {
  return JSON.parse(stripJsoncComments(raw));
}

/** True when a D1 database_id is empty or the repo's all-zero placeholder. */
export function isPlaceholderDatabaseId(id) {
  if (typeof id !== "string") return true;
  const trimmed = id.trim();
  return trimmed === "" || trimmed === PLACEHOLDER_D1_ID;
}

/** True when AUTH_PEPPER is an example placeholder from docs / .dev.vars.example. */
export function isPlaceholderAuthPepper(value) {
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return (
    PLACEHOLDER_PEPPER_VALUES.has(normalized) ||
    normalized.startsWith("change-me")
  );
}

/**
 * Validate AUTH_PEPPER without ever embedding its value in error messages.
 * Returns the trimmed pepper string when present and valid, or `null` when
 * omitted and `required` is false.
 */
export function validateAuthPepper(raw, { required = false } = {}) {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (value === "") {
    if (required) {
      throw new Error(
        `Missing required AUTH_PEPPER (require ${MIN_AUTH_PEPPER_LENGTH}+ characters). ` +
          `Set AUTH_PEPPER in environment or .dev.vars before syncing secrets.`,
      );
    }
    return null;
  }
  if (value.length < MIN_AUTH_PEPPER_LENGTH) {
    throw new Error(
      `AUTH_PEPPER is too short (${value.length} chars; require ${MIN_AUTH_PEPPER_LENGTH}+ characters).`,
    );
  }
  if (isPlaceholderAuthPepper(value)) {
    throw new Error(
      "AUTH_PEPPER is still set to an example placeholder; replace it with a real random secret (e.g. `openssl rand -hex 32`).",
    );
  }
  return value;
}

/**
 * Parse all valid `{ uuid, name }` entries from `wrangler d1 list --json`.
 */
export function parseD1DatabaseEntries(stdout) {
  if (typeof stdout !== "string") return [];
  const start = stdout.indexOf("[");
  const end = stdout.lastIndexOf("]");
  if (start === -1 || end === -1 || end < start) return [];
  const list = JSON.parse(stdout.slice(start, end + 1));
  if (!Array.isArray(list)) return [];
  return list
    .filter(
      (entry) =>
        entry &&
        typeof entry === "object" &&
        typeof entry.name === "string" &&
        typeof entry.uuid === "string" &&
        !isPlaceholderDatabaseId(entry.uuid),
    )
    .map((entry) => ({ uuid: entry.uuid, name: entry.name }));
}

/**
 * Find an existing D1 database UUID by exact name from `wrangler d1 list --json`.
 */
export function parseD1ListJson(stdout, targetName) {
  const match = parseD1DatabaseEntries(stdout).find(
    (entry) => entry.name === targetName,
  );
  return match ? match.uuid : null;
}

/**
 * Cross-check or resolve D1 `databaseId` <-> `databaseName` against read-only
 * `wrangler d1 list --json` output BEFORE any remote D1 migration or creation.
 */
export function verifyOrResolveD1Target({
  databaseName,
  databaseId,
  d1ListStdout,
}) {
  const entries = parseD1DatabaseEntries(d1ListStdout);

  if (!isPlaceholderDatabaseId(databaseId)) {
    const byId = entries.find(
      (entry) => entry.uuid.toLowerCase() === databaseId.trim().toLowerCase(),
    );
    if (!byId) {
      throw new Error(
        `D1 target mismatch: configured database_id "${databaseId}" was not found in this Cloudflare account ` +
          `(expected D1 database "${databaseName}"). Aborting before any remote writes.`,
      );
    }
    if (byId.name !== databaseName) {
      throw new Error(
        `D1 target mismatch: database_id "${databaseId}" belongs to remote D1 database "${byId.name}", ` +
          `not configured database_name "${databaseName}". Aborting before any remote writes.`,
      );
    }
    return {
      resolvedDatabaseId: byId.uuid,
      needsCreate: false,
    };
  }

  const byName = entries.find((entry) => entry.name === databaseName);
  if (byName) {
    return {
      resolvedDatabaseId: byName.uuid,
      needsCreate: false,
    };
  }

  return {
    resolvedDatabaseId: null,
    needsCreate: true,
  };
}

/**
 * Parse secret names returned by `wrangler secret list --format json`.
 */
export function parseSecretListJson(stdout) {
  if (typeof stdout !== "string") return [];
  const start = stdout.indexOf("[");
  const end = stdout.lastIndexOf("]");
  if (start === -1 || end === -1 || end < start) return [];
  const list = JSON.parse(stdout.slice(start, end + 1));
  if (!Array.isArray(list)) return [];
  return list
    .filter((entry) => entry && typeof entry === "object" && typeof entry.name === "string")
    .map((entry) => entry.name);
}

/** True when `wrangler secret list --format json` output contains `secretName`. */
export function hasRemoteSecret(stdout, secretName = "AUTH_PEPPER") {
  return parseSecretListJson(stdout).includes(secretName);
}

/**
 * Extract the created D1 UUID from `wrangler d1 create <name>` stdout.
 */
export function parseCreatedD1Id(stdout) {
  const explicit = stdout.match(
    /database_id["'\s:=]+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i,
  );
  if (explicit?.[1]) return explicit[1];
  const fallback = stdout.match(UUID_RE);
  return fallback?.[0] ?? null;
}

/**
 * Parse comma-separated custom domain hostnames, stripping any leading scheme
 * or bare trailing slash. Rejects wildcards (`*`) and non-root path prefixes
 * (`/...`), which are normal Wrangler routes rather than Custom Domains.
 */
export function parseCustomDomains(raw) {
  if (!raw || typeof raw !== "string") return [];
  const seen = new Set();
  const out = [];
  for (const entry of raw.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const withoutScheme = trimmed.replace(/^https?:\/\//i, "");
    const cleaned = withoutScheme.replace(/\/+$/, "");
    if (!cleaned || /[*/\s]/.test(cleaned)) {
      throw new Error(
        `Invalid custom domain "${trimmed}": custom domains must be exact hostnames without wildcards (*) or path prefixes (/...). ` +
          `Configure path or wildcard routes via route/routes in wrangler.jsonc instead.`,
      );
    }
    const lower = cleaned.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      out.push(cleaned);
    }
  }
  return out;
}

/**
 * Parse a normal (non-`custom_domain`) Wrangler route pattern such as
 * `"example.com/*"`, `"*.example.com/*"`, or `"https://example.com/app/*"`.
 */
export function parseNormalRoutePattern(rawPattern) {
  const pattern = cleanStr(rawPattern);
  if (!pattern) return null;
  const withoutScheme = pattern.replace(/^https?:\/\//i, "");
  const slashIdx = withoutScheme.indexOf("/");
  const rawHost =
    slashIdx === -1 ? withoutScheme : withoutScheme.slice(0, slashIdx);
  const pathPart = slashIdx === -1 ? "" : withoutScheme.slice(slashIdx);
  const hostPattern = rawHost.trim().toLowerCase().replace(/:\d+$/, "");
  if (!hostPattern) return null;
  return {
    pattern,
    hostPattern,
    pathPart,
    hasWildcardHost: hostPattern.includes("*"),
  };
}

/**
 * Test whether a lowercase hostname matches a normal Wrangler route's host pattern.
 */
export function hostMatchesNormalRoute(hostname, routeInfo) {
  const cleanHost = cleanStr(hostname).toLowerCase();
  const hostPattern = routeInfo?.hostPattern;
  if (!cleanHost || !hostPattern) return false;
  if (!hostPattern.includes("*")) {
    return cleanHost === hostPattern;
  }
  const escaped = hostPattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  const regexBody = escaped.startsWith("*\\.")
    ? `[^*]+\\.${escaped.slice(3).replace(/\*/g, ".*")}`
    : escaped.replace(/\*/g, ".*");
  return new RegExp(`^${regexBody}$`, "i").test(cleanHost);
}

function parseRawWranglerRouteEntries(rawEntries) {
  const customDomains = [];
  const customDomainSeen = new Set();
  const normalRoutes = [];
  const normalRouteSeen = new Set();

  for (const entry of rawEntries) {
    if (typeof entry === "string") {
      const parsed = parseNormalRoutePattern(entry);
      if (parsed && !normalRouteSeen.has(parsed.pattern)) {
        normalRouteSeen.add(parsed.pattern);
        normalRoutes.push(parsed);
      }
    } else if (
      entry &&
      typeof entry === "object" &&
      typeof entry.pattern === "string"
    ) {
      if (entry.custom_domain === true) {
        for (const domain of parseCustomDomains(entry.pattern)) {
          const lower = domain.toLowerCase();
          if (!customDomainSeen.has(lower)) {
            customDomainSeen.add(lower);
            customDomains.push(domain);
          }
        }
      } else {
        const parsed = parseNormalRoutePattern(entry.pattern);
        if (parsed && !normalRouteSeen.has(parsed.pattern)) {
          normalRouteSeen.add(parsed.pattern);
          normalRoutes.push(parsed);
        }
      }
    }
  }

  return {
    customDomains,
    normalRoutes,
  };
}

function collectSectionRouteEntries(section) {
  const rawEntries = [];
  if (!section || typeof section !== "object") return rawEntries;
  if (section.route !== undefined && section.route !== null) {
    rawEntries.push(section.route);
  }
  if (Array.isArray(section.routes)) {
    rawEntries.push(...section.routes);
  }
  return rawEntries;
}

/**
 * Inspect BOTH singular `route` and plural `routes` effective for a Wrangler
 * config (optionally targeting `env.<envName>`), strictly separating Custom
 * Domains (`{ pattern, custom_domain: true }`) from normal zone/wildcard routes.
 *
 * Matches Wrangler v4 inheritance: a named `env.<envName>` overrides top-level
 * routing when it defines `route` or `routes`, and inherits top-level routing
 * when both `route` and `routes` are omitted in `env.<envName>`.
 */
export function inspectWranglerRoutes(baseConfig, envName) {
  const normalizedEnv = cleanStr(envName) || undefined;
  if (
    normalizedEnv &&
    baseConfig?.env &&
    typeof baseConfig.env === "object" &&
    baseConfig.env[normalizedEnv] &&
    typeof baseConfig.env[normalizedEnv] === "object"
  ) {
    const envSection = baseConfig.env[normalizedEnv];
    const hasOwnRoutes =
      envSection.route !== undefined || envSection.routes !== undefined;
    return parseRawWranglerRouteEntries(
      collectSectionRouteEntries(hasOwnRoutes ? envSection : baseConfig),
    );
  }

  return parseRawWranglerRouteEntries(collectSectionRouteEntries(baseConfig));
}

function collectProductionWranglerRoutes(baseConfig) {
  const rawEntries = [...collectSectionRouteEntries(baseConfig)];
  if (
    baseConfig?.env &&
    typeof baseConfig.env === "object" &&
    baseConfig.env.production &&
    typeof baseConfig.env.production === "object"
  ) {
    rawEntries.push(...collectSectionRouteEntries(baseConfig.env.production));
  }
  return parseRawWranglerRouteEntries(rawEntries);
}

/**
 * Select the effective Wrangler environment section (top-level vs `env.<envName>`)
 * using Wrangler v4 rules:
 *   - `d1_databases` and `vars` are non-inheritable (`env.<envName>` must define
 *     its own `DB` binding when `--env` / `CLOUDFLARE_ENV` is active).
 *   - `name` defaults to `<topLevel.name>-<envName>` unless `env.<envName>.name`
 *     is explicitly set.
 *   - `route` / `routes` inherit from top-level only when omitted in `env.<envName>`.
 */
export function selectWranglerEnvironment(baseConfig = {}, envName) {
  const normalizedEnv = cleanStr(envName) || undefined;
  const topWorkerName = cleanStr(baseConfig?.name) || "beacon";

  if (!normalizedEnv) {
    const topDbBinding = Array.isArray(baseConfig?.d1_databases)
      ? baseConfig.d1_databases.find((db) => db.binding === "DB")
      : undefined;
    if (!topDbBinding) {
      throw new Error("wrangler.jsonc is missing a D1 binding named DB.");
    }
    return {
      envName: undefined,
      isNamedEnv: false,
      configWorkerName: topWorkerName,
      configDatabaseName: cleanStr(topDbBinding.database_name) || "beacon",
      configDatabaseId:
        cleanStr(topDbBinding.database_id) || PLACEHOLDER_D1_ID,
      configVars:
        baseConfig?.vars && typeof baseConfig.vars === "object"
          ? baseConfig.vars
          : {},
      configRouting: inspectWranglerRoutes(baseConfig),
    };
  }

  const envMap =
    baseConfig?.env && typeof baseConfig.env === "object"
      ? baseConfig.env
      : undefined;
  const envSection = envMap ? envMap[normalizedEnv] : undefined;
  if (!envSection || typeof envSection !== "object") {
    throw new Error(
      `Wrangler environment "${normalizedEnv}" is not defined in wrangler.jsonc (missing env.${normalizedEnv}).`,
    );
  }

  const envDbBinding = Array.isArray(envSection.d1_databases)
    ? envSection.d1_databases.find((db) => db.binding === "DB")
    : undefined;
  if (!envDbBinding) {
    throw new Error(
      `wrangler.jsonc environment "env.${normalizedEnv}" is missing a D1 binding named DB ` +
        `(Wrangler does not inherit top-level d1_databases into named environments).`,
    );
  }

  const defaultNamedWorker = `${topWorkerName}-${normalizedEnv}`;
  return {
    envName: normalizedEnv,
    isNamedEnv: true,
    configWorkerName: cleanStr(envSection.name) || defaultNamedWorker,
    configDatabaseName:
      cleanStr(envDbBinding.database_name) || defaultNamedWorker,
    configDatabaseId: cleanStr(envDbBinding.database_id) || PLACEHOLDER_D1_ID,
    configVars:
      envSection.vars && typeof envSection.vars === "object"
        ? envSection.vars
        : {},
    configRouting: inspectWranglerRoutes(baseConfig, normalizedEnv),
  };
}

/** Normalize a base Worker URL or `/api/health` endpoint into a full `/api/health` URL. */
export function toHealthEndpointUrl(rawUrl) {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) return null;
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const parsed = new URL(withScheme);
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = cleanPath.endsWith("/api/health")
    ? cleanPath
    : `${cleanPath}/api/health`;
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

function extractHostname(rawUrl) {
  const normalized = toHealthEndpointUrl(rawUrl);
  if (!normalized) return null;
  return new URL(normalized).hostname.toLowerCase();
}

/**
 * Resolve `{ target, envName, workerName, databaseName, databaseId,
 * customDomains, inheritedRoutes, replaceRoutes, explicitHealthUrl }` as a
 * coherent per-environment set (honoring Wrangler `--env` / `CLOUDFLARE_ENV`)
 * and fail fast BEFORE any build or remote write when partial overrides or
 * cross-environment collisions could hit the wrong D1 database, route, custom
 * domain, or health URL.
 */
export function resolveDeployTarget(opts, vars = {}, baseConfig = {}) {
  const rawTarget = cleanStr(
    opts?.target || vars?.CLOUDFLARE_TARGET_ENV || "production",
  ).toLowerCase();
  if (!DEPLOY_TARGETS.includes(rawTarget)) {
    throw new Error(
      `Invalid deploy target "${rawTarget}"; expected one of: ${DEPLOY_TARGETS.join(", ")}.`,
    );
  }
  const target = rawTarget;

  const effectiveEnvName =
    cleanStr(opts?.envName || vars?.CLOUDFLARE_ENV) || undefined;
  const selectedEnv = selectWranglerEnvironment(baseConfig, effectiveEnvName);
  const {
    configWorkerName,
    configDatabaseName,
    configDatabaseId,
    configRouting,
  } = selectedEnv;

  const topWorkerName = cleanStr(baseConfig?.name) || "beacon";
  const topDbBinding = Array.isArray(baseConfig?.d1_databases)
    ? baseConfig.d1_databases.find((db) => db.binding === "DB")
    : undefined;
  const topDatabaseName = cleanStr(topDbBinding?.database_name) || "beacon";
  const topDatabaseId =
    cleanStr(topDbBinding?.database_id) || PLACEHOLDER_D1_ID;
  const prodConfigRouting = collectProductionWranglerRoutes(baseConfig);

  // Baseline production target tuple (used directly in top-level / `env.production`,
  // and used as an isolation fence in preview and non-production named envs).
  const prodBaseWorkerName =
    cleanStr(vars.CLOUDFLARE_WORKER_NAME) ||
    (effectiveEnvName === "production" ? configWorkerName : topWorkerName);
  const prodBaseDatabaseName =
    cleanStr(vars.CLOUDFLARE_D1_NAME) ||
    (effectiveEnvName === "production" ? configDatabaseName : topDatabaseName);
  const prodBaseDatabaseId =
    cleanStr(vars.CLOUDFLARE_D1_DATABASE_ID) ||
    (effectiveEnvName === "production" ? configDatabaseId : topDatabaseId);
  const hasProdEnvCustomDomain = cleanStr(vars.CLOUDFLARE_CUSTOM_DOMAIN) !== "";
  const prodBaseCustomDomains = hasProdEnvCustomDomain
    ? parseCustomDomains(vars.CLOUDFLARE_CUSTOM_DOMAIN)
    : prodConfigRouting.customDomains;
  const prodBaseNormalRoutes = hasProdEnvCustomDomain
    ? []
    : prodConfigRouting.normalRoutes;
  const prodBaseHealthUrl = cleanStr(vars.CLOUDFLARE_DEPLOY_URL);

  const isNonProdNamedEnv =
    selectedEnv.isNamedEnv && effectiveEnvName !== "production";
  const configSourceLabel = selectedEnv.isNamedEnv
    ? `wrangler.jsonc (env.${effectiveEnvName})`
    : "wrangler.jsonc";

  let workerName;
  let baseWorkerName;
  let databaseName;
  let baseDatabaseName;
  let databaseId;
  let databaseIdSource;
  let customDomains;
  let inheritedRoutes;
  let replaceRoutes;
  let routingSource;
  let explicitHealthUrl;
  let healthUrlSource;

  if (target === "preview") {
    const defaultPreviewWorker =
      selectedEnv.isNamedEnv &&
      configWorkerName.toLowerCase() !== prodBaseWorkerName.toLowerCase()
        ? configWorkerName
        : `${configWorkerName}-preview`;
    const defaultPreviewDbName =
      selectedEnv.isNamedEnv &&
      configDatabaseName.toLowerCase() !== prodBaseDatabaseName.toLowerCase()
        ? configDatabaseName
        : `${configDatabaseName}-preview`;

    baseWorkerName =
      cleanStr(vars.CLOUDFLARE_PREVIEW_WORKER_NAME) || defaultPreviewWorker;
    baseDatabaseName =
      cleanStr(vars.CLOUDFLARE_PREVIEW_D1_NAME) || defaultPreviewDbName;

    workerName = cleanStr(opts?.workerName) || baseWorkerName;
    databaseName = cleanStr(opts?.databaseName) || baseDatabaseName;

    if (cleanStr(opts?.databaseId)) {
      databaseId = cleanStr(opts.databaseId);
      databaseIdSource = "--database-id";
    } else if (cleanStr(vars.CLOUDFLARE_PREVIEW_D1_DATABASE_ID)) {
      databaseId = cleanStr(vars.CLOUDFLARE_PREVIEW_D1_DATABASE_ID);
      databaseIdSource = "CLOUDFLARE_PREVIEW_D1_DATABASE_ID";
    } else if (
      selectedEnv.isNamedEnv &&
      !cleanStr(vars.CLOUDFLARE_PREVIEW_D1_NAME) &&
      databaseName === configDatabaseName &&
      !isPlaceholderDatabaseId(configDatabaseId)
    ) {
      databaseId = configDatabaseId;
      databaseIdSource = configSourceLabel;
    } else {
      databaseId = PLACEHOLDER_D1_ID;
      databaseIdSource = "preview-default";
    }

    // Preview NEVER inherits production `route`, `routes`, or `CLOUDFLARE_CUSTOM_DOMAIN`.
    inheritedRoutes = [];
    replaceRoutes = true;
    if (opts?.customDomain !== undefined) {
      customDomains = parseCustomDomains(opts.customDomain);
      routingSource = "--custom-domain";
    } else if (cleanStr(vars.CLOUDFLARE_PREVIEW_CUSTOM_DOMAIN)) {
      customDomains = parseCustomDomains(vars.CLOUDFLARE_PREVIEW_CUSTOM_DOMAIN);
      routingSource = "CLOUDFLARE_PREVIEW_CUSTOM_DOMAIN";
    } else {
      customDomains = [];
      routingSource = "preview-default";
    }

    if (opts?.healthUrl !== undefined) {
      explicitHealthUrl = cleanStr(opts.healthUrl);
      healthUrlSource = "--health-url";
    } else if (cleanStr(vars.CLOUDFLARE_PREVIEW_DEPLOY_URL)) {
      explicitHealthUrl = cleanStr(vars.CLOUDFLARE_PREVIEW_DEPLOY_URL);
      healthUrlSource = "CLOUDFLARE_PREVIEW_DEPLOY_URL";
    } else {
      explicitHealthUrl = "";
      healthUrlSource = "preview-default";
    }
  } else if (isNonProdNamedEnv) {
    // Non-production Wrangler named environments (`--env staging`, etc.) use
    // `env.<name>` from `wrangler.jsonc` and MUST NOT silently inherit top-level
    // production `CLOUDFLARE_D1_DATABASE_ID`, `CLOUDFLARE_CUSTOM_DOMAIN`, etc.
    baseWorkerName = configWorkerName;
    baseDatabaseName = configDatabaseName;

    workerName = cleanStr(opts?.workerName) || baseWorkerName;
    databaseName = cleanStr(opts?.databaseName) || baseDatabaseName;

    if (cleanStr(opts?.databaseId)) {
      databaseId = cleanStr(opts.databaseId);
      databaseIdSource = "--database-id";
    } else {
      databaseId = configDatabaseId;
      databaseIdSource = configSourceLabel;
    }

    if (opts?.customDomain !== undefined) {
      customDomains = parseCustomDomains(opts.customDomain);
      inheritedRoutes = [];
      replaceRoutes = true;
      routingSource = "--custom-domain";
    } else {
      customDomains = configRouting.customDomains;
      inheritedRoutes = configRouting.normalRoutes;
      replaceRoutes = false;
      routingSource =
        customDomains.length > 0 || inheritedRoutes.length > 0
          ? configSourceLabel
          : "default";
    }

    if (opts?.healthUrl !== undefined) {
      explicitHealthUrl = cleanStr(opts.healthUrl);
      healthUrlSource = "--health-url";
    } else {
      explicitHealthUrl = "";
      healthUrlSource = "default";
    }
  } else {
    baseWorkerName = prodBaseWorkerName;
    baseDatabaseName = prodBaseDatabaseName;

    workerName = cleanStr(opts?.workerName) || baseWorkerName;
    databaseName = cleanStr(opts?.databaseName) || baseDatabaseName;

    if (cleanStr(opts?.databaseId)) {
      databaseId = cleanStr(opts.databaseId);
      databaseIdSource = "--database-id";
    } else if (cleanStr(vars.CLOUDFLARE_D1_DATABASE_ID)) {
      databaseId = cleanStr(vars.CLOUDFLARE_D1_DATABASE_ID);
      databaseIdSource = "CLOUDFLARE_D1_DATABASE_ID";
    } else {
      databaseId = configDatabaseId;
      databaseIdSource = configSourceLabel;
    }

    if (opts?.customDomain !== undefined) {
      customDomains = parseCustomDomains(opts.customDomain);
      inheritedRoutes = [];
      replaceRoutes = true;
      routingSource = "--custom-domain";
    } else if (cleanStr(vars.CLOUDFLARE_CUSTOM_DOMAIN)) {
      customDomains = parseCustomDomains(vars.CLOUDFLARE_CUSTOM_DOMAIN);
      inheritedRoutes = [];
      replaceRoutes = true;
      routingSource = "CLOUDFLARE_CUSTOM_DOMAIN";
    } else {
      customDomains = configRouting.customDomains;
      inheritedRoutes = configRouting.normalRoutes;
      replaceRoutes = false;
      routingSource =
        customDomains.length > 0 || inheritedRoutes.length > 0
          ? configSourceLabel
          : "default";
    }

    if (opts?.healthUrl !== undefined) {
      explicitHealthUrl = cleanStr(opts.healthUrl);
      healthUrlSource = "--health-url";
    } else if (cleanStr(vars.CLOUDFLARE_DEPLOY_URL)) {
      explicitHealthUrl = cleanStr(vars.CLOUDFLARE_DEPLOY_URL);
      healthUrlSource = "CLOUDFLARE_DEPLOY_URL";
    } else {
      explicitHealthUrl = "";
      healthUrlSource = "default";
    }
  }

  // 1) Validate UUID format when databaseId is non-placeholder.
  if (!isPlaceholderDatabaseId(databaseId) && !STRICT_UUID_RE.test(databaseId)) {
    throw new Error(
      `Invalid D1 database_id "${databaseId}" (from ${databaseIdSource}): expected a 36-char UUID.`,
    );
  }

  // 2) Guard against overriding D1 name while silently inheriting a pinned D1 UUID!
  const cliOverrodeDbName =
    cleanStr(opts?.databaseName) !== "" && databaseName !== baseDatabaseName;
  if (
    cliOverrodeDbName &&
    !cleanStr(opts?.databaseId) &&
    !isPlaceholderDatabaseId(databaseId)
  ) {
    throw new Error(
      `Target mismatch: --database-name "${databaseName}" overrides "${baseDatabaseName}", ` +
        `but D1 database_id "${databaseId}" is still inherited from ${databaseIdSource}. ` +
        `Pass a matching --database-id (or use --target preview) so migrations never write to the wrong D1 database.`,
    );
  }

  if (
    target === "production" &&
    !isNonProdNamedEnv &&
    !cleanStr(opts?.databaseName) &&
    cleanStr(vars.CLOUDFLARE_D1_NAME) !== "" &&
    cleanStr(vars.CLOUDFLARE_D1_NAME) !== configDatabaseName &&
    !cleanStr(opts?.databaseId) &&
    !cleanStr(vars.CLOUDFLARE_D1_DATABASE_ID) &&
    !isPlaceholderDatabaseId(configDatabaseId)
  ) {
    throw new Error(
      `Target mismatch: CLOUDFLARE_D1_NAME="${databaseName}" differs from ${configSourceLabel} database_name "${configDatabaseName}", ` +
        `while ${configSourceLabel} still pins database_id "${configDatabaseId}". Set matching CLOUDFLARE_D1_DATABASE_ID or use --target preview.`,
    );
  }

  if (
    isNonProdNamedEnv &&
    !isPlaceholderDatabaseId(databaseId) &&
    !isPlaceholderDatabaseId(prodBaseDatabaseId) &&
    databaseId.toLowerCase() === prodBaseDatabaseId.toLowerCase() &&
    databaseName.toLowerCase() !== prodBaseDatabaseName.toLowerCase()
  ) {
    throw new Error(
      `Target mismatch: Wrangler environment "env.${effectiveEnvName}" configures database_name "${databaseName}", ` +
        `but its database_id "${databaseId}" matches production D1 "${prodBaseDatabaseName}"!`,
    );
  }

  // 3) Guard against overriding --worker-name while inheriting production D1, custom domains, routes, or health URL!
  const cliOverrodeWorkerName =
    cleanStr(opts?.workerName) !== "" && workerName !== baseWorkerName;
  if (cliOverrodeWorkerName) {
    if (!cleanStr(opts?.databaseName) && !cleanStr(opts?.databaseId)) {
      throw new Error(
        `Target mismatch: --worker-name "${workerName}" overrides Worker "${baseWorkerName}" ` +
          `without specifying a dedicated D1 database (--database-name / --database-id) or --target preview.`,
      );
    }
    if (customDomains.length > 0 && routingSource !== "--custom-domain") {
      throw new Error(
        `Target mismatch: --worker-name "${workerName}" overrides Worker "${baseWorkerName}" ` +
          `while still inheriting custom domain(s) [${customDomains.join(", ")}] from ${routingSource}. ` +
          `Pass --custom-domain "" or use --target preview to avoid hijacking production routes.`,
      );
    }
    if (inheritedRoutes.length > 0 && routingSource !== "--custom-domain") {
      throw new Error(
        `Target mismatch: --worker-name "${workerName}" overrides Worker "${baseWorkerName}" ` +
          `while still inheriting route(s) [${inheritedRoutes.map((r) => r.pattern).join(", ")}] from ${routingSource}. ` +
          `Pass --custom-domain "" or use --target preview to avoid hijacking production routes.`,
      );
    }
    if (explicitHealthUrl !== "" && healthUrlSource !== "--health-url") {
      throw new Error(
        `Target mismatch: --worker-name "${workerName}" overrides Worker "${baseWorkerName}" ` +
          `while still inheriting health URL "${explicitHealthUrl}" from ${healthUrlSource}. ` +
          `Pass --health-url or use --target preview.`,
      );
    }
  }

  // 4) Validate customDomains / inheritedRoutes <-> explicitHealthUrl <-> workerName host coherence.
  if (explicitHealthUrl !== "") {
    const healthHost = extractHostname(explicitHealthUrl);
    const domainSet = new Set(customDomains.map((d) => d.toLowerCase()));
    const workerPrefix = `${workerName.toLowerCase()}.`;
    const hasConfiguredRouting =
      customDomains.length > 0 || inheritedRoutes.length > 0;

    if (hasConfiguredRouting) {
      const matchesCustomDomain = Boolean(healthHost && domainSet.has(healthHost));
      const matchesInheritedRoute = Boolean(
        healthHost &&
          inheritedRoutes.some((route) => hostMatchesNormalRoute(healthHost, route)),
      );
      const matchesWorkersDev = Boolean(
        healthHost &&
          healthHost.endsWith(".workers.dev") &&
          healthHost.startsWith(workerPrefix),
      );
      if (!matchesCustomDomain && !matchesInheritedRoute && !matchesWorkersDev) {
        const expectedTargets = [
          ...customDomains,
          ...inheritedRoutes.map((r) => r.pattern),
        ];
        throw new Error(
          `Target mismatch: health URL "${explicitHealthUrl}" (host "${healthHost}") does not match ` +
            `configured custom domain(s)/route(s) [${expectedTargets.join(", ")}] or Worker "${workerName}".`,
        );
      }
    } else if (healthHost && healthHost.endsWith(".workers.dev")) {
      const firstLabel = healthHost.split(".")[0];
      if (firstLabel !== workerName.toLowerCase()) {
        throw new Error(
          `Target mismatch: health URL "${explicitHealthUrl}" points to Worker "${firstLabel}", ` +
            `not target Worker "${workerName}".`,
        );
      }
    }
  }

  // 5) Enforce strict isolation between preview and production target sets!
  if (target === "preview") {
    if (workerName.toLowerCase() === prodBaseWorkerName.toLowerCase()) {
      throw new Error(
        `Preview target collision: preview Worker name "${workerName}" must differ from production Worker "${prodBaseWorkerName}".`,
      );
    }
    if (databaseName.toLowerCase() === prodBaseDatabaseName.toLowerCase()) {
      throw new Error(
        `Preview target collision: preview D1 database name "${databaseName}" must differ from production D1 "${prodBaseDatabaseName}".`,
      );
    }
    if (
      !isPlaceholderDatabaseId(databaseId) &&
      !isPlaceholderDatabaseId(prodBaseDatabaseId) &&
      databaseId.toLowerCase() === prodBaseDatabaseId.toLowerCase()
    ) {
      throw new Error(
        `Preview target collision: preview D1 database_id "${databaseId}" matches production D1 database_id!`,
      );
    }
    const prodDomainSet = new Set(prodBaseCustomDomains.map((d) => d.toLowerCase()));
    for (const domain of customDomains) {
      const lower = domain.toLowerCase();
      if (prodDomainSet.has(lower)) {
        throw new Error(
          `Preview target collision: preview custom domain "${domain}" overlaps production custom domain!`,
        );
      }
      const overlappingRoute = prodBaseNormalRoutes.find((route) =>
        hostMatchesNormalRoute(lower, route),
      );
      if (overlappingRoute) {
        throw new Error(
          `Preview target collision: preview custom domain "${domain}" overlaps production route "${overlappingRoute.pattern}"!`,
        );
      }
    }
    if (explicitHealthUrl !== "") {
      const previewHealthHost = extractHostname(explicitHealthUrl);
      const prodHealthHost = prodBaseHealthUrl ? extractHostname(prodBaseHealthUrl) : null;
      const overlappingRoute = previewHealthHost
        ? prodBaseNormalRoutes.find((route) =>
            hostMatchesNormalRoute(previewHealthHost, route),
          )
        : undefined;
      if (
        (prodHealthHost && previewHealthHost === prodHealthHost) ||
        (previewHealthHost && prodDomainSet.has(previewHealthHost)) ||
        Boolean(overlappingRoute)
      ) {
        throw new Error(
          `Preview target collision: preview health URL "${explicitHealthUrl}" points to production host "${previewHealthHost}"!`,
        );
      }
    }
  }

  return {
    target,
    ...(effectiveEnvName ? { envName: effectiveEnvName } : {}),
    workerName,
    databaseName,
    databaseId,
    customDomains,
    inheritedRoutes,
    replaceRoutes,
    explicitHealthUrl,
  };
}

/**
 * Rebase a repo-root-relative path so it remains valid from `configDir`.
 */
function rebasePath(relPath, repoRoot, configDir) {
  if (typeof relPath !== "string" || relPath.trim() === "") return relPath;
  const abs = path.resolve(repoRoot, relPath);
  return path.relative(configDir, abs).split(path.sep).join("/");
}

function rebaseWranglerSectionPaths(
  section,
  { repoRoot, configDir, databaseName, databaseId, updateDbBinding = false },
) {
  if (!section || typeof section !== "object") return;
  if (typeof section.main === "string") {
    section.main = rebasePath(section.main, repoRoot, configDir);
  }
  if (typeof section.tsconfig === "string") {
    section.tsconfig = rebasePath(section.tsconfig, repoRoot, configDir);
  }
  if (typeof section.base_dir === "string") {
    section.base_dir = rebasePath(section.base_dir, repoRoot, configDir);
  }
  if (
    section.build &&
    typeof section.build === "object" &&
    typeof section.build.cwd === "string"
  ) {
    section.build = {
      ...section.build,
      cwd: rebasePath(section.build.cwd, repoRoot, configDir),
    };
  }
  if (section.assets && typeof section.assets.directory === "string") {
    section.assets.directory = rebasePath(
      section.assets.directory,
      repoRoot,
      configDir,
    );
  }
  if (Array.isArray(section.d1_databases)) {
    section.d1_databases = section.d1_databases.map((db) => {
      const updated = { ...db };
      if (typeof updated.migrations_dir === "string") {
        updated.migrations_dir = rebasePath(
          updated.migrations_dir,
          repoRoot,
          configDir,
        );
      }
      if (updateDbBinding && updated.binding === "DB") {
        if (databaseName) updated.database_name = databaseName;
        if (databaseId) updated.database_id = databaseId;
      }
      return updated;
    });
  }
}

/**
 * Build a resolved Wrangler JSON config suitable for writing into a per-run
 * temporary directory under `.wrangler/` without modifying tracked `wrangler.jsonc`.
 *
 * - When `envName` targets `env.<envName>`, updates `env.<envName>.name` and
 *   `env.<envName>.d1_databases` directly (without overwriting top-level `name`
 *   or top-level `d1_databases`, avoiding Wrangler `<name>-<env>` double-suffixing).
 * - When `replaceRoutes` is true (or `target === "preview"`, or `replaceRoutes`
 *   was omitted while `customDomains` is non-empty), BOTH singular `route` and
 *   plural `routes` are cleared before applying any custom domains, guaranteeing
 *   preview configs never inherit production routes.
 */
export function buildResolvedWranglerConfig(
  baseConfig,
  {
    repoRoot = REPO_ROOT,
    configDir = path.join(REPO_ROOT, ".wrangler"),
    workerName,
    databaseName,
    databaseId,
    customDomains = [],
    replaceRoutes,
    target = "production",
    envName,
  } = {},
) {
  const next = structuredClone(baseConfig);
  const normalizedEnv = cleanStr(envName) || undefined;
  const hasSelectedEnv = Boolean(
    normalizedEnv &&
      next.env &&
      typeof next.env === "object" &&
      next.env[normalizedEnv] &&
      typeof next.env[normalizedEnv] === "object",
  );
  const shouldReplaceRoutes =
    replaceRoutes !== undefined
      ? Boolean(replaceRoutes || target === "preview")
      : target === "preview" || customDomains.length > 0;

  if (!hasSelectedEnv && workerName) {
    next.name = workerName;
  }

  rebaseWranglerSectionPaths(next, {
    repoRoot,
    configDir,
    databaseName,
    databaseId,
    updateDbBinding: !hasSelectedEnv,
  });

  if (next.env && typeof next.env === "object") {
    for (const [key, envSection] of Object.entries(next.env)) {
      if (!envSection || typeof envSection !== "object") continue;
      const isSelectedEnv = Boolean(normalizedEnv && key === normalizedEnv);
      if (isSelectedEnv && workerName) {
        envSection.name = workerName;
      }
      rebaseWranglerSectionPaths(envSection, {
        repoRoot,
        configDir,
        databaseName,
        databaseId,
        updateDbBinding: isSelectedEnv,
      });
      if (target === "preview" || (shouldReplaceRoutes && isSelectedEnv)) {
        delete envSection.route;
        delete envSection.routes;
        if (isSelectedEnv && customDomains.length > 0) {
          envSection.routes = customDomains.map((pattern) => ({
            pattern,
            custom_domain: true,
          }));
        } else if (
          target === "preview" &&
          customDomains.length === 0 &&
          envSection.workers_dev === false
        ) {
          delete envSection.workers_dev;
        }
      }
    }
  }

  if (shouldReplaceRoutes) {
    delete next.route;
    delete next.routes;
    if (customDomains.length > 0 && !hasSelectedEnv) {
      next.routes = customDomains.map((pattern) => ({
        pattern,
        custom_domain: true,
      }));
    } else if (
      target === "preview" &&
      customDomains.length === 0 &&
      next.workers_dev === false
    ) {
      delete next.workers_dev;
    }
  }

  return next;
}

/**
 * Materialize a resolved Wrangler config into an isolated, per-invocation
 * temporary directory under `.wrangler/` (`0700` dir, `0600` JSON file) and
 * guarantee cleanup in `finally` so concurrent dry-run and live deploy runs
 * never share or overwrite a mutable `.wrangler/deploy.json`.
 */
export async function withTemporaryWranglerConfig(
  baseConfig,
  buildOptions,
  callback,
) {
  const repoRoot = buildOptions?.repoRoot ?? REPO_ROOT;
  const wranglerRootDir = path.join(repoRoot, ".wrangler");
  mkdirSync(wranglerRootDir, { recursive: true });
  const runConfigDir = mkdtempSync(path.join(wranglerRootDir, "cf-deploy-"));
  try {
    chmodSync(runConfigDir, 0o700);
    const configPath = path.join(runConfigDir, "deploy.json");
    const resolved = buildResolvedWranglerConfig(baseConfig, {
      ...buildOptions,
      repoRoot,
      configDir: runConfigDir,
    });
    writeFileSync(configPath, `${JSON.stringify(resolved, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    chmodSync(configPath, 0o600);
    return await callback(configPath, resolved);
  } finally {
    rmSync(runConfigDir, { recursive: true, force: true });
    // The shared parent is not ours to remove: another process may have
    // created it and be about to call mkdtempSync. Only delete our run directory.
  }
}

/**
 * Select non-empty Worker secrets to upload. Validates AUTH_PEPPER length and
 * placeholder status; requires AUTH_PEPPER when `requireAuthPepper` is true.
 * Never returns secret values in error messages.
 */
export function collectSecretsToSync(vars, { requireAuthPepper = false } = {}) {
  const validatedPepper = validateAuthPepper(vars?.AUTH_PEPPER, {
    required: requireAuthPepper,
  });

  const out = [];
  if (validatedPepper !== null) {
    out.push(["AUTH_PEPPER", validatedPepper]);
  }

  for (const key of SECRET_KEYS) {
    if (key === "AUTH_PEPPER") continue;
    const raw = vars?.[key];
    if (typeof raw !== "string") continue;
    const value = raw.trim();
    if (value === "") continue;
    out.push([key, value]);
  }
  return out;
}

/**
 * Serialize `[key, value]` secret pairs as JSON for `wrangler deploy --secrets-file`.
 * JSON format is used instead of `.env` because Wrangler's dotenv loader expands
 * `$VAR` / `${VAR}`, whereas JSON preserves literal `$` characters verbatim.
 */
export function buildSecretsFileJson(secrets) {
  const record = {};
  for (const [key, value] of secrets) {
    record[key] = value;
  }
  return `${JSON.stringify(record)}\n`;
}

/**
 * Materialize an ephemeral `0600` JSON secrets file for `wrangler deploy --secrets-file`
 * and guarantee deletion in `finally`.
 */
export async function withTemporarySecretsFile(secrets, callback) {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "beacon-cf-secrets-"));
  try {
    chmodSync(tempDir, 0o700);
    const filePath = path.join(tempDir, "secrets.json");
    writeFileSync(filePath, buildSecretsFileJson(secrets), {
      encoding: "utf8",
      mode: 0o600,
    });
    chmodSync(filePath, 0o600);
    return await callback(filePath);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * Preflight AUTH_PEPPER BEFORE any remote D1 or Worker write.
 *
 * - When `syncSecrets` is explicitly true (`--sync-secrets`), requires a valid
 *   `AUTH_PEPPER` in `vars` immediately and sets `shouldSyncSecrets: true`.
 * - When `apply` is true and `syncSecrets` is false (e.g. default `pnpm deploy`):
 *   - If the remote Worker already has `AUTH_PEPPER` (or `wrangler.jsonc` sets a
 *     valid `vars.AUTH_PEPPER`), preserves remote secrets untouched (`shouldSyncSecrets: false`).
 *   - If the remote Worker does NOT exist yet (initial deploy) or lacks `AUTH_PEPPER`:
 *     automatically enables atomic `--secrets-file` upload (`shouldSyncSecrets: true`)
 *     whenever `vars` already provides a valid `AUTH_PEPPER`, and fails fast BEFORE
 *     any D1 migration or deploy when no valid `AUTH_PEPPER` was provided.
 */
export async function preflightAuthPepper({
  apply,
  syncSecrets,
  workerName,
  envName,
  vars,
  baseConfig,
  checkRemoteWorker,
}) {
  if (syncSecrets) {
    const secretsToSync = collectSecretsToSync(vars, {
      requireAuthPepper: true,
    });
    if (!apply) {
      return {
        secretsToSync,
        shouldSyncSecrets: true,
        workerExists: false,
        remoteHasAuthPepper: false,
      };
    }
    const remote = await checkRemoteWorker();
    return {
      secretsToSync,
      shouldSyncSecrets: true,
      workerExists: remote.workerExists,
      remoteHasAuthPepper: remote.hasAuthPepper,
    };
  }

  if (!apply) {
    const secretsToSync = collectSecretsToSync(vars, {
      requireAuthPepper: false,
    });
    return {
      secretsToSync,
      shouldSyncSecrets: false,
      workerExists: false,
      remoteHasAuthPepper: false,
    };
  }

  const normalizedEnv = cleanStr(envName) || undefined;
  const activeConfigVars = normalizedEnv
    ? baseConfig?.env?.[normalizedEnv]?.vars
    : baseConfig?.vars;
  const configPepper = validateAuthPepper(activeConfigVars?.AUTH_PEPPER, {
    required: false,
  });

  const remote = await checkRemoteWorker();

  if (remote.hasAuthPepper || configPepper !== null) {
    return {
      secretsToSync: [],
      shouldSyncSecrets: false,
      workerExists: remote.workerExists,
      remoteHasAuthPepper: remote.hasAuthPepper,
    };
  }

  const secretsToSync = collectSecretsToSync(vars, {
    requireAuthPepper: false,
  });
  const hasLocalAuthPepper = secretsToSync.some(
    ([key]) => key === "AUTH_PEPPER",
  );

  if (hasLocalAuthPepper) {
    return {
      secretsToSync,
      shouldSyncSecrets: true,
      autoEnabledSync: true,
      workerExists: remote.workerExists,
      remoteHasAuthPepper: remote.hasAuthPepper,
    };
  }

  const reason = remote.workerExists
    ? `remote Worker "${workerName}" does not have secret AUTH_PEPPER configured`
    : `remote Worker "${workerName}" does not exist yet (initial deploy)`;
  throw new Error(
    `Refusing to run remote D1 migrations or deploy Worker: ${reason}, and no valid AUTH_PEPPER was provided in environment or .dev.vars.\n` +
      `Set a real AUTH_PEPPER (16+ chars, e.g. \`openssl rand -hex 32\`) in environment or .dev.vars and rerun, ` +
      `or configure AUTH_PEPPER on Worker "${workerName}" first.`,
  );
}

function deriveHealthUrlFromNormalRoute(routeInfo) {
  if (!routeInfo || routeInfo.hasWildcardHost) return null;
  const pathPart = routeInfo.pathPart || "";
  if (
    pathPart === "" ||
    pathPart === "/" ||
    pathPart === "/*" ||
    pathPart === "/api/*"
  ) {
    return toHealthEndpointUrl(routeInfo.hostPattern);
  }
  return null;
}

/**
 * Determine the mandatory post-deploy `/api/health` target URL from explicit
 * flags/env, `wrangler deploy` stdout, configured custom domains, or exact-host
 * root routes.
 */
export function resolveDeployedHealthUrl({
  explicitUrl,
  customDomains = [],
  inheritedRoutes = [],
  deployOutput = "",
} = {}) {
  if (typeof explicitUrl === "string" && explicitUrl.trim() !== "") {
    return toHealthEndpointUrl(explicitUrl);
  }

  const cleaned = stripAnsi(deployOutput);

  const workersDevMatch = cleaned.match(
    /https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+\.workers\.dev\b/i,
  );
  if (workersDevMatch?.[0]) {
    return toHealthEndpointUrl(workersDevMatch[0]);
  }

  const customDomainMatch = cleaned.match(
    /^\s+((?:https?:\/\/)?[a-z0-9.-]+\.[a-z]{2,})\s+\(custom domain\)/im,
  );
  if (customDomainMatch?.[1]) {
    return toHealthEndpointUrl(customDomainMatch[1]);
  }

  const zoneRouteMatch = cleaned.match(
    /^\s+((?:https?:\/\/)?[^\s()]+\.[a-z]{2,}[^\s()]*)\s+\(zone (?:name|id):/im,
  );
  if (zoneRouteMatch?.[1]) {
    const parsedRoute = parseNormalRoutePattern(zoneRouteMatch[1]);
    const derived = deriveHealthUrlFromNormalRoute(parsedRoute);
    if (derived) return derived;
  }

  if (Array.isArray(customDomains) && customDomains.length > 0 && customDomains[0]) {
    return toHealthEndpointUrl(customDomains[0]);
  }

  if (Array.isArray(inheritedRoutes)) {
    for (const route of inheritedRoutes) {
      const derived = deriveHealthUrlFromNormalRoute(route);
      if (derived) return derived;
    }
  }

  throw new Error(
    "Mandatory post-deploy /api/health check could not determine the deployed Worker URL from Wrangler output. " +
      "Pass --health-url <https://your-worker-domain> or set CLOUDFLARE_DEPLOY_URL.",
  );
}

/**
 * Mandatory post-deploy `/api/health` probe.
 */
export async function verifyDeployedHealth(
  healthUrl,
  {
    fetchImpl = globalThis.fetch,
    maxAttempts = 20,
    retryDelayMs = 3000,
    sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = {},
) {
  let lastProblem = "no response";

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const probeUrl = new URL(healthUrl);
      probeUrl.searchParams.set("_probe", `${Date.now()}-${attempt}`);
      const res = await fetchImpl(probeUrl.toString(), {
        method: "GET",
        headers: {
          accept: "application/json",
          "cache-control": "no-cache",
        },
      });
      const text = await res.text();
      if (res.status === 200) {
        let parsed = null;
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }
        if (parsed && typeof parsed === "object" && parsed.status === "ok") {
          return {
            url: healthUrl,
            attempts: attempt,
            body: parsed,
          };
        }
        lastProblem = `HTTP 200 with unexpected body: ${text.slice(0, 200)}`;
      } else {
        lastProblem = `HTTP ${res.status}: ${text.slice(0, 200)}`;
      }
    } catch (err) {
      lastProblem = err instanceof Error ? err.message : String(err);
    }

    if (attempt < maxAttempts) {
      await sleepImpl(retryDelayMs);
    }
  }

  throw new Error(
    `Mandatory post-deploy health check failed after ${maxAttempts} attempts against ${healthUrl} (${lastProblem}).`,
  );
}

/**
 * Parse CLI arguments for `cf-deploy.mjs`.
 * Defaults to `dryRun: true` (`apply: false`) unless `--apply` is passed.
 */
export function parseDeployArgs(argv) {
  let explicitDryRun = false;
  let explicitApply = false;

  const opts = {
    dryRun: true,
    apply: false,
    target: undefined,
    skipBuild: false,
    skipBuildIfPresent: false,
    skipMigrations: false,
    createDb: false,
    syncSecrets: false,
    workerName: undefined,
    databaseName: undefined,
    databaseId: undefined,
    customDomain: undefined,
    healthUrl: undefined,
    envName: undefined,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      explicitDryRun = true;
    } else if (arg === "--apply") {
      explicitApply = true;
    } else if (arg === "--target") {
      opts.target = argv[++i];
    } else if (arg === "--skip-build") {
      opts.skipBuild = true;
    } else if (arg === "--skip-build-if-present") {
      opts.skipBuildIfPresent = true;
    } else if (arg === "--skip-migrations") {
      opts.skipMigrations = true;
    } else if (arg === "--create-db") {
      opts.createDb = true;
    } else if (arg === "--sync-secrets") {
      opts.syncSecrets = true;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--worker-name") {
      opts.workerName = argv[++i];
    } else if (arg === "--database-name") {
      opts.databaseName = argv[++i];
    } else if (arg === "--database-id") {
      opts.databaseId = argv[++i];
    } else if (arg === "--custom-domain") {
      opts.customDomain = argv[++i];
    } else if (arg === "--health-url") {
      opts.healthUrl = argv[++i];
    } else if (arg === "--env" || arg === "-e") {
      opts.envName = argv[++i];
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (explicitDryRun && explicitApply) {
    throw new Error("Cannot combine --dry-run and --apply.");
  }

  opts.apply = explicitApply;
  opts.dryRun = !explicitApply;
  return opts;
}

function runCommand(
  cmd,
  args,
  { env, cwd = REPO_ROOT, capture = false, tee = false, stdinText } = {},
) {
  return new Promise((resolve, reject) => {
    const pipeOutput = capture || tee;
    const child = spawn(cmd, args, {
      cwd,
      env,
      shell: process.platform === "win32",
      stdio: [
        stdinText !== undefined ? "pipe" : "inherit",
        pipeOutput ? "pipe" : "inherit",
        pipeOutput ? "pipe" : "inherit",
      ],
    });

    let stdout = "";
    let stderr = "";
    if (pipeOutput) {
      child.stdout?.on("data", (chunk) => {
        stdout += chunk.toString();
        if (tee) process.stdout.write(chunk);
      });
      child.stderr?.on("data", (chunk) => {
        stderr += chunk.toString();
        if (tee) process.stderr.write(chunk);
      });
    }

    if (stdinText !== undefined && child.stdin) {
      child.stdin.write(stdinText);
      child.stdin.end();
    }

    child.on("error", (err) => reject(err));
    child.on("exit", (code, signal) => {
      if (signal) {
        reject(new Error(`Command ${cmd} terminated by signal ${signal}`));
        return;
      }
      if ((code ?? 0) !== 0) {
        const detail =
          capture && !tee && (stderr || stdout) ? `\n${stderr || stdout}` : "";
        const err = new Error(
          `Command failed (${code}): ${cmd} ${args.join(" ")}${detail}`,
        );
        err.stdout = stdout;
        err.stderr = stderr;
        err.exitCode = code;
        reject(err);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

async function runWrangler(args, options) {
  const { cmd, prefixArgs } = resolveWranglerCommand(REPO_ROOT);
  return runCommand(cmd, [...prefixArgs, ...args], options);
}

async function inspectRemoteWorkerSecrets(configArgs, cfEnv) {
  // Reuse the deployment config/environment for both the account and Worker
  // name. Do not combine an already-resolved --name with --env: Wrangler's
  // legacy name handling would append the environment suffix a second time.
  const secretListArgs = ["secret", "list", "--format", "json", ...configArgs];
  try {
    const res = await runWrangler(secretListArgs, {
      env: cfEnv,
      capture: true,
    });
    return {
      workerExists: true,
      hasAuthPepper: hasRemoteSecret(res.stdout, "AUTH_PEPPER"),
    };
  } catch (err) {
    const combined = `${err?.stderr ?? ""}\n${err?.stdout ?? ""}\n${err?.message ?? ""}`;
    if (/not found|10007|does not exist/i.test(combined)) {
      return {
        workerExists: false,
        hasAuthPepper: false,
      };
    }
    throw err;
  }
}

async function deployWithOptionalSecretsFile(
  deployArgs,
  { syncSecrets, secretsToSync, cfEnv, captureOutput = false },
) {
  if (!syncSecrets || secretsToSync.length === 0) {
    return runWrangler(deployArgs, {
      env: cfEnv,
      capture: captureOutput,
      tee: captureOutput,
    });
  }

  const secretSummary = secretsToSync
    .map(([key, value]) => `${key} (length ${value.length})`)
    .join(", ");
  console.log(
    `[cf-deploy] Bundling secrets with deployment via --secrets-file: ${secretSummary}`,
  );

  return withTemporarySecretsFile(secretsToSync, (secretsFilePath) =>
    runWrangler([...deployArgs, "--secrets-file", secretsFilePath], {
      env: cfEnv,
      capture: captureOutput,
      tee: captureOutput,
    }),
  );
}

function printHelp() {
  console.log(`Beacon Cloudflare Workers + D1 deploy helper

Usage: node scripts/cf-deploy.mjs [options]

Default mode is --dry-run (no remote D1 or Worker changes). Pass --apply to deploy.

Options:
  --dry-run                Bundle Worker and check config locally (default; no remote writes)
  --apply                  Execute remote D1 migrations, atomic Worker+secret deploy, and /api/health check
  --target <env>           Coherent target environment set: "production" (default) or "preview"
  --skip-build             Skip workspace build step
  --skip-build-if-present  Skip build when apps/web/dist/index.html already exists
  --skip-migrations        Skip remote D1 migrations
  --create-db              Auto-create D1 database when missing (requires --apply)
  --sync-secrets           Publish AUTH_PEPPER & optional secrets atomically via --secrets-file
  --worker-name <name>     Override Worker name (must pair coherently with D1/domain/health flags)
  --database-name <name>   Override D1 database name (must pair coherently with --database-id)
  --database-id <uuid>     Override D1 database ID
  --custom-domain <hosts>  Comma-separated custom domain(s)
  --health-url <url>       Explicit Worker base URL or /api/health URL
  --env <name>             Wrangler environment name
  --help                   Show this help text`);
}

async function main() {
  const opts = parseDeployArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const devVars = loadOptionalDevVars(REPO_ROOT);
  const combinedVars = { ...devVars, ...process.env };
  const cfEnv = {
    ...buildCloudflareEnv(process.env, devVars),
    CI: process.env.CI ?? "1",
  };

  const wranglerPath = path.join(REPO_ROOT, "wrangler.jsonc");
  const baseConfig = parseWranglerJsonc(readFileSync(wranglerPath, "utf8"));

  // 0a) Resolve coherent target set & reject partial/cross-environment mismatches BEFORE any build or remote call!
  const resolvedTarget = resolveDeployTarget(opts, combinedVars, baseConfig);
  const {
    target,
    envName,
    workerName,
    databaseName,
    customDomains,
    inheritedRoutes,
    replaceRoutes,
    explicitHealthUrl,
  } = resolvedTarget;
  let { databaseId } = resolvedTarget;

  // Select environment-appropriate AUTH_PEPPER when preview secret is configured.
  const effectiveVars =
    target === "preview" && cleanStr(combinedVars.CLOUDFLARE_PREVIEW_AUTH_PEPPER)
      ? {
          ...combinedVars,
          AUTH_PEPPER: combinedVars.CLOUDFLARE_PREVIEW_AUTH_PEPPER,
        }
      : combinedVars;

  const createDb =
    opts.createDb ||
    combinedVars.CLOUDFLARE_CREATE_D1 === "1" ||
    combinedVars.CLOUDFLARE_CREATE_D1 === "true";

  console.log(
    `[cf-deploy] Target=${target}${envName ? ` env="${envName}"` : ""} worker="${workerName}" d1="${databaseName}"` +
      `${isPlaceholderDatabaseId(databaseId) ? "" : ` (${databaseId})`}`,
  );

  // Materialize the selected target BEFORE any remote call. Secret preflight,
  // D1 lookup/create, migrations and deploy must all resolve the same account
  // and environment, including account_id overrides in env.<name>.
  const deployRes = await withTemporaryWranglerConfig(
    baseConfig,
    {
      repoRoot: REPO_ROOT,
      workerName,
      databaseName,
      databaseId,
      customDomains,
      replaceRoutes,
      target,
      envName,
    },
    async (configPath, resolvedConfig) => {
      console.log(
        `[cf-deploy] Wrote isolated per-run Wrangler config to ${path.relative(REPO_ROOT, configPath)}.`,
      );
      const configArgs = ["--config", configPath];
      if (envName) {
        configArgs.push("--env", envName);
      }

      // 0b) Preflight AUTH_PEPPER BEFORE any build or remote D1/Worker write.
      if (opts.apply) {
        console.log(
          `[cf-deploy] Preflight checking AUTH_PEPPER for Worker "${workerName}"...`,
        );
      }
      const preflight = await preflightAuthPepper({
        apply: opts.apply,
        syncSecrets: opts.syncSecrets,
        workerName,
        envName,
        vars: effectiveVars,
        baseConfig,
        checkRemoteWorker: () => inspectRemoteWorkerSecrets(configArgs, cfEnv),
      });
      if (preflight.autoEnabledSync) {
        console.log(
          `[cf-deploy] Remote Worker "${workerName}" has no AUTH_PEPPER yet; automatically bundling provided secret(s) via --secrets-file.`,
        );
      }

      // 0c) On live deploy (--apply), read-only verify D1 database_id <-> database_name
      //     (or resolve existing D1 by name) BEFORE any build or remote D1 write!
      let d1NeedsCreate = false;
      if (opts.apply) {
        console.log(
          `[cf-deploy] Preflight verifying D1 database "${databaseName}"...`,
        );
        const listRes = await runWrangler(["d1", "list", "--json", ...configArgs], {
          env: cfEnv,
          capture: true,
        });
        const d1Check = verifyOrResolveD1Target({
          databaseName,
          databaseId,
          d1ListStdout: listRes.stdout,
        });
        if (d1Check.resolvedDatabaseId) {
          databaseId = d1Check.resolvedDatabaseId;
          console.log(
            `[cf-deploy] Verified D1 database "${databaseName}" (${databaseId}).`,
          );
        } else if (createDb) {
          d1NeedsCreate = true;
        } else {
          throw new Error(
            `D1 database "${databaseName}" not found and no database_id is configured for target "${target}".\n` +
              `Set the target's D1 database_id or rerun with --apply --create-db.`,
          );
        }
      }

      // 1) Build web assets unless skipped.
      const distIndex = path.join(REPO_ROOT, "apps", "web", "dist", "index.html");
      const shouldBuild =
        !opts.skipBuild && !(opts.skipBuildIfPresent && existsSync(distIndex));
      if (shouldBuild) {
        console.log("[cf-deploy] Building workspace assets...");
        const pnpmCmd = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
        await runCommand(pnpmCmd, ["build"], { env: cfEnv });
      } else {
        console.log("[cf-deploy] Using existing apps/web/dist build.");
      }

      // 2) Create D1 database on live deploy only after all preflight checks & build succeeded.
      if (opts.apply && d1NeedsCreate) {
        console.log(`[cf-deploy] Creating D1 database "${databaseName}"...`);
        const createRes = await runWrangler(
          ["d1", "create", databaseName, ...configArgs],
          { env: cfEnv, capture: true },
        );
        const createdId = parseCreatedD1Id(createRes.stdout);
        if (!createdId) {
          throw new Error(
            `Created D1 database "${databaseName}", but could not parse database_id from Wrangler output.`,
          );
        }
        databaseId = createdId;
        console.log(
          `[cf-deploy] Created D1 database "${databaseName}" (${databaseId}).`,
        );
      }

      // D1 lookup/create may have resolved a placeholder ID. Persist it in the
      // same isolated config before migration/deploy, preserving all other envs.
      const activeConfig = envName ? resolvedConfig.env[envName] : resolvedConfig;
      const activeDbBinding = activeConfig.d1_databases.find((db) => db.binding === "DB");
      activeDbBinding.database_id = databaseId;
      writeFileSync(configPath, `${JSON.stringify(resolvedConfig, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });

      // 4) Default dry-run stops after validating the Worker bundle locally.
      if (opts.dryRun) {
        console.log(
          "[cf-deploy] Running Wrangler dry-run bundle check (no remote changes)...",
        );
        await deployWithOptionalSecretsFile(
          ["deploy", "--dry-run", ...configArgs],
          {
            syncSecrets: preflight.shouldSyncSecrets,
            secretsToSync: preflight.secretsToSync,
            cfEnv,
            captureOutput: false,
          },
        );
        console.log(
          "[cf-deploy] Dry-run completed cleanly (no remote changes made). Pass --apply to deploy to Cloudflare.",
        );
        return null;
      }

      // 5) Apply remote D1 migrations against binding name DB.
      if (!opts.skipMigrations) {
        console.log("[cf-deploy] Applying remote D1 migrations (binding: DB)...");
        await runWrangler(
          ["d1", "migrations", "apply", "DB", "--remote", ...configArgs],
          { env: cfEnv },
        );
      }

      // 6) Atomically deploy Worker + Static Assets + Secrets (via --secrets-file) in ONE version.
      console.log(`[cf-deploy] Deploying Worker "${workerName}"...`);
      return deployWithOptionalSecretsFile(
        ["deploy", "--keep-vars", ...configArgs],
        {
          syncSecrets: preflight.shouldSyncSecrets,
          secretsToSync: preflight.secretsToSync,
          cfEnv,
          captureOutput: true,
        },
      );
    },
  );

  if (opts.dryRun || !deployRes) {
    return;
  }

  // 7) Mandatory post-deploy /api/health verification (verifies Worker + AUTH_PEPPER + D1).
  const healthUrl = resolveDeployedHealthUrl({
    explicitUrl: explicitHealthUrl,
    customDomains,
    inheritedRoutes,
    deployOutput: `${deployRes.stdout}\n${deployRes.stderr}`,
  });
  console.log(`[cf-deploy] Verifying live health endpoint: ${healthUrl}`);
  const health = await verifyDeployedHealth(healthUrl);
  console.log(
    `[cf-deploy] Health check passed (${health.url}, schemaVersion=${String(health.body.schemaVersion)}, attempts=${health.attempts}).`,
  );

  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `health_url=${health.url}\n`,
      "utf8",
    );
  }

  console.log("[cf-deploy] Deployment complete.");
}

const isMain = process.argv[1]
  ? path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  : false;

if (isMain) {
  main().catch((err) => {
    console.error(`[cf-deploy] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
