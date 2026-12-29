/**
 * hack.tez Auth API — Netlify Function v2 (delegated from api.mts)
 *
 * Routes (under /api/v1/auth):
 *   POST /api/v1/auth          — verify SIWE wallet signature, create Neon session, issue JWT
 *   POST /api/v1/auth/refresh  — roll JWT forward (90-day grace if expired)
 *   POST /api/v1/auth/logout   — revoke session in Neon (idempotent)
 */
import type { Context } from "@netlify/functions";
import { Redis } from "@upstash/redis";
import {
  getOwnedDomainsWithPrimary,
  newSessionId,
  parseChallenge,
  signJwt,
  validateChallenge,
  verifyJwt as verifyJwtCore,
  verifyTezosSignature,
  type Network,
} from "../../auth/index.js";
import {
  ensureAuthSessionsTable,
  hasJwtSecret,
  isSessionRevoked,
  JWT_KID,
  markSessionRevoked,
  SECRETS,
  sql,
} from "./wiki-db.mts";

const ALLOWED_ORIGINS = [
  "https://hacktez.com",
  "https://www.hacktez.com",
  "https://hack-tez.netlify.app",
  "http://localhost:5173",
  "http://localhost:8888",
];

function isAllowedOrigin(origin: string): boolean {
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  if (/^https:\/\/[a-z0-9-]+--hacktez\.netlify\.app$/.test(origin)) return true;
  return false;
}

function getCorsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("Origin") ?? "";
  const allowedOrigin = isAllowedOrigin(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Active-Domain",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function jsonResponse(
  req: Request,
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...getCorsHeaders(req),
      ...extraHeaders,
    },
  });
}

function errorResponse(
  req: Request,
  error: string,
  code: string,
  status: number,
  extraHeaders?: Record<string, string>,
): Response {
  return jsonResponse(req, { error, code }, status, extraHeaders);
}

function getNetwork(): Network {
  return (process.env.VITE_TEZOS_NETWORK ?? process.env.TEZOS_NETWORK) === "mainnet"
    ? "mainnet"
    : "ghostnet";
}

function getAuthDomain(): string {
  const explicit = process.env.AUTH_DOMAIN?.trim();
  if (explicit) return explicit;
  try {
    return new URL(process.env.VITE_SITE_URL || "https://hacktez.com").host;
  } catch {
    return "hacktez.com";
  }
}

function getClientIp(req: Request): string {
  const nf = req.headers.get("x-nf-client-connection-ip")?.trim();
  if (nf) return nf;
  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first) return first;
  }
  return "unknown";
}

// Rate limit: 10 requests per 5 min per IP (Redis when available, in-isolate fallback).
const AUTH_RATE_WINDOW_SEC = 5 * 60;
const AUTH_RATE_MAX = 10;
const LOCAL_RATE_LIMIT = new Map<string, { count: number; resetAt: number }>();

function getRedis(): Redis | null {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  return new Redis({ url, token });
}

async function checkAuthRateLimit(ip: string): Promise<{ allowed: boolean; retryAfterSec: number }> {
  const redis = getRedis();
  if (redis) {
    try {
      const key = `auth:rl:${ip}`;
      const count = await redis.incr(key);
      if (count === 1) {
        await redis.expire(key, AUTH_RATE_WINDOW_SEC);
      }
      if (count > AUTH_RATE_MAX) {
        const ttl = await redis.ttl(key);
        return { allowed: false, retryAfterSec: ttl > 0 ? ttl : AUTH_RATE_WINDOW_SEC };
      }
      return { allowed: true, retryAfterSec: 0 };
    } catch {
      // Fall through to in-isolate limiter on transient Redis error.
    }
  }
  const now = Date.now();
  const entry = LOCAL_RATE_LIMIT.get(ip);
  if (!entry || now > entry.resetAt) {
    LOCAL_RATE_LIMIT.set(ip, { count: 1, resetAt: now + AUTH_RATE_WINDOW_SEC * 1000 });
    return { allowed: true, retryAfterSec: 0 };
  }
  entry.count++;
  if (entry.count > AUTH_RATE_MAX) {
    return { allowed: false, retryAfterSec: Math.ceil((entry.resetAt - now) / 1000) };
  }
  return { allowed: true, retryAfterSec: 0 };
}

interface AuthRequestBody {
  address: string;
  publicKey: string;
  signature: string;
  message: string;
}

