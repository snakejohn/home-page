import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  PLACEHOLDER_D1_ID,
  buildResolvedWranglerConfig,
  buildSecretsFileJson,
  collectSecretsToSync,
  hasRemoteSecret,
  hostMatchesNormalRoute,
  inspectWranglerRoutes,
  isPlaceholderAuthPepper,
  isPlaceholderDatabaseId,
  parseCreatedD1Id,
  parseCustomDomains,
  parseD1ListJson,
  parseDeployArgs,
  parseNormalRoutePattern,
  parseSecretListJson,
  parseWranglerJsonc,
  preflightAuthPepper,
  resolveDeployTarget,
  resolveDeployedHealthUrl,
  selectWranglerEnvironment,
  stripJsoncComments,
  validateAuthPepper,
  verifyDeployedHealth,
  verifyOrResolveD1Target,
  withTemporarySecretsFile,
  withTemporaryWranglerConfig,
} from "./cf-deploy.mjs";
import {
  REPO_ROOT,
  buildCloudflareEnv,
  resolveWranglerCommand,
} from "./cf-wrangler.mjs";

const UPSTREAM_DEPLOY_BUTTON_URL =
  "https://deploy.workers.cloudflare.com/?url=https://github.com/snakejohn/home-page";

const BASE_WRANGLER_CFG = {
  name: "beacon",
  main: "apps/server/src/worker.ts",
  assets: { directory: "apps/web/dist", binding: "ASSETS" },
  d1_databases: [
    {
      binding: "DB",
      database_name: "beacon",
      database_id: PLACEHOLDER_D1_ID,
      migrations_dir: "packages/db/migrations",
    },
  ],
};

