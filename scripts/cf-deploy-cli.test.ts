import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { PLACEHOLDER_D1_ID } from "./cf-deploy.mjs";
import { REPO_ROOT } from "./cf-wrangler.mjs";

const PROD_ID = "11111111-2222-3333-4444-555555555555";
const STAGING_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const ACCOUNT_A = "a".repeat(32);
const ACCOUNT_B = "b".repeat(32);
const ACCOUNT_C = "c".repeat(32);

// Run the unmodified CLI entry point, not a reimplementation of main(). All
// Wrangler processes are replaced by this local recorder, and health fetches
// are stubbed in the child. No credentials or Cloudflare connection are needed.
const FAKE_WRANGLER = `
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const value = (flag) => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
const configPath = value("--config") || "wrangler.jsonc";
const config = JSON.parse(readFileSync(configPath, "utf8"));
const envName = value("--env") || process.env.CLOUDFLARE_ENV;
const selected = envName ? config.env?.[envName] : config;
// Pinned Wrangler auth prefers its selected config account over the env fallback.
const account = selected?.account_id || config.account_id || process.env.CLOUDFLARE_ACCOUNT_ID;
// Mirror Wrangler's legacy --name + --env suffix behaviour. Passing the
// already-resolved name with --env would accidentally inspect a different Worker.
const worker = value("--name")
  ? value("--name") + (envName ? "-" + envName : "")
  : selected?.name || config.name + (envName ? "-" + envName : "");
appendFileSync(process.env.FAKE_LOG, JSON.stringify({
  args, configPath, envName, account, worker, config,
}) + "\\n");
if (args[0] === "secret") {
  if (process.env.FAKE_MISSING_WORKER === "1") {
    console.error("Worker does not exist (10007)"); process.exit(1);
  }
  console.log('[{"name":"AUTH_PEPPER","type":"secret_text"}]');
} else if (args[0] === "d1" && args[1] === "list") {
  console.log(process.env.FAKE_D1_LIST);
} else if (args[0] === "d1" && args[1] === "create") {
  console.log(JSON.stringify({ database_id: process.env.FAKE_CREATED_ID }));
} else if (args[0] === "deploy") {
  console.log("https://" + worker + ".fixture.workers.dev");
} else if (!(args[0] === "d1" && args[1] === "migrations")) {
  throw new Error("Unexpected fake command: " + args.join(" "));
}
`;

type Call = {
  args: string[];
  configPath: string;
  envName?: string;
  account: string;
  worker: string;
  config: any;
};

function fixtureConfig(named = true, explicitName = true, account = ACCOUNT_B) {
  return {
    name: "beacon",
    account_id: ACCOUNT_A,
    main: "apps/server/src/worker.ts",
    d1_databases: [{ binding: "DB", database_name: "beacon", database_id: PROD_ID }],
    ...(named ? {
      env: {
        staging: {
          ...(explicitName ? { name: "beacon-stage" } : {}),
          ...(account ? { account_id: account } : {}),
          d1_databases: [{ binding: "DB", database_name: "beacon-staging", database_id: STAGING_ID }],
        },
      },
    } : {}),
  };
}

function configWithoutAccount() {
  const config = fixtureConfig();
  delete (config as any).account_id;
  delete (config.env!.staging as any).account_id;
  return config;
}

