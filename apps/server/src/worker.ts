/**
 * Cloudflare Workers entry — design §3.2.
 * Injects drizzle-orm/d1 from env.DB; static assets via wrangler assets config.
 * Must NEVER import the programmatic Node migrator module
 * (CF migrations: wrangler d1 migrations apply only).
 */

import { drizzle } from "drizzle-orm/d1";

import * as schema from "@beacon/db";
import type { DrizzleDB } from "@beacon/db";

import { createApp } from "./app";

/**
 * Worker bindings from wrangler.jsonc.
 * AUTH_PEPPER is a secret (`wrangler secret put AUTH_PEPPER` / .dev.vars).
 * Local ambient D1 shape avoids a hard dep on @cloudflare/workers-types.
 */
export interface CloudflareAssetsBinding {
  fetch(input: Request | URL | string, init?: RequestInit): Promise<Response>;
}

export interface Env {
  DB: CloudflareD1Database;
  ASSETS?: CloudflareAssetsBinding;
  AUTH_PEPPER: string;
  ALLOWED_ORIGINS?: string;
  COOKIE_SECURE?: string;
  CAIYUN_WEATHER_TOKEN?: string;
  OPENWEATHER_API_KEY?: string;
}

/** Subset of the Workers D1 API used by drizzle-orm/d1. */
export interface CloudflareD1Database {
  prepare(query: string): CloudflareD1PreparedStatement;
  batch<T extends CloudflareD1PreparedStatement>(
    statements: T[]
  ): Promise<unknown[]>;
  exec(query: string): Promise<unknown>;
}

export interface CloudflareD1PreparedStatement {
  bind(...values: unknown[]): CloudflareD1PreparedStatement;
  first<T = unknown>(colName?: string): Promise<T | null>;
  run(): Promise<unknown>;
  all(): Promise<unknown>;
  raw(): Promise<unknown>;
}

export interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

function parseAllowedOrigins(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const list = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length > 0 ? list : undefined;
}

function resolveCookieSecure(
  raw: string | undefined,
  requestUrl: string,
): boolean {
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  try {
    return new URL(requestUrl).protocol === "https:";
  } catch {
    return true;
  }
}

export default {
  async fetch(
    req: Request,
    env: Env,
    ctx: WorkerExecutionContext
  ): Promise<Response> {
    // ctx reserved for waitUntil-style work; keep signature design-aligned.
    void ctx;

    // Non-API routes fall through to Static Assets when invoked via Worker.
    let pathname = "/";
    try {
      pathname = new URL(req.url).pathname;
    } catch {
      pathname = "/";
    }
    if (!pathname.startsWith("/api/") && env.ASSETS) {
      return env.ASSETS.fetch(req);
    }

    // Fail closed when pepper missing/empty (parity with node.ts; R4/R8).
    if (!env.AUTH_PEPPER || env.AUTH_PEPPER.length === 0) {
      return new Response(
        JSON.stringify({
          error: "Server misconfigured",
          code: "INTERNAL_ERROR",
        }),
        {
          status: 500,
          headers: { "content-type": "application/json; charset=utf-8" },
        },
      );
    }

    const db = drizzle(env.DB as Parameters<typeof drizzle>[0], {
      schema,
    }) as unknown as DrizzleDB;
    const app = createApp({
      db,
      authPepper: env.AUTH_PEPPER,
      caiyunToken: env.CAIYUN_WEATHER_TOKEN,
      openWeatherKey: env.OPENWEATHER_API_KEY,
      cookieSecure: resolveCookieSecure(env.COOKIE_SECURE, req.url),
      trustForwarded: true,
      allowedOrigins: parseAllowedOrigins(env.ALLOWED_ORIGINS),
    });
    // Hono accepts optional env/executionCtx; cast keeps Worker-local ctx type isolated.
    return app.fetch(req, env, ctx as never);
  },
};