describe("cf-deploy helpers", () => {
  it("strips JSONC line/block comments and trailing commas without mangling URLs", () => {
    const raw = `
      // leading comment
      {
        "name": "beacon", /* inline block */
        "url": "https://example.com/a//b",
        "list": [1, 2,],
      }
    `;
    const parsed = parseWranglerJsonc(raw);
    expect(parsed).toEqual({
      name: "beacon",
      url: "https://example.com/a//b",
      list: [1, 2],
    });
    expect(stripJsoncComments(`{"a":"http://x"}`)).toBe(`{"a":"http://x"}`);
  });

  it("parses repository root wrangler.jsonc cleanly", () => {
    const raw = readFileSync(path.join(REPO_ROOT, "wrangler.jsonc"), "utf8");
    const cfg = parseWranglerJsonc(raw);
    expect(cfg.name).toBe("beacon");
    expect(cfg.main).toBe("apps/server/src/worker.ts");
    expect(cfg.assets?.directory).toBe("apps/web/dist");
    expect(cfg.d1_databases?.[0]?.binding).toBe("DB");
    expect(isPlaceholderDatabaseId(cfg.d1_databases?.[0]?.database_id)).toBe(true);
  });

  it("detects placeholder vs real D1 database ids", () => {
    expect(isPlaceholderDatabaseId(PLACEHOLDER_D1_ID)).toBe(true);
    expect(isPlaceholderDatabaseId("")).toBe(true);
    expect(isPlaceholderDatabaseId(undefined)).toBe(true);
    expect(
      isPlaceholderDatabaseId("11111111-2222-3333-4444-555555555555"),
    ).toBe(false);
  });

  it("parses D1 UUIDs, verifies D1 name<->ID pairing, and parses remote secret lists", () => {
    const listOut = `noise before\n[{"uuid":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","name":"beacon"},{"uuid":"11111111-2222-3333-4444-555555555555","name":"beacon-preview"}]\n`;
    expect(parseD1ListJson(listOut, "beacon")).toBe(
      "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    );
    expect(parseD1ListJson(listOut, "other")).toBeNull();

    // Exact match passes
    expect(
      verifyOrResolveD1Target({
        databaseName: "beacon",
        databaseId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        d1ListStdout: listOut,
      }),
    ).toEqual({
      resolvedDatabaseId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      needsCreate: false,
    });

    // Mismatched name vs UUID (e.g. test DB name paired with production DB UUID) fails BEFORE writes!
    expect(() =>
      verifyOrResolveD1Target({
        databaseName: "beacon-test",
        databaseId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        d1ListStdout: listOut,
      }),
    ).toThrow(/belongs to remote D1 database "beacon", not configured database_name "beacon-test"/);

    // Unknown UUID fails BEFORE writes!
    expect(() =>
      verifyOrResolveD1Target({
        databaseName: "beacon",
        databaseId: "99999999-9999-9999-9999-999999999999",
        d1ListStdout: listOut,
      }),
    ).toThrow(/was not found in this Cloudflare account/);

    // Placeholder UUID resolves by name or flags needsCreate
    expect(
      verifyOrResolveD1Target({
        databaseName: "beacon-preview",
        databaseId: PLACEHOLDER_D1_ID,
        d1ListStdout: listOut,
      }),
    ).toEqual({
      resolvedDatabaseId: "11111111-2222-3333-4444-555555555555",
      needsCreate: false,
    });
    expect(
      verifyOrResolveD1Target({
        databaseName: "brand-new-db",
        databaseId: PLACEHOLDER_D1_ID,
        d1ListStdout: listOut,
      }),
    ).toEqual({
      resolvedDatabaseId: null,
      needsCreate: true,
    });

    const createJsonc = `
      "database_name": "beacon",
      "database_id": "12345678-1234-1234-1234-1234567890ab"
    `;
    expect(parseCreatedD1Id(createJsonc)).toBe(
      "12345678-1234-1234-1234-1234567890ab",
    );

    const createToml = `database_id = "abcdef12-3456-7890-abcd-ef1234567890"`;
    expect(parseCreatedD1Id(createToml)).toBe(
      "abcdef12-3456-7890-abcd-ef1234567890",
    );

    const secretJson = `[{"name":"AUTH_PEPPER","type":"secret_text"},{"name":"OPENWEATHER_API_KEY","type":"secret_text"}]`;
    expect(parseSecretListJson(secretJson)).toEqual([
      "AUTH_PEPPER",
      "OPENWEATHER_API_KEY",
    ]);
    expect(hasRemoteSecret(secretJson, "AUTH_PEPPER")).toBe(true);
    expect(hasRemoteSecret("[]", "AUTH_PEPPER")).toBe(false);
  });

  it("distinguishes normal Wrangler route/routes from custom_domain entries", () => {
    expect(
      parseCustomDomains("https://home.example.com/, nav.example.com, HOME.example.com"),
    ).toEqual(["home.example.com", "nav.example.com"]);

    // Rejects wildcards and non-root path routes passed as custom domains
    expect(() => parseCustomDomains("example.com/*")).toThrow(/Invalid custom domain/);
    expect(() => parseCustomDomains("*.example.com")).toThrow(/Invalid custom domain/);
    expect(() => parseCustomDomains("example.com/beacon")).toThrow(/Invalid custom domain/);

    const wildcardSub = parseNormalRoutePattern("*.example.com/*");
    expect(wildcardSub).toEqual({
      pattern: "*.example.com/*",
      hostPattern: "*.example.com",
      pathPart: "/*",
      hasWildcardHost: true,
    });
    expect(hostMatchesNormalRoute("sub.example.com", wildcardSub)).toBe(true);
    expect(hostMatchesNormalRoute("example.com", wildcardSub)).toBe(false);

    const mixedCfg = {
      ...BASE_WRANGLER_CFG,
      route: "singular.example.com/*",
      routes: [
        { pattern: "home.example.com", custom_domain: true },
        { pattern: "zone.example.com/nav/*", zone_name: "example.com" },
      ],
    };
    const inspected = inspectWranglerRoutes(mixedCfg);
    expect(inspected.customDomains).toEqual(["home.example.com"]);
    expect(inspected.normalRoutes.map((r: { pattern: string }) => r.pattern)).toEqual([
      "singular.example.com/*",
      "zone.example.com/nav/*",
    ]);
  });

  it("selects target sets per environment and rejects cross-wired D1, Worker, route, domain, or health URL configs", () => {
    const prodEnv = {
      CLOUDFLARE_WORKER_NAME: "beacon",
      CLOUDFLARE_D1_NAME: "beacon",
      CLOUDFLARE_D1_DATABASE_ID: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      CLOUDFLARE_CUSTOM_DOMAIN: "home.example.com",
      CLOUDFLARE_DEPLOY_URL: "https://home.example.com",
    };

    // 1) Coherent production target passes
    expect(resolveDeployTarget({}, prodEnv, BASE_WRANGLER_CFG)).toEqual({
      target: "production",
      workerName: "beacon",
      databaseName: "beacon",
      databaseId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      customDomains: ["home.example.com"],
      inheritedRoutes: [],
      replaceRoutes: true,
      explicitHealthUrl: "https://home.example.com",
    });

    // 2) Preview target NEVER inherits production D1 ID, custom domain, health URL, or wrangler.jsonc singular route / plural routes!
    const cfgWithSingularProdRouteAndDbId = {
      ...BASE_WRANGLER_CFG,
      route: "prod.example.com/*",
      routes: [{ pattern: "home.example.com", custom_domain: true }],
      d1_databases: [
        {
          ...BASE_WRANGLER_CFG.d1_databases[0]!,
          database_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        },
      ],
    };
    expect(
      resolveDeployTarget({ target: "preview" }, prodEnv, cfgWithSingularProdRouteAndDbId),
    ).toEqual({
      target: "preview",
      workerName: "beacon-preview",
      databaseName: "beacon-preview",
      databaseId: PLACEHOLDER_D1_ID,
      customDomains: [],
      inheritedRoutes: [],
      replaceRoutes: true,
      explicitHealthUrl: "",
    });

    // 2b) Production without custom-domain env preserves native singular route as inheritedRoutes (replaceRoutes=false)
    const cfgSingularRouteOnly = {
      ...BASE_WRANGLER_CFG,
      route: { pattern: "nav.example.com/*", zone_name: "example.com" },
    };
    const prodNativeRoute = resolveDeployTarget(
      {},
      { CLOUDFLARE_DEPLOY_URL: "https://nav.example.com" },
      cfgSingularRouteOnly,
    );
    expect(prodNativeRoute.customDomains).toEqual([]);
    expect(prodNativeRoute.replaceRoutes).toBe(false);
    expect(prodNativeRoute.inheritedRoutes).toHaveLength(1);
    expect(prodNativeRoute.inheritedRoutes[0]?.pattern).toBe("nav.example.com/*");

    // 3) Overriding --database-name while production CLOUDFLARE_D1_DATABASE_ID is set MUST fail fast!
    expect(() =>
      resolveDeployTarget(
        { databaseName: "beacon-test-db" },
        prodEnv,
        BASE_WRANGLER_CFG,
      ),
    ).toThrow(/--database-name "beacon-test-db" overrides "beacon", but D1 database_id/);

    // 4) Setting CLOUDFLARE_D1_NAME != wrangler.jsonc database_name while wrangler.jsonc pins a real UUID MUST fail!
    expect(() =>
      resolveDeployTarget(
        {},
        { CLOUDFLARE_D1_NAME: "beacon-other" },
        cfgWithSingularProdRouteAndDbId,
      ),
    ).toThrow(/CLOUDFLARE_D1_NAME="beacon-other" differs from wrangler\.jsonc/);

    // 5) Overriding --worker-name without D1 override or while inheriting custom domain OR singular route MUST fail!
    expect(() =>
      resolveDeployTarget(
        { workerName: "beacon-test" },
        {},
        BASE_WRANGLER_CFG,
      ),
    ).toThrow(/without specifying a dedicated D1 database/);

    expect(() =>
      resolveDeployTarget(
        {
          workerName: "beacon-test",
          databaseName: "beacon-test-db",
          databaseId: "11111111-2222-3333-4444-555555555555",
        },
        prodEnv,
        BASE_WRANGLER_CFG,
      ),
    ).toThrow(/while still inheriting custom domain/);

    expect(() =>
      resolveDeployTarget(
        {
          workerName: "beacon-test",
          databaseName: "beacon-test-db",
          databaseId: "11111111-2222-3333-4444-555555555555",
        },
        {},
        cfgSingularRouteOnly,
      ),
    ).toThrow(/while still inheriting route\(s\) \[nav\.example\.com\/\*\]/);

    // 6) Mismatched health URL host vs custom domain, normal route, or worker name MUST fail!
    expect(() =>
      resolveDeployTarget(
        {},
        {
          ...prodEnv,
          CLOUDFLARE_DEPLOY_URL: "https://wrong-host.example.com",
        },
        BASE_WRANGLER_CFG,
      ),
    ).toThrow(/does not match configured custom domain/);

    expect(() =>
      resolveDeployTarget(
        {},
        { CLOUDFLARE_DEPLOY_URL: "https://wrong-host.example.com" },
        cfgSingularRouteOnly,
      ),
    ).toThrow(/does not match configured custom domain\(s\)\/route\(s\)/);

    expect(() =>
      resolveDeployTarget(
        { target: "preview" },
        {
          ...prodEnv,
          CLOUDFLARE_PREVIEW_DEPLOY_URL: "https://beacon.acct.workers.dev",
        },
        BASE_WRANGLER_CFG,
      ),
    ).toThrow(/points to Worker "beacon", not target Worker "beacon-preview"/);

    // 7) Preview colliding with production Worker, D1 name, D1 UUID, custom domain, OR singular/wildcard route MUST fail!
    expect(() =>
      resolveDeployTarget(
        { target: "preview" },
        {
          ...prodEnv,
          CLOUDFLARE_PREVIEW_D1_DATABASE_ID: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        },
        BASE_WRANGLER_CFG,
      ),
    ).toThrow(/Preview target collision: preview D1 database_id/);

    expect(() =>
      resolveDeployTarget(
        { target: "preview" },
        {
          ...prodEnv,
          CLOUDFLARE_PREVIEW_CUSTOM_DOMAIN: "home.example.com",
        },
        BASE_WRANGLER_CFG,
      ),
    ).toThrow(/Preview target collision: preview custom domain/);

    expect(() =>
      resolveDeployTarget(
        { target: "preview" },
        { CLOUDFLARE_PREVIEW_CUSTOM_DOMAIN: "nav.example.com" },
        cfgSingularRouteOnly,
      ),
    ).toThrow(/overlaps production route "nav\.example\.com\/\*"/);

    expect(() =>
      resolveDeployTarget(
        { target: "preview" },
        { CLOUDFLARE_PREVIEW_DEPLOY_URL: "https://nav.example.com" },
        cfgSingularRouteOnly,
      ),
    ).toThrow(/Preview target collision: preview health URL/);
  });

  it("rebases Wrangler paths, preserves native production routes when not overridden, and clears BOTH singular route and plural routes in preview", () => {
    const baseWithSingularAndPluralRoutes = {
      ...BASE_WRANGLER_CFG,
      workers_dev: false,
      route: "prod-singular.example.com/*",
      routes: [{ pattern: "prod.example.com", custom_domain: true }],
      env: {
        production: {
          route: "env-prod.example.com/*",
          routes: ["env-prod2.example.com/*"],
        },
      },
    };

    const resolvedProdOverride = buildResolvedWranglerConfig(
      baseWithSingularAndPluralRoutes,
      {
        repoRoot: "/repo",
        configDir: "/repo/.wrangler",
        workerName: "my-beacon",
        databaseName: "my-beacon-db",
        databaseId: "12345678-1234-1234-1234-1234567890ab",
        customDomains: parseCustomDomains("https://home.example.com/, nav.example.com"),
        replaceRoutes: true,
      },
    );

    expect(resolvedProdOverride.name).toBe("my-beacon");
    expect(resolvedProdOverride.main).toBe("../apps/server/src/worker.ts");
    expect(resolvedProdOverride.assets.directory).toBe("../apps/web/dist");
    expect(resolvedProdOverride.d1_databases[0]).toEqual({
      binding: "DB",
      database_name: "my-beacon-db",
      database_id: "12345678-1234-1234-1234-1234567890ab",
      migrations_dir: "../packages/db/migrations",
    });
    expect(resolvedProdOverride.route).toBeUndefined();
    expect(resolvedProdOverride.routes).toEqual([
      { pattern: "home.example.com", custom_domain: true },
      { pattern: "nav.example.com", custom_domain: true },
    ]);

    // Preview clears BOTH singular `route` AND plural `routes` (and env.*.route/routes),
    // and resets `workers_dev: false` when preview has no custom domain!
    const resolvedPreview = buildResolvedWranglerConfig(
      baseWithSingularAndPluralRoutes,
      {
        repoRoot: "/repo",
        configDir: "/repo/.wrangler",
        workerName: "beacon-preview",
        databaseName: "beacon-preview",
        databaseId: PLACEHOLDER_D1_ID,
        customDomains: [],
        replaceRoutes: true,
        target: "preview",
      },
    );
    expect(resolvedPreview.route).toBeUndefined();
    expect(resolvedPreview.routes).toBeUndefined();
    expect(resolvedPreview.workers_dev).toBeUndefined();
    expect(resolvedPreview.env.production.route).toBeUndefined();
    expect(resolvedPreview.env.production.routes).toBeUndefined();

    // Production without custom-domain override preserves native normal `route` verbatim (no conversion to custom_domain: true!)
    const baseSingularZoneRoute = {
      ...BASE_WRANGLER_CFG,
      route: { pattern: "example.com/beacon/*", zone_name: "example.com" },
    };
    const resolvedProdNative = buildResolvedWranglerConfig(baseSingularZoneRoute, {
      repoRoot: "/repo",
      configDir: "/repo/.wrangler",
      workerName: "beacon",
      databaseName: "beacon",
      databaseId: "12345678-1234-1234-1234-1234567890ab",
      customDomains: [],
      replaceRoutes: false,
      target: "production",
    });
    expect(resolvedProdNative.route).toEqual({
      pattern: "example.com/beacon/*",
      zone_name: "example.com",
    });
    expect(resolvedProdNative.routes).toBeUndefined();
  });

  it("resolves Wrangler named environments (--env / CLOUDFLARE_ENV) without validating top-level DB against named-env migrations", async () => {
    const namedEnvCfg = {
      ...BASE_WRANGLER_CFG,
      vars: { AUTH_PEPPER: "top-level-config-pepper-1234567890" },
      d1_databases: [
        {
          binding: "DB",
          database_name: "beacon",
          database_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
          migrations_dir: "packages/db/migrations",
        },
      ],
      env: {
        staging: {
          d1_databases: [
            {
              binding: "DB",
              database_name: "beacon-staging",
              database_id: "22222222-3333-4444-5555-666666666666",
              migrations_dir: "packages/db/migrations",
            },
          ],
          route: "staging.example.com/*",
        },
        broken: {
          // Missing d1_databases (Wrangler does not inherit top-level d1_databases!)
          vars: {},
        },
      },
    };

    // 1) Selecting --env staging resolves env.staging's Worker (<name>-staging), D1, and route — NOT top-level!
    const selectedStaging = selectWranglerEnvironment(namedEnvCfg, "staging");
    expect(selectedStaging.configWorkerName).toBe("beacon-staging");
    expect(selectedStaging.configDatabaseName).toBe("beacon-staging");
    expect(selectedStaging.configDatabaseId).toBe(
      "22222222-3333-4444-5555-666666666666",
    );

    const resolvedStaging = resolveDeployTarget(
      { envName: "staging" },
      {
        // Top-level production env vars in .dev.vars MUST NOT bleed into --env staging!
        CLOUDFLARE_D1_DATABASE_ID: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        CLOUDFLARE_CUSTOM_DOMAIN: "home.example.com",
        CLOUDFLARE_DEPLOY_URL: "https://home.example.com",
      },
      namedEnvCfg,
    );
    expect(resolvedStaging).toEqual({
      target: "production",
      envName: "staging",
      workerName: "beacon-staging",
      databaseName: "beacon-staging",
      databaseId: "22222222-3333-4444-5555-666666666666",
      customDomains: [],
      inheritedRoutes: [
        {
          pattern: "staging.example.com/*",
          hostPattern: "staging.example.com",
          pathPart: "/*",
          hasWildcardHost: false,
        },
      ],
      replaceRoutes: false,
      explicitHealthUrl: "",
    });

    // 2) CLOUDFLARE_ENV environment variable is honored identically to --env
    const viaCfEnv = resolveDeployTarget(
      {},
      { CLOUDFLARE_ENV: "staging" },
      namedEnvCfg,
    );
    expect(viaCfEnv.envName).toBe("staging");
    expect(viaCfEnv.workerName).toBe("beacon-staging");
    expect(viaCfEnv.databaseName).toBe("beacon-staging");

    // 3) Missing env.<name> or missing DB binding in env.<name> fails fast before any remote call
    expect(() =>
      resolveDeployTarget({ envName: "nonexistent" }, {}, namedEnvCfg),
    ).toThrow(/is not defined in wrangler\.jsonc \(missing env\.nonexistent\)/);
    expect(() =>
      resolveDeployTarget({ envName: "broken" }, {}, namedEnvCfg),
    ).toThrow(/environment "env\.broken" is missing a D1 binding named DB/);

    // 4) Cross-wiring env.staging's database_id to production's database_id fails fast!
    const crossWiredStagingCfg = {
      ...namedEnvCfg,
      env: {
        ...namedEnvCfg.env,
        staging: {
          ...namedEnvCfg.env.staging,
          d1_databases: [
            {
              binding: "DB",
              database_name: "beacon-staging",
              database_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
              migrations_dir: "packages/db/migrations",
            },
          ],
        },
      },
    };
    expect(() =>
      resolveDeployTarget({ envName: "staging" }, {}, crossWiredStagingCfg),
    ).toThrow(/matches production D1 "beacon"/);

    // 5) buildResolvedWranglerConfig pins env.staging.name & env.staging.d1_databases without mutating top-level name/DB
    const builtNamed = buildResolvedWranglerConfig(namedEnvCfg, {
      repoRoot: "/repo",
      configDir: "/repo/.wrangler/cf-deploy-xyz",
      workerName: "beacon-staging",
      databaseName: "beacon-staging",
      databaseId: "22222222-3333-4444-5555-666666666666",
      customDomains: [],
      replaceRoutes: false,
      target: "production",
      envName: "staging",
    });
    expect(builtNamed.name).toBe("beacon");
    expect(builtNamed.d1_databases[0].database_name).toBe("beacon");
    expect(builtNamed.env.staging.name).toBe("beacon-staging");
    expect(builtNamed.env.staging.d1_databases[0]).toEqual({
      binding: "DB",
      database_name: "beacon-staging",
      database_id: "22222222-3333-4444-5555-666666666666",
      migrations_dir: "../../packages/db/migrations",
    });

    // 6) preflightAuthPepper does NOT inherit top-level vars.AUTH_PEPPER into named env.staging (vars is non-inheritable in Wrangler)
    await expect(
      preflightAuthPepper({
        apply: true,
        syncSecrets: false,
        workerName: "beacon-staging",
        envName: "staging",
        vars: {},
        baseConfig: namedEnvCfg,
        checkRemoteWorker: async () => ({
          workerExists: false,
          hasAuthPepper: false,
        }),
      }),
    ).rejects.toThrow(/does not exist yet \(initial deploy\)/);
  });

  it("isolates concurrent dry-run and live deploy Wrangler config files per invocation and cleans up", async () => {
    const fakeRepoRoot = mkdtempSync(
      path.join(os.tmpdir(), "beacon-cf-concurrent-"),
    );
    try {
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let markFirstReady!: () => void;
      const firstReady = new Promise<void>((resolve) => {
        markFirstReady = resolve;
      });

      const [resProd, resPreview] = await Promise.all([
        withTemporaryWranglerConfig(
          {
            ...BASE_WRANGLER_CFG,
            route: "prod.example.com/*",
          },
          {
            repoRoot: fakeRepoRoot,
            workerName: "beacon",
            databaseName: "beacon",
            databaseId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            customDomains: [],
            replaceRoutes: false,
            target: "production",
          },
          async (prodPath: string) => {
            markFirstReady();
            await firstGate;
            const parsed = JSON.parse(readFileSync(prodPath, "utf8"));
            if (process.platform !== "win32") {
              expect(statSync(prodPath).mode & 0o777).toBe(0o600);
            }
            return { path: prodPath, parsed };
          },
        ),
        (async () => {
          await firstReady;
          return withTemporaryWranglerConfig(
            {
              ...BASE_WRANGLER_CFG,
              route: "prod.example.com/*",
            },
            {
              repoRoot: fakeRepoRoot,
              workerName: "beacon-preview",
              databaseName: "beacon-preview",
              databaseId: PLACEHOLDER_D1_ID,
              customDomains: [],
              replaceRoutes: true,
              target: "preview",
            },
            async (previewPath: string) => {
              const parsed = JSON.parse(readFileSync(previewPath, "utf8"));
              releaseFirst();
              return { path: previewPath, parsed };
            },
          );
        })(),
      ]);

      expect(resProd.path).not.toBe(resPreview.path);
      expect(resProd.parsed.name).toBe("beacon");
      expect(resProd.parsed.route).toBe("prod.example.com/*");
      expect(resProd.parsed.d1_databases[0].database_id).toBe(
        "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      );

      expect(resPreview.parsed.name).toBe("beacon-preview");
      expect(resPreview.parsed.route).toBeUndefined();
      expect(resPreview.parsed.d1_databases[0].database_id).toBe(
        PLACEHOLDER_D1_ID,
      );

      // Only owned per-run directories are removed; the shared parent stays put
      expect(existsSync(resProd.path)).toBe(false);
      expect(existsSync(resPreview.path)).toBe(false);
      expect(readdirSync(path.join(fakeRepoRoot, ".wrangler"))).toEqual([]);
    } finally {
      rmSync(fakeRepoRoot, { recursive: true, force: true });
    }
  });

  it("rejects missing, too-short, or example-placeholder AUTH_PEPPER values", () => {
    expect(isPlaceholderAuthPepper("change-me-to-a-long-random-secret")).toBe(true);
    expect(isPlaceholderAuthPepper("your-long-random-secret")).toBe(true);
    expect(isPlaceholderAuthPepper("9f8e7d6c5b4a39281726354433221100")).toBe(false);

    expect(() => validateAuthPepper("", { required: true })).toThrow(
      /Missing required AUTH_PEPPER/,
    );
    expect(() =>
      collectSecretsToSync({ AUTH_PEPPER: "   " }, { requireAuthPepper: true }),
    ).toThrow(/Missing required AUTH_PEPPER/);
    expect(() => collectSecretsToSync({ AUTH_PEPPER: "too-short" })).toThrow(
      /AUTH_PEPPER is too short/,
    );
    expect(() =>
      collectSecretsToSync(
        { AUTH_PEPPER: "change-me-to-a-long-random-secret" },
        { requireAuthPepper: true },
      ),
    ).toThrow(/example placeholder/);

    expect(
      collectSecretsToSync(
        {
          AUTH_PEPPER: "a-very-long-random-pepper-secret",
          CAIYUN_WEATHER_TOKEN: "  ",
          OPENWEATHER_API_KEY: "ow-key-123",
          ALLOWED_ORIGINS: "https://nav.example.com",
        },
        { requireAuthPepper: true },
      ),
    ).toEqual([
      ["AUTH_PEPPER", "a-very-long-random-pepper-secret"],
      ["OPENWEATHER_API_KEY", "ow-key-123"],
      ["ALLOWED_ORIGINS", "https://nav.example.com"],
    ]);
  });

  it("writes 0600 JSON secrets files preserving literal $ and guarantees cleanup", async () => {
    const secrets: [string, string][] = [
      ["AUTH_PEPPER", "pepper-with-$LITERAL-${DOLLAR}-12345"],
      ["OPENWEATHER_API_KEY", "ow-abc"],
    ];
    expect(JSON.parse(buildSecretsFileJson(secrets))).toEqual({
      AUTH_PEPPER: "pepper-with-$LITERAL-${DOLLAR}-12345",
      OPENWEATHER_API_KEY: "ow-abc",
    });

    let capturedPath = "";
    await withTemporarySecretsFile(secrets, async (filePath: string) => {
      capturedPath = filePath;
      expect(existsSync(filePath)).toBe(true);
      if (process.platform !== "win32") {
        expect(statSync(filePath).mode & 0o777).toBe(0o600);
      }
      expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual({
        AUTH_PEPPER: "pepper-with-$LITERAL-${DOLLAR}-12345",
        OPENWEATHER_API_KEY: "ow-abc",
      });
    });
    expect(existsSync(capturedPath)).toBe(false);

    let errPath = "";
    await expect(
      withTemporarySecretsFile(secrets, async (filePath: string) => {
        errPath = filePath;
        throw new Error("simulated deploy failure");
      }),
    ).rejects.toThrow(/simulated deploy failure/);
    expect(existsSync(errPath)).toBe(false);
  });

  it("confirms the workspace-locked Wrangler CLI supports deploy --secrets-file", () => {
    const { cmd, prefixArgs } = resolveWranglerCommand(REPO_ROOT);
    expect(cmd).toMatch(/wrangler/);
    const helpRes = spawnSync(cmd, [...prefixArgs, "deploy", "--help"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).toContain("--secrets-file");
  });

  it("preflights AUTH_PEPPER before any remote D1 or Worker write and auto-syncs on initial deploy when AUTH_PEPPER is provided", async () => {
    const checkNeverCalled = vi.fn();

    await expect(
      preflightAuthPepper({
        apply: true,
        syncSecrets: true,
        workerName: "beacon-test",
        vars: {},
        baseConfig: {},
        checkRemoteWorker: checkNeverCalled,
      }),
    ).rejects.toThrow(/Missing required AUTH_PEPPER/);
    expect(checkNeverCalled).not.toHaveBeenCalled();

    // Initial deploy without AUTH_PEPPER in env/.dev.vars fails fast
    await expect(
      preflightAuthPepper({
        apply: true,
        syncSecrets: false,
        workerName: "beacon-new",
        vars: {},
        baseConfig: {},
        checkRemoteWorker: async () => ({
          workerExists: false,
          hasAuthPepper: false,
        }),
      }),
    ).rejects.toThrow(/does not exist yet \(initial deploy\)/);

    // Initial deploy with placeholder AUTH_PEPPER in .dev.vars fails fast
    await expect(
      preflightAuthPepper({
        apply: true,
        syncSecrets: false,
        workerName: "beacon-new",
        vars: { AUTH_PEPPER: "change-me-to-a-long-random-secret" },
        baseConfig: {},
        checkRemoteWorker: async () => ({
          workerExists: false,
          hasAuthPepper: false,
        }),
      }),
    ).rejects.toThrow(/example placeholder/);

    // Existing Worker missing AUTH_PEPPER without local AUTH_PEPPER fails fast
    await expect(
      preflightAuthPepper({
        apply: true,
        syncSecrets: false,
        workerName: "beacon-misconfigured",
        vars: {},
        baseConfig: {},
        checkRemoteWorker: async () => ({
          workerExists: true,
          hasAuthPepper: false,
        }),
      }),
    ).rejects.toThrow(/does not have secret AUTH_PEPPER configured/);

    // Default `pnpm deploy` (syncSecrets: false) on initial deploy WITH valid AUTH_PEPPER auto-enables --secrets-file sync!
    const defaultInitialOk = await preflightAuthPepper({
      apply: true,
      syncSecrets: false,
      workerName: "beacon-new-default",
      vars: {
        AUTH_PEPPER: "9f8e7d6c5b4a39281726354433221100",
        OPENWEATHER_API_KEY: "ow-initial-123",
      },
      baseConfig: {},
      checkRemoteWorker: async () => ({
        workerExists: false,
        hasAuthPepper: false,
      }),
    });
    expect(defaultInitialOk.workerExists).toBe(false);
    expect(defaultInitialOk.shouldSyncSecrets).toBe(true);
    expect(defaultInitialOk.autoEnabledSync).toBe(true);
    expect(defaultInitialOk.secretsToSync).toEqual([
      ["AUTH_PEPPER", "9f8e7d6c5b4a39281726354433221100"],
      ["OPENWEATHER_API_KEY", "ow-initial-123"],
    ]);

    // Upgrade deploy (remote Worker already has AUTH_PEPPER) with syncSecrets: false preserves remote secret untouched
    const existingOk = await preflightAuthPepper({
      apply: true,
      syncSecrets: false,
      workerName: "beacon-prod",
      vars: { AUTH_PEPPER: "change-me-to-a-long-random-secret" },
      baseConfig: {},
      checkRemoteWorker: async () => ({
        workerExists: true,
        hasAuthPepper: true,
      }),
    });
    expect(existingOk.workerExists).toBe(true);
    expect(existingOk.remoteHasAuthPepper).toBe(true);
    expect(existingOk.shouldSyncSecrets).toBe(false);
    expect(existingOk.secretsToSync).toEqual([]);

    // Explicit --sync-secrets always syncs
    const initialOk = await preflightAuthPepper({
      apply: true,
      syncSecrets: true,
      workerName: "beacon-new",
      vars: { AUTH_PEPPER: "9f8e7d6c5b4a39281726354433221100" },
      baseConfig: {},
      checkRemoteWorker: async () => ({
        workerExists: false,
        hasAuthPepper: false,
      }),
    });
    expect(initialOk.workerExists).toBe(false);
    expect(initialOk.shouldSyncSecrets).toBe(true);
    expect(initialOk.secretsToSync).toEqual([
      ["AUTH_PEPPER", "9f8e7d6c5b4a39281726354433221100"],
    ]);
  });

  it("resolves and verifies mandatory post-deploy /api/health URLs", async () => {
    expect(
      resolveDeployedHealthUrl({
        explicitUrl: "https://nav.example.com/",
      }),
    ).toBe("https://nav.example.com/api/health");

    expect(
      resolveDeployedHealthUrl({
        deployOutput:
          "\x1b[32mDeployed beacon-tmp triggers (0.52 sec)\x1b[0m\n  https://beacon-tmp.acct.workers.dev\n",
      }),
    ).toBe("https://beacon-tmp.acct.workers.dev/api/health");

    expect(
      resolveDeployedHealthUrl({
        deployOutput: "Deployed beacon triggers\n  home.example.org (custom domain)\n",
      }),
    ).toBe("https://home.example.org/api/health");

    expect(
      resolveDeployedHealthUrl({
        deployOutput: "Deployed beacon triggers\n  nav.example.org/* (zone name: example.org)\n",
      }),
    ).toBe("https://nav.example.org/api/health");

    expect(() =>
      resolveDeployedHealthUrl({
        deployOutput: "Deployed beacon triggers\n  *.example.org/* (zone name: example.org)\n",
      }),
    ).toThrow(/Mandatory post-deploy \/api\/health check could not determine/);

    expect(() => resolveDeployedHealthUrl({ deployOutput: "Uploaded only" })).toThrow(
      /Mandatory post-deploy \/api\/health check could not determine/,
    );

    let calls = 0;
    const mockFetch = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response('{"error":"edge warming"}', { status: 503 });
      }
      return new Response('{"status":"ok","schemaVersion":0}', { status: 200 });
    });

    const ok = await verifyDeployedHealth("https://beacon-tmp.acct.workers.dev/api/health", {
      fetchImpl: mockFetch as unknown as typeof fetch,
      maxAttempts: 3,
      retryDelayMs: 1,
      sleepImpl: async () => {},
    });
    expect(ok.attempts).toBe(2);
    expect(ok.body).toEqual({ status: "ok", schemaVersion: 0 });

    const brokenFetch = vi.fn(async () =>
      new Response('{"error":"Server misconfigured"}', { status: 500 }),
    );
    await expect(
      verifyDeployedHealth("https://beacon-tmp.acct.workers.dev/api/health", {
        fetchImpl: brokenFetch as unknown as typeof fetch,
        maxAttempts: 2,
        retryDelayMs: 1,
        sleepImpl: async () => {},
      }),
    ).rejects.toThrow(/Mandatory post-deploy health check failed after 2 attempts/);
  });

  it("defaults CLI to dry-run unless --apply is explicitly passed", () => {
    expect(parseDeployArgs([])).toMatchObject({
      dryRun: true,
      apply: false,
    });

    expect(
      parseDeployArgs([
        "--target",
        "preview",
        "--apply",
        "--skip-build-if-present",
        "--create-db",
        "--sync-secrets",
        "--worker-name",
        "beacon-stage",
        "--database-name",
        "beacon-stage-db",
        "--health-url",
        "https://nav-stage.example.com",
        "--env",
        "staging",
      ]),
    ).toMatchObject({
      dryRun: false,
      apply: true,
      target: "preview",
      skipBuildIfPresent: true,
      createDb: true,
      syncSecrets: true,
      workerName: "beacon-stage",
      databaseName: "beacon-stage-db",
      healthUrl: "https://nav-stage.example.com",
      envName: "staging",
    });

    expect(() => parseDeployArgs(["--dry-run", "--apply"])).toThrow(
      /Cannot combine --dry-run and --apply/,
    );
    expect(() => parseDeployArgs(["--bogus"])).toThrow(/Unknown option/);
  });

  it("keeps Deploy-to-Cloudflare buttons pointed at upstream, workflow paired by target_env, and health check mandatory", () => {
    for (const rel of ["README.md", "docs/cloudflare-deploy.md"]) {
      const content = readFileSync(path.join(REPO_ROOT, rel), "utf8");
      const matches = [
        ...content.matchAll(
          /https:\/\/deploy\.workers\.cloudflare\.com\/\?url=[^\s)]+/g,
        ),
      ].map((m) => m[0]);
      expect(matches.length, `${rel} deploy button`).toBeGreaterThan(0);
      for (const url of matches) {
        expect(url).toBe(UPSTREAM_DEPLOY_BUTTON_URL);
      }
    }

    const workflow = readFileSync(
      path.join(REPO_ROOT, ".github", "workflows", "deploy-cloudflare.yml"),
      "utf8",
    );
    expect(workflow).toMatch(/target_env:\s*\n(?:\s+.*\n)*?\s+default:\s*preview/);
    expect(workflow).toMatch(/dry_run:\s*\n(?:\s+.*\n)*?\s+default:\s*true/);
    expect(workflow).not.toContain("inputs.d1_database_name");
    expect(workflow).not.toContain("inputs.worker_name");
    expect(workflow).toContain("CLOUDFLARE_PREVIEW_D1_DATABASE_ID");
    expect(workflow).toContain("TRIMMED_PEPPER");
    expect(workflow).toContain("--apply");
    expect(workflow).not.toContain("&& vars.CLOUDFLARE_DEPLOY_URL != ''");
  });

  it("resolves workspace wrangler and merges Cloudflare env fallbacks safely", () => {
    const resolved = resolveWranglerCommand(REPO_ROOT);
    expect(resolved.cmd).toMatch(/wrangler/);

    const env = buildCloudflareEnv(
      { CLOUDFLARE_API_TOKEN: "from-ci" },
      { CLOUDFLARE_API_TOKEN: "from-file", CLOUDFLARE_ACCOUNT_ID: "acc-123" },
    );
    expect(env.CLOUDFLARE_API_TOKEN).toBe("from-ci");
    expect(env.CLOUDFLARE_ACCOUNT_ID).toBe("acc-123");
  });
});