function isValidAuthBody(body: unknown): body is AuthRequestBody {
  if (typeof body !== "object" || body === null) return false;
  const b = body as Record<string, unknown>;
  return (
    typeof b.address === "string" &&
    typeof b.publicKey === "string" &&
    typeof b.signature === "string" &&
    typeof b.message === "string"
  );
}

async function handleAuth(req: Request): Promise<Response> {
  const ip = getClientIp(req);
  const limit = await checkAuthRateLimit(ip);
  if (!limit.allowed) {
    return errorResponse(req, "Too many authentication attempts", "RATE_LIMITED", 429, {
      "Retry-After": String(limit.retryAfterSec),
    });
  }

  if (!hasJwtSecret()) {
    return errorResponse(req, "Auth secret not configured", "SERVER_MISCONFIGURED", 500);
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return errorResponse(req, "Invalid JSON body", "INVALID_JSON", 400);
  }

  if (!isValidAuthBody(body)) {
    return errorResponse(
      req,
      "Missing required fields: address, publicKey, signature, message",
      "INVALID_BODY",
      400,
    );
  }

  const { address, publicKey, signature, message } = body;

  const challenge = parseChallenge(message);
  if (!challenge) {
    return errorResponse(req, "Malformed challenge message", "INVALID_CHALLENGE", 400);
  }
  if (challenge.address !== address) {
    return errorResponse(req, "Challenge address mismatch", "INVALID_CHALLENGE", 400);
  }

  const network = getNetwork();
  const validation = validateChallenge(challenge, {
    expectedDomain: getAuthDomain(),
    expectedNetwork: network,
  });
  if (!validation.ok) {
    return errorResponse(req, `Challenge invalid: ${validation.reason}`, "INVALID_CHALLENGE", 400);
  }

  let valid: boolean;
  try {
    valid = await verifyTezosSignature({ address, publicKey, signature, message });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error("[auth] Signature verification threw:", detail);
    return errorResponse(req, `Signature verification failed: ${detail}`, "SIG_VERIFY_ERROR", 400);
  }
  if (!valid) {
    return errorResponse(req, "Invalid signature", "INVALID_SIGNATURE", 401);
  }

  let domains: string[];
  let primary: string | null;
  try {
    ({ domains, primary } = await getOwnedDomainsWithPrimary(address, network));
  } catch {
    return errorResponse(req, "Failed to query domain ownership", "DOMAIN_LOOKUP_ERROR", 502);
  }

  const activeDomain = primary;
  const sid = newSessionId();
  const issued = await signJwt({
    secret: SECRETS[JWT_KID],
    kid: JWT_KID,
    claims: { sub: address, sid, domains, activeDomain, primary },
  });

  try {
    await ensureAuthSessionsTable();
    const ua = req.headers.get("User-Agent") ?? null;
    await sql`
      INSERT INTO auth_sessions (sid, address, v, kid, exp_at, ip, user_agent)
      VALUES (${sid}, ${address}, ${issued.claims.v}, ${JWT_KID}, to_timestamp(${issued.claims.exp}), ${ip === "unknown" ? null : ip}, ${ua})
    `;
  } catch (err) {
    console.error("[auth] Failed to record auth_sessions row:", err);
    return errorResponse(req, "Failed to create session", "SESSION_CREATE_ERROR", 500);
  }

  return jsonResponse(req, {
    token: issued.token,
    domains,
    activeDomain,
    primary,
    sid,
    expiresAt: issued.claims.exp,
  });
}

const REFRESH_GRACE_MS = 90 * 24 * 60 * 60 * 1000;

