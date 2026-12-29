import { neon } from "@neondatabase/serverless";
import { buildSecretMap, verifyJwt as verifyJwtCore } from "../../auth/index.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const JWT_SECRET = process.env.CHAT_JWT_SECRET ?? "";
export const JWT_KID = process.env.CHAT_JWT_KID ?? "v1";
const JWT_SECRET_PREV = process.env.CHAT_JWT_SECRET_PREV;
const JWT_KID_PREV = process.env.CHAT_JWT_KID_PREV;

export const sql = neon(DATABASE_URL);

export interface JwtPayload {
  address: string;
  sid: string;
  domains: string[];
  activeDomain: string | null;
}

export const SECRETS = buildSecretMap({
  currentKid: JWT_KID,
  currentSecret: JWT_SECRET,
  previousKid: JWT_KID_PREV,
  previousSecret: JWT_SECRET_PREV,
});

export function hasJwtSecret(): boolean {
  return Boolean(JWT_SECRET);
}

const REVOCATION_CACHE = new Map<string, { revoked: boolean; expiresAt: number }>();
const REVOCATION_TTL_MS = 60_000;

let authSessionsTablePromise: Promise<void> | null = null;

/** Ensure the auth_sessions table and indexes exist (runs once per isolate). */
export function ensureAuthSessionsTable(): Promise<void> {
  if (!authSessionsTablePromise) {
    authSessionsTablePromise = (async () => {
      await sql`
        CREATE TABLE IF NOT EXISTS auth_sessions (
          sid           TEXT PRIMARY KEY,
          address       TEXT NOT NULL,
          v             INTEGER NOT NULL,
          kid           TEXT NOT NULL,
          created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          exp_at        TIMESTAMPTZ NOT NULL,
          ip            TEXT,
          user_agent    TEXT,
          revoked_at    TIMESTAMPTZ,
          revoked_by    TEXT,
          revoke_reason TEXT
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS auth_sessions_address_idx ON auth_sessions (address)`;
      await sql`CREATE INDEX IF NOT EXISTS auth_sessions_exp_idx ON auth_sessions (exp_at)`;
      await sql`CREATE INDEX IF NOT EXISTS auth_sessions_active_idx ON auth_sessions (address) WHERE revoked_at IS NULL`;
    })().catch((err) => {
      authSessionsTablePromise = null;
      throw err;
    });
  }
  return authSessionsTablePromise;
}

export function markSessionRevoked(sid: string): void {
  REVOCATION_CACHE.set(sid, { revoked: true, expiresAt: Date.now() + REVOCATION_TTL_MS });
}

/** Check session revocation directly against Neon Postgres. Cached 60s per isolate. */
export async function isSessionRevoked(sid: string): Promise<boolean> {
  const now = Date.now();
  const cached = REVOCATION_CACHE.get(sid);
  if (cached && cached.expiresAt > now) return cached.revoked;
  try {
    await ensureAuthSessionsTable();
    const rows = (await sql`SELECT revoked_at FROM auth_sessions WHERE sid = ${sid} LIMIT 1`) as Array<{
      revoked_at: string | Date | null;
    }>;
    const row = rows[0];
    const revoked = !row || row.revoked_at !== null;
    REVOCATION_CACHE.set(sid, { revoked, expiresAt: now + REVOCATION_TTL_MS });
    return revoked;
  } catch {
    return true;
  }
}

export async function verifyJwt(req: Request): Promise<JwtPayload | null> {
  const auth = req.headers.get("authorization");
  if (!auth?.startsWith("Bearer ")) return null;
  const result = await verifyJwtCore(auth.slice(7), {
    secrets: SECRETS,
    checkRevoked: isSessionRevoked,
  });
  if (!result.ok) return null;
  const claims = result.claims;
  let activeDomain = claims.activeDomain;
  const override = req.headers.get("x-active-domain");
  if (override && claims.domains.includes(override)) activeDomain = override;
  return {
    address: claims.sub,
    sid: claims.sid,
    domains: claims.domains,
    activeDomain,
  };
}

/** Every caller guards activeDomain first; failing loudly beats silently
    attributing a record to the wrong domain if one ever forgets. */
export function getDomain(user: JwtPayload): string {
  if (!user.activeDomain) throw new Error("session has no active domain");
  return user.activeDomain;
}

const NETWORK = process.env.VITE_TEZOS_NETWORK ?? "ghostnet";
export function isAdmin(jwt: JwtPayload): boolean {
  const tld = NETWORK === "mainnet" ? "tez" : "gho";
  return jwt.domains.includes(`admin.hack.${tld}`);
}

export async function isModerator(domain: string): Promise<boolean> {
  const rows = await sql`SELECT 1 FROM wiki_moderators WHERE domain = ${domain}`;
  return rows.length > 0;
}

export async function isBanned(domain: string): Promise<boolean> {
  const rows = await sql`SELECT 1 FROM wiki_bans WHERE domain = ${domain} AND (expires_at IS NULL OR expires_at > NOW())`;
  return rows.length > 0;
}

export function slugify(text: string): string {
  return text.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 128);
}

export async function auditLog(action: string, target: string, actor: string, details?: unknown): Promise<void> {
  await sql`INSERT INTO wiki_audit_log (action, target, actor, details) VALUES (${action}, ${target}, ${actor}, ${details ? JSON.stringify(details) : null})`;
}
