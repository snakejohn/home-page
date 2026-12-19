/**
 * Upload AUTH_PEPPER from `.dev.vars` as a Worker secret.
 *
 * `wrangler secret put` reads the value from stdin, so this pipes it in rather
 * than putting it on a command line. The value is never printed — only its
 * length, so a truncated or CRLF-polluted pepper is still detectable.
 */

import { spawn } from "node:child_process";

import { validateAuthPepper } from "./cf-deploy.mjs";
import {
  REPO_ROOT,
  buildCloudflareEnv,
  loadOptionalDevVars,
  resolveWranglerCommand,
} from "./cf-wrangler.mjs";

const devVars = loadOptionalDevVars(REPO_ROOT);
const env = { ...buildCloudflareEnv(process.env, devVars), CI: "1" };
const rawPepper = process.env.AUTH_PEPPER ?? devVars.AUTH_PEPPER ?? "";

if (!env.CLOUDFLARE_API_TOKEN) {
  console.error("ERROR: CLOUDFLARE_API_TOKEN missing from environment and .dev.vars");
  process.exit(1);
}
let pepper;
try {
  pepper = validateAuthPepper(rawPepper, { required: true });
} catch (err) {
  console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
console.log(`AUTH_PEPPER length ${pepper.length} - uploading as a Worker secret`);

const { cmd, prefixArgs } = resolveWranglerCommand(REPO_ROOT);
const extraArgs = process.argv.slice(2);
const child = spawn(
  cmd,
  [...prefixArgs, "secret", "put", "AUTH_PEPPER", ...extraArgs],
  {
    cwd: REPO_ROOT,
    stdio: ["pipe", "inherit", "inherit"],
    shell: process.platform === "win32",
    env,
  },
);

child.stdin.write(pepper);
child.stdin.end();

child.on("exit", (code) => process.exit(code ?? 0));
child.on("error", (err) => {
  console.error(`failed to start wrangler: ${err.message}`);
  process.exit(1);
});