async function handleRefresh(req: Request): Promise<Response> {
  if (!hasJwtSecret()) {
    return errorResponse(req, "Auth secret not configured", "SERVER_MISCONFIGURED", 500);
  }

  const authHeader = req.headers.get("Authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    return errorResponse(req, "Missing bearer token", "AUTH_REQUIRED", 401);
  }
  const token = authHeader.slice(7);

  const result = await verifyJwtCore(token, {
    secrets: SECRETS,
    checkRevoked: isSessionRevoked,
    allowExpired: true,
  });
  if (!result.ok) {
    return errorResponse(req, "Token invalid", "AUTH_REQUIRED", 401);
  }
  const claims = result.claims;

  if (result.expired) {
    let row: { last_seen_at?: string | Date | null } | undefined;
    try {
      await ensureAuthSessionsTable();
      const rows = (await sql`
        SELECT last_seen_at FROM auth_sessions
        WHERE sid = ${claims.sid} AND revoked_at IS NULL
        LIMIT 1
      `) as Array<{ last_seen_at?: string | Date | null }>;
      row = rows[0];
    } catch {
      return errorResponse(req, "Session lookup failed", "SESSION_LOOKUP_ERROR", 502);
    }
    if (!row?.last_seen_at) {
      return errorResponse(req, "Session expired", "SESSION_EXPIRED", 401);
    }
    const lastSeenMs =
      row.last_seen_at instanceof Date
        ? row.last_seen_at.getTime()
        : Date.parse(String(row.last_seen_at));
    if (!Number.isFinite(lastSeenMs) || Date.now() - lastSeenMs > REFRESH_GRACE_MS) {
      return errorResponse(req, "Session expired", "SESSION_EXPIRED", 401);
    }
  }

  const network = getNetwork();
  let domains: string[];
  let primary: string | null;
  try {
    ({ domains, primary } = await getOwnedDomainsWithPrimary(claims.sub, network));
  } catch {
    return errorResponse(req, "Failed to verify domain ownership", "DOMAIN_LOOKUP_ERROR", 502);
  }

  const requested = req.headers.get("X-Active-Domain");
  const activeDomain =
    requested && domains.includes(requested)
      ? requested
      : claims.activeDomain && domains.includes(claims.activeDomain)
        ? claims.activeDomain
        : primary;

  const issued = await signJwt({
    secret: SECRETS[JWT_KID],
    kid: JWT_KID,
    claims: { sub: claims.sub, sid: claims.sid, domains, activeDomain, primary },
  });

  try {
    await sql`
      UPDATE auth_sessions
      SET exp_at = to_timestamp(${issued.claims.exp}), kid = ${JWT_KID}, last_seen_at = NOW()
      WHERE sid = ${claims.sid} AND revoked_at IS NULL
    `;
  } catch {
    // Non-fatal; the token is still valid by signature.
  }

  return jsonResponse(req, {
    token: issued.token,
    domains,
    activeDomain,
    primary,
    sid: claims.sid,
    expiresAt: issued.claims.exp,
  });
}

async function handleLogout(req: Request): Promise<Response> {
  const authHeader = req.headers.get("Authorization");
  if (!authHeader?.startsWith("Bearer ") || !hasJwtSecret()) {
    return jsonResponse(req, { ok: true });
  }
  const token = authHeader.slice(7);
  const result = await verifyJwtCore(token, {
    secrets: SECRETS,
    allowExpired: true,
  });
  if (!result.ok) {
    return jsonResponse(req, { ok: true });
  }
  try {
    await ensureAuthSessionsTable();
    await sql`
      UPDATE auth_sessions
      SET revoked_at = NOW(), revoked_by = ${result.claims.sub}, revoke_reason = 'user_logout'
      WHERE sid = ${result.claims.sid} AND revoked_at IS NULL
    `;
    markSessionRevoked(result.claims.sid);
  } catch {
    // Best-effort.
  }
  return jsonResponse(req, { ok: true });
}

function parseAction(req: Request, ctx: Context): string {
  const route = ctx.params?.route;
  if (typeof route === "string" && route.length > 0) {
    const parts = route.split("/").filter(Boolean);
    if (parts[0] === "auth") return parts.slice(1).join("/");
  }
  const pathname = new URL(req.url).pathname;
  const idx = pathname.indexOf("/api/v1/auth");
  if (idx !== -1) {
    return pathname
      .slice(idx + "/api/v1/auth".length)
      .split("/")
      .filter(Boolean)
      .join("/");
  }
  return "";
}

export default async function handler(req: Request, ctx: Context): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: { "Cache-Control": "no-store", ...getCorsHeaders(req) },
    });
  }

  if (req.method !== "POST") {
    return errorResponse(req, "Method not allowed", "METHOD_NOT_ALLOWED", 405);
  }

  const action = parseAction(req, ctx);
  if (action === "") return handleAuth(req);
  if (action === "refresh") return handleRefresh(req);
  if (action === "logout") return handleLogout(req);
  return errorResponse(req, "Not found", "NOT_FOUND", 404);
}