function runFixture({
  config = fixtureConfig(),
  args = ["--apply", "--env", "staging"],
  env = {},
  listed = [{ name: "beacon-staging", uuid: STAGING_ID }],
}: {
  config?: any;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  listed?: { name: string; uuid: string }[];
} = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "beacon-cf-cli-"));
  try {
    const scripts = path.join(root, "scripts");
    mkdirSync(scripts);
    for (const name of ["cf-deploy.mjs", "cf-wrangler.mjs", "cf-run.mjs"]) {
      copyFileSync(path.join(REPO_ROOT, "scripts", name), path.join(scripts, name));
    }
    const originalConfig = JSON.stringify(config);
    writeFileSync(path.join(root, "wrangler.jsonc"), originalConfig);
    const bin = path.join(root, "apps", "server", "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, "fake-wrangler.mjs"), FAKE_WRANGLER);
    if (process.platform === "win32") {
      writeFileSync(path.join(bin, "wrangler.cmd"), `@"${process.execPath}" "%~dp0fake-wrangler.mjs" %*\r\n`);
    } else {
      const executable = path.join(bin, "wrangler");
      writeFileSync(executable, `#!${process.execPath}\n${FAKE_WRANGLER}`);
      chmodSync(executable, 0o700);
    }
    const fetchStub = path.join(root, "health-stub.mjs");
    writeFileSync(fetchStub, `
      import { appendFileSync } from "node:fs";
      globalThis.fetch = async (url) => {
        const parsed = new URL(url);
        if (parsed.hostname !== process.env.FAKE_HEALTH_HOST || parsed.pathname !== "/api/health") {
          throw new Error("Unexpected health URL: " + url);
        }
        appendFileSync(process.env.FAKE_HEALTH_LOG, String(url) + "\\n");
        return new Response(JSON.stringify({ status: "ok", schemaVersion: 1 }), { status: 200 });
      };
    `);
    const logPath = path.join(root, "commands.jsonl");
    const healthLog = path.join(root, "health.jsonl");
    // Whitelist OS essentials rather than forwarding real Cloudflare credentials,
    // dev vars, NODE_OPTIONS, CI output files or deploy overrides into the fixture.
    const childEnv: NodeJS.ProcessEnv = {};
    for (const key of ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "ComSpec", "PATHEXT", "TEMP", "TMP"]) {
      if (process.env[key]) childEnv[key] = process.env[key];
    }
    const envName = args.includes("--env") ? args[args.indexOf("--env") + 1] : env.CLOUDFLARE_ENV;
    const worker = envName ? config.env[envName].name || `${config.name}-${envName}` : config.name;
    const result = spawnSync(process.execPath, ["--import", fetchStub, path.join(scripts, "cf-deploy.mjs"), "--skip-build", ...args], {
      cwd: root,
      encoding: "utf8",
      timeout: 15_000,
      env: {
        ...childEnv, CI: "1", HOME: root, USERPROFILE: root,
        FAKE_LOG: logPath, FAKE_HEALTH_LOG: healthLog,
        FAKE_HEALTH_HOST: `${worker}.fixture.workers.dev`,
        FAKE_D1_LIST: JSON.stringify(listed), FAKE_CREATED_ID: STAGING_ID,
        ...env,
      },
    });
    expect(result.error).toBeUndefined();
    expect(readFileSync(path.join(root, "wrangler.jsonc"), "utf8")).toBe(originalConfig);
    const calls: Call[] = existsSync(logPath)
      ? readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line))
      : [];
    // Every exit path removes the per-run config. The shared parent is left in
    // place so another process between mkdir and mkdtemp cannot lose it.
    const tempRoot = path.join(root, ".wrangler");
    if (existsSync(tempRoot)) expect(readdirSync(tempRoot)).toEqual([]);
    for (const call of calls) {
      if (call.args.includes("--config")) expect(existsSync(call.configPath)).toBe(false);
    }
    return { ...result, calls, checkedHealth: existsSync(healthLog) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function assertSharedContext(calls: Call[], account: string, worker: string, envName?: string) {
  expect(new Set(calls.map((call) => call.configPath)).size).toBe(1);
  for (const call of calls) {
    expect(call.args).toContain("--config");
    expect(call.account).toBe(account);
    expect(call.envName).toBe(envName);
    expect(call.worker).toBe(worker);
  }
  expect(calls[0].args).not.toContain("--name");
}

describe("cf-deploy CLI account/environment isolation", () => {
  it.each([
    { title: "top-level deployment", config: fixtureConfig(false), args: ["--apply"], account: ACCOUNT_A, worker: "beacon", named: undefined, dbName: "beacon", dbId: PROD_ID, env: {} },
    { title: "named environment in a different account", config: fixtureConfig(), args: ["--apply", "--env", "staging"], account: ACCOUNT_B, worker: "beacon-stage", named: "staging", dbName: "beacon-staging", dbId: STAGING_ID, env: {} },
    { title: "inherited account without double-suffixing the Worker", config: fixtureConfig(true, false, ""), args: ["--apply", "--env", "staging"], account: ACCOUNT_A, worker: "beacon-staging", named: "staging", dbName: "beacon-staging", dbId: STAGING_ID, env: {} },
    { title: "selected config account before ambient account", config: fixtureConfig(), args: ["--apply", "--env", "staging"], account: ACCOUNT_B, worker: "beacon-stage", named: "staging", dbName: "beacon-staging", dbId: STAGING_ID, env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT_C } },
    { title: "ambient account fallback without configured accounts", config: configWithoutAccount(), args: ["--apply", "--env", "staging"], account: ACCOUNT_C, worker: "beacon-stage", named: "staging", dbName: "beacon-staging", dbId: STAGING_ID, env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT_C } },
    { title: "CLOUDFLARE_ENV selection", config: fixtureConfig(), args: ["--apply"], account: ACCOUNT_B, worker: "beacon-stage", named: "staging", dbName: "beacon-staging", dbId: STAGING_ID, env: { CLOUDFLARE_ENV: "staging" } },
  ])("shares one config for all commands: $title", ({ config, args, env, account, worker, named, dbName, dbId }) => {
    const result = runFixture({ config, args, env, listed: [{ name: dbName, uuid: dbId }] });
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls.map((call) => call.args.slice(0, 2))).toEqual([
      ["secret", "list"], ["d1", "list"], ["d1", "migrations"], ["deploy", "--keep-vars"],
    ]);
    assertSharedContext(result.calls, account, worker, named);
    expect(result.checkedHealth).toBe(true);
  });

  it.each([false, true])("pins a discovered/created D1 ID before migration (create=%s)", (create) => {
    const config = fixtureConfig();
    config.env!.staging.d1_databases[0].database_id = PLACEHOLDER_D1_ID;
    const result = runFixture({ config, args: ["--apply", "--env", "staging", "--create-db"], listed: create ? [] : [{ name: "beacon-staging", uuid: STAGING_ID }] });
    expect(result.status, result.stderr).toBe(0);
    assertSharedContext(result.calls, ACCOUNT_B, "beacon-stage", "staging");
    expect(result.calls.some((call) => call.args[1] === "create")).toBe(create);
    for (const call of result.calls.filter((call) => call.args[1] === "migrations" || call.args[0] === "deploy")) {
      expect(call.config.env.staging.d1_databases[0].database_id).toBe(STAGING_ID);
      expect(call.config.d1_databases[0].database_id).toBe(PROD_ID);
    }
  });

  it("stops before writes and cleans the config on D1 identity mismatch", () => {
    const result = runFixture({ listed: [{ name: "wrong-database", uuid: STAGING_ID }] });
    expect(result.status).toBe(1);
    expect(result.calls.map((call) => call.args.slice(0, 2))).toEqual([["secret", "list"], ["d1", "list"]]);
    assertSharedContext(result.calls, ACCOUNT_B, "beacon-stage", "staging");
    expect(result.checkedHealth).toBe(false);
  });

  it("stops before D1 calls when the selected Worker's secret is missing", () => {
    const result = runFixture({ env: { FAKE_MISSING_WORKER: "1" } });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("no valid AUTH_PEPPER");
    expect(result.calls).toHaveLength(1);
    assertSharedContext(result.calls, ACCOUNT_B, "beacon-stage", "staging");
    expect(result.checkedHealth).toBe(false);
  });

  it("keeps the default dry-run local even with a named account", () => {
    const result = runFixture({ args: ["--env", "staging"] });
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0].args.slice(0, 2)).toEqual(["deploy", "--dry-run"]);
    assertSharedContext(result.calls, ACCOUNT_B, "beacon-stage", "staging");
    expect(result.checkedHealth).toBe(false);
  });
});
