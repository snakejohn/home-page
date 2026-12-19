/**
 * Task 18.2 — workerd smoke (design §9.3).
 * Runs only under vitest.workerd.config.ts (@cloudflare/vitest-pool-workers).
 *
 * Captures Workers-only failures: env.DB binding, accidental db.transaction(),
 * WebCrypto/PBKDF2 auth path, and D1 batch writes.
 */

import { drizzle } from "drizzle-orm/d1";
import {
  createExecutionContext,
  env,
  SELF,
  waitOnExecutionContext,
} from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

import * as schema from "@beacon/db";
import type { DrizzleDB } from "@beacon/db";
import { seed } from "@beacon/db/seed";
import { SESSION_COOKIE_NAME } from "./lib/session";
import worker from "./worker";

const HOST = "localhost";
const ORIGIN = `http://${HOST}`;
const VALID_PASSWORD = "workerd-smoke-password-ok";

const JSON_HEADERS = {
  Host: HOST,
  Origin: ORIGIN,
  "Content-Type": "application/json",
} as const;

function getSetCookie(res: Response): string | null {
  const anyHeaders = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof anyHeaders.getSetCookie === "function") {
    const list = anyHeaders.getSetCookie();
    const hit = list.find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`));
    return hit ?? list[0] ?? null;
  }
  return res.headers.get("set-cookie");
}

function extractSessionToken(setCookie: string | null): string | undefined {
  if (!setCookie) return undefined;
  const m = setCookie.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
  return m?.[1] && m[1].length > 0 ? m[1] : undefined;
}

function authHeaders(token: string): Record<string, string> {
  return {
    ...JSON_HEADERS,
    Cookie: `${SESSION_COOKIE_NAME}=${token}`,
  };
}

describe("workerd smoke (task 18)", () => {
  beforeAll(async () => {
    // Schema applied by apply-d1-migrations setupFile (wrangler d1 path).
    // Seed via shared helper — uses db.batch only (no transaction / migrate).
    const db = drizzle(env.DB as Parameters<typeof drizzle>[0], {
      schema,
    }) as unknown as DrizzleDB;
    await seed(db);
  });

  it("env.DB and AUTH_PEPPER bindings are present", () => {
    expect(env.DB).toBeDefined();
    expect(typeof env.DB.prepare).toBe("function");
    expect(env.AUTH_PEPPER).toBeTruthy();
    expect(env.AUTH_PEPPER.length).toBeGreaterThan(8);
  });

  it("GET /api/health via worker.fetch", async () => {
    const req = new Request(`${ORIGIN}/api/health`, {
      method: "GET",
      headers: { Host: HOST },
    });
    const ctx = createExecutionContext();
    const res = await worker.fetch(req, env, ctx);
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      schemaVersion: number | string;
    };
    expect(body.status).toBe("ok");
    expect(body.schemaVersion).toBe(1);
  });

  it("GET /api/bootstrap via SELF", async () => {
    const res = await SELF.fetch(`${ORIGIN}/api/bootstrap`, {
      method: "GET",
      headers: { Host: HOST },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      initialized: boolean;
      pages: unknown[];
      engines: unknown[];
    };
    // Seeded home page/engines; password not set yet.
    expect(body.initialized).toBe(false);
    expect(Array.isArray(body.pages)).toBe(true);
    expect(body.pages.length).toBeGreaterThan(0);
    expect(Array.isArray(body.engines)).toBe(true);
    expect(body.engines.length).toBeGreaterThan(0);
  });

  it("write path + reorder uses D1 batch (setup -> page -> reorder)", async () => {
    // Setup password (PBKDF2 WebCrypto path on workerd).
    const setupRes = await SELF.fetch(`${ORIGIN}/api/auth/setup`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ password: VALID_PASSWORD, visitor_mode: true }),
    });
    expect(setupRes.status).toBe(200);

    const loginRes = await SELF.fetch(`${ORIGIN}/api/auth/login`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ password: VALID_PASSWORD }),
    });
    expect(loginRes.status).toBe(200);
    const token = extractSessionToken(getSetCookie(loginRes));
    expect(token).toBeTruthy();
    const headers = authHeaders(token!);

    // Create page (write) — exercises auth + D1 insert.
    const pageRes = await SELF.fetch(`${ORIGIN}/api/pages`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "WorkerdSmoke",
        slug: "workerd-smoke",
        isPrivate: false,
      }),
    });
    expect(pageRes.status).toBe(201);
    const page = (await pageRes.json()) as { id: number; position: number };
    expect(page.id).toBeGreaterThan(0);

    // Group + two links for reorder.
    const groupRes = await SELF.fetch(`${ORIGIN}/api/groups`, {
      method: "POST",
      headers,
      body: JSON.stringify({ pageId: page.id, name: "G1" }),
    });
    expect(groupRes.status).toBe(201);
    const group = (await groupRes.json()) as { id: number };

    const links: { id: number; position: number; rarity?: string | null }[] = [];
    for (const [idx, title] of ["A", "B"].entries()) {
      const linkRes = await SELF.fetch(`${ORIGIN}/api/links`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          groupId: group.id,
          title,
          url: `https://example.com/${title.toLowerCase()}`,
          ...(idx === 0 ? { rarity: "SSR" } : {}),
        }),
      });
      expect(linkRes.status).toBe(201);
      links.push((await linkRes.json()) as { id: number; position: number; rarity?: string | null });
    }
    expect(links[0]?.rarity).toBe("SSR");

    // Reorder links reverse — must use db.batch on D1 (no transaction).
    const reorderRes = await SELF.fetch(`${ORIGIN}/api/reorder`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        kind: "links",
        items: [
          { id: links[0]!.id, position: links[1]!.position },
          { id: links[1]!.id, position: links[0]!.position },
        ],
      }),
    });
    expect(reorderRes.status).toBe(200);
    expect(await reorderRes.json()).toEqual({ updated: 2 });

    // The count alone cannot prove D1 persisted both updates.
    const refreshed = await SELF.fetch(`${ORIGIN}/api/bootstrap`, { headers });
    expect(refreshed.status).toBe(200);
    const body = (await refreshed.json()) as {
      links: { id: number; groupId: number; position: number; rarity?: string | null }[];
    };
    expect(body.links.filter(link => link.groupId === group.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: links[0]!.id, position: links[1]!.position, rarity: "SSR" }),
        expect.objectContaining({ id: links[1]!.id, position: links[0]!.position }),
      ]),
    );
  });

  it("fails closed when AUTH_PEPPER is empty and forwards non-API paths to ASSETS", async () => {
    const apiReq = new Request(`${ORIGIN}/api/health`, {
      method: "GET",
      headers: { Host: HOST },
    });
    const ctx1 = createExecutionContext();
    const apiRes = await worker.fetch(apiReq, { ...env, AUTH_PEPPER: "" }, ctx1);
    await waitOnExecutionContext(ctx1);
    expect(apiRes.status).toBe(500);

    let assetHit = false;
    const pageReq = new Request(`${ORIGIN}/p/home`, { method: "GET" });
    const ctx2 = createExecutionContext();
    const pageRes = await worker.fetch(
      pageReq,
      {
        ...env,
        ASSETS: {
          async fetch() {
            assetHit = true;
            return new Response("<html>ok</html>", {
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8" },
            });
          },
        },
      },
      ctx2,
    );
    await waitOnExecutionContext(ctx2);
    expect(assetHit).toBe(true);
    expect(pageRes.status).toBe(200);
  });
});
