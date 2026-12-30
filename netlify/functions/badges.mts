/**
 * hack.tez Badges API — Netlify Function v2 (delegated from api.mts)
 *
 * Public routes (all under /api/v1/badges):
 *   GET  /api/v1/badges                         — catalog (?event=slug)
 *   GET  /api/v1/badges/wallet/:address         — active awards for a wallet (Aleatory primary lookup)
 *   GET  /api/v1/badges/wallets?addresses=...   — batch lookup (up to 100 wallets)
 *   GET  /api/v1/badges/domain/:name            — primary-domain-scoped awards for a hack.tez name
 *   GET  /api/v1/badges/:slug/holders           — all active awards for a badge definition
 *   GET  /api/v1/badges/art/:key                — SVG emblem (:slug.svg) or uploaded Blob artwork
 *
 * Admin routes (require active admin.hack.<tld> JWT, all audited):
 *   GET    /api/v1/badges/admin/overview
 *   GET    /api/v1/badges/admin/resolve?input=<addrOrDomain>
 *   POST   /api/v1/badges/admin/definitions
 *   PATCH  /api/v1/badges/admin/definitions/:slug
 *   DELETE /api/v1/badges/admin/definitions/:slug
 *   POST   /api/v1/badges/admin/definitions/:slug/artwork
 *   DELETE /api/v1/badges/admin/definitions/:slug/artwork
 *   POST   /api/v1/badges/admin/awards
 *   PATCH  /api/v1/badges/admin/awards/:id
 *   POST   /api/v1/badges/admin/awards/:id/revoke
 *   POST   /api/v1/badges/admin/awards/:id/restore
 *   DELETE /api/v1/badges/admin/awards/:id
 */
import { randomBytes } from "node:crypto";
import { getStore } from "@netlify/blobs";
import type { Context } from "@netlify/functions";
import {
  buildBadgeSvg,
  isBadgeIconId,
  isValidBadgeSlug,
  isValidHexColor,
  isValidTezosAddress,
  sanitizeSafeHttpUrl,
  type BadgeIconId,
} from "../../src/types/badges.ts";
import {
  parseProfileFromData,
  resolvePrimary,
  type HackProfile,
} from "../../src/types/profile.ts";
import {
  badgeAudit,
  ensureBadgesTables,
  getBadgesForWallet,
  getBadgesForWalletsBulk,
  hasDatabaseUrl,
  listBadgeDefinitions,
  toAdminBadgeAward,
  toBadgeAward,
  toBadgeDefinition,
  type BadgeAwardJoinedRow,
  type BadgeDefinitionRow,
} from "./badges-db.mts";
import { isAdmin, sql, verifyJwt, type JwtPayload } from "./wiki-db.mts";

type TezosNetwork = "mainnet" | "ghostnet";

const NETWORKS: Record<TezosNetwork, { tld: "tez" | "gho"; domainsGraphql: string }> = {
  mainnet: { tld: "tez", domainsGraphql: "https://api.tezos.domains/graphql" },
  ghostnet: { tld: "gho", domainsGraphql: "https://ghostnet-api.tezos.domains/graphql" },
};

function getNetwork(): Network & { name: TezosNetwork } {
  const name = (process.env.VITE_TEZOS_NETWORK ?? "ghostnet") as TezosNetwork;
  return { name, ...(NETWORKS[name] ?? NETWORKS.ghostnet) };
}

type Network = { tld: "tez" | "gho"; domainsGraphql: string };

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Active-Domain",
};

function json(data: unknown, status = 200, extra?: HeadersInit): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...CORS_HEADERS,
      ...extra,
    },
  });
}

function err(message: string, code: string, status = 400): Response {
  return json({ error: message, code }, status, { "Cache-Control": "no-store" });
}

function cacheHeaders(cdnTtl = 60, browserTtl = 30, swr = 300): Record<string, string> {
  return {
    "Cache-Control": `public, max-age=${browserTtl}, stale-while-revalidate=${swr}`,
    "Netlify-CDN-Cache-Control": `public, max-age=${cdnTtl}, stale-while-revalidate=${swr}, durable`,
    "CDN-Cache-Control": `public, max-age=${cdnTtl}, stale-while-revalidate=${swr}`,
  };
}

const IMMUTABLE_HEADERS: Record<string, string> = {
  "Cache-Control": "public, max-age=31536000, immutable",
  "Netlify-CDN-Cache-Control": "public, max-age=31536000, durable",
  "CDN-Cache-Control": "public, max-age=31536000, durable",
};

const ART_STORE_NAME = "badge-art";
const ART_MAX_BYTES = 2 * 1024 * 1024;
const ART_ALLOWED_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/svg+xml",
]);

function badgeArtStore() {
  return getStore({ name: ART_STORE_NAME, consistency: "strong" });
}

function isAllowedImageMagic(header: Uint8Array, claimedType: string): boolean {
  if (header.length < 4) return false;
  if (claimedType === "image/jpeg") {
    return header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
  }
  if (claimedType === "image/png") {
    return header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47;
  }
  if (claimedType === "image/gif") {
    return header[0] === 0x47 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x38;
  }
  if (claimedType === "image/webp") {
    return (
      header[0] === 0x52 &&
      header[1] === 0x49 &&
      header[2] === 0x46 &&
      header[3] === 0x46 &&
      header.length >= 12 &&
      header[8] === 0x57 &&
      header[9] === 0x45 &&
      header[10] === 0x42 &&
      header[11] === 0x50
    );
  }
  if (claimedType === "image/svg+xml") {
    return (
      header[0] === 0x3c ||
      (header[0] === 0xef && header[1] === 0xbb && header[2] === 0xbf && header[3] === 0x3c)
    );
  }
  return false;
}

function newAwardId(): string {
  return `bdg_${randomBytes(9).toString("base64url")}`;
}

function normalizeLabel(input: string, tld: "tez" | "gho"): string {
  const value = input.trim().toLowerCase();
  const suffix = `.hack.${tld}`;
  if (value.endsWith(suffix)) return value.slice(0, -suffix.length);
  return value;
}

const LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

async function tedGql<T>(
  graphqlUrl: string,
  query: string,
  variables: Record<string, unknown>,
): Promise<T> {
  const res = await fetch(graphqlUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`TED GraphQL HTTP ${res.status}`);
  const data = (await res.json()) as { data?: T; errors?: Array<{ message: string }> };
  if (data.errors?.length) throw new Error(data.errors[0].message);
  return data.data as T;
}

async function fetchOwnerDomains(
  owner: string,
  net: Network,
): Promise<Array<{ name: string; owner: string; profile: HackProfile }>> {
  const suffix = `.hack.${net.tld}`;
  const data = await tedGql<{
    domains: {
      items: Array<{
        name: string;
        owner: string;
        data: Array<{ key: string; value: unknown }>;
      }>;
    };
  }>(
    net.domainsGraphql,
    `query BadgeOwnerDomains($owner: Address!, $parent: String!) {
      domains(where: { owner: { equalTo: $owner }, name: { endsWith: $parent } }, order: { field: NAME, direction: ASC }) {
        items { name owner data { key value } }
      }
    }`,
    { owner, parent: suffix },
  );
  return data.domains.items.flatMap((d) => {
    if (d.name.slice(0, -suffix.length).includes(".")) return [];
    return [{ name: d.name, owner: d.owner, profile: parseProfileFromData(d.data ?? []) }];
  });
}

async function resolveDomainOwner(
  label: string,
  net: Network,
): Promise<{ name: string; owner: string; profile: HackProfile } | null> {
  const fullName = `${label}.hack.${net.tld}`;
  const data = await tedGql<{
    domain: {
      name: string;
      owner: string;
      data: Array<{ key: string; value: unknown }>;
    } | null;
  }>(
    net.domainsGraphql,
    `query BadgeDomainOwner($name: String!) {
      domain(name: $name) { name owner data { key value } }
    }`,
    { name: fullName },
  );
  if (!data.domain) return null;
  return {
    name: data.domain.name,
    owner: data.domain.owner,
    profile: parseProfileFromData(data.domain.data ?? []),
  };
}

// ---------------------------------------------------------------------------
// Auth guard
// ---------------------------------------------------------------------------

type DomainHolder = JwtPayload & { activeDomain: string };

async function requireAdmin(req: Request): Promise<DomainHolder | Response> {
  const user = await verifyJwt(req);
  if (!user) return err("Unauthorized", "AUTH_REQUIRED", 401);
  if (!user.activeDomain) return err("Active hack.tez domain required", "DOMAIN_REQUIRED", 403);
  if (!isAdmin(user)) return err("Admin only", "FORBIDDEN", 403);
  return user as DomainHolder;
}

function parseSegments(req: Request, ctx: Context): string[] {
  const route = ctx.params?.route;
  if (typeof route === "string" && route.length > 0) {
    const parts = route.split("/").filter(Boolean);
    if (parts[0] === "badges") return parts.slice(1).map((p) => decodeURIComponent(p));
  }
  const pathname = new URL(req.url).pathname;
  const idx = pathname.indexOf("/api/v1/badges");
  if (idx !== -1) {
    return pathname
      .slice(idx + "/api/v1/badges".length)
      .split("/")
      .filter(Boolean)
      .map((p) => decodeURIComponent(p));
  }
  return [];
}

function normalizeOptionalText(v: unknown, maxLen: number): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (!t) return null;
  return t.slice(0, maxLen);
}

function parseAwardedAt(v: unknown): Date | null {
  if (v === undefined || v === null || v === "") return new Date();
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  // Support bare YYYY-MM-DD dates consistently in UTC noon so timezones don't shift the day.
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? `${trimmed}T12:00:00.000Z` : trimmed;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms);
}

// ---------------------------------------------------------------------------
// Public handlers
// ---------------------------------------------------------------------------

async function handleListCatalog(url: URL, net: Network & { name: TezosNetwork }): Promise<Response> {
  const event = url.searchParams.get("event")?.trim() || undefined;
  const defs = await listBadgeDefinitions(url.origin, event);
  return json(
    { data: defs, count: defs.length, network: net.name },
    200,
    cacheHeaders(120, 60, 600),
  );
}

async function handleWalletBadges(
  address: string,
  url: URL,
  net: Network & { name: TezosNetwork },
): Promise<Response> {
  const clean = address.trim();
  if (!isValidTezosAddress(clean)) {
    return err("Invalid Tezos address", "INVALID_ADDRESS", 400);
  }
  const badges = await getBadgesForWallet(clean, url.origin);
  return json(
    { data: { address: clean, count: badges.length, badges }, network: net.name },
    200,
    cacheHeaders(60, 30, 300),
  );
}

async function handleWalletsBatch(
  url: URL,
  net: Network & { name: TezosNetwork },
): Promise<Response> {
  const raw = url.searchParams.get("addresses") ?? "";
  const list = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (list.length === 0) {
    return err("addresses query parameter is required", "INVALID_INPUT", 400);
  }
  if (list.length > 100) {
    return err("Maximum 100 addresses per request", "INVALID_INPUT", 400);
  }
  for (const addr of list) {
    if (!isValidTezosAddress(addr)) {
      return err(`Invalid Tezos address: ${addr}`, "INVALID_ADDRESS", 400);
    }
  }
  const map = await getBadgesForWalletsBulk(list, url.origin);
  const byWallet: Record<string, unknown[]> = {};
  for (const addr of list) {
    byWallet[addr] = map.get(addr) ?? [];
  }
  return json({ data: { byWallet }, network: net.name }, 200, cacheHeaders(60, 30, 300));
}

async function handleDomainBadges(
  rawName: string,
  url: URL,
  net: Network & { name: TezosNetwork },
): Promise<Response> {
  const label = normalizeLabel(rawName, net.tld);
  if (!LABEL_RE.test(label)) {
    return err("Invalid domain label", "INVALID_INPUT", 400);
  }
  const record = await resolveDomainOwner(label, net);
  if (!record) return err("Domain not found", "NOT_FOUND", 404);

  let siblings = [record];
  try {
    const fetched = await fetchOwnerDomains(record.owner, net);
    if (fetched.length > 0) siblings = fetched;
  } catch {
    // Degrade gracefully to this domain alone if sibling query fails.
  }
  const primaryDomain = resolvePrimary(record.owner, siblings);
  const isPrimary = primaryDomain === record.name;
  const badges = isPrimary ? await getBadgesForWallet(record.owner, url.origin) : [];

  return json(
    {
      data: {
        name: record.name,
        label,
        owner: record.owner,
        isPrimary,
        primaryDomain,
        badges,
      },
      network: net.name,
    },
    200,
    cacheHeaders(60, 30, 300),
  );
}

async function handleBadgeHolders(
  slug: string,
  url: URL,
  net: Network & { name: TezosNetwork },
): Promise<Response> {
  if (!isValidBadgeSlug(slug)) return err("Invalid badge slug", "INVALID_INPUT", 400);
  if (!hasDatabaseUrl()) return err("Database not configured", "SERVER_MISCONFIGURED", 503);
  await ensureBadgesTables();

  const defRows = (await sql`SELECT * FROM badge_definitions WHERE slug = ${slug} LIMIT 1`) as BadgeDefinitionRow[];
  if (!defRows[0]) return err("Badge not found", "NOT_FOUND", 404);
  const badge = toBadgeDefinition(defRows[0], url.origin);

  const awardRows = (await sql`
    SELECT
      a.id, a.badge_slug, a.wallet_address, a.awarded_at, a.note,
      a.work_title, a.work_url, a.awarded_by, a.created_at, a.updated_at,
      a.revoked_at, a.revoked_by, a.revoke_reason,
      d.name, d.short_name, d.event_slug, d.event_name, d.issuer, d.issuer_url,
      d.description, d.icon, d.accent_color, d.artwork_key, d.sort_order
    FROM badge_awards a
    JOIN badge_definitions d ON d.slug = a.badge_slug
    WHERE a.badge_slug = ${slug} AND a.revoked_at IS NULL
    ORDER BY a.awarded_at DESC, a.created_at DESC
  `) as BadgeAwardJoinedRow[];

  const awards = awardRows.map((r) => toBadgeAward(r, url.origin));
  return json(
    { data: { badge, count: awards.length, awards }, network: net.name },
    200,
    cacheHeaders(60, 30, 300),
  );
}

async function handleArtwork(key: string): Promise<Response> {
  if (!key) return err("Artwork key required", "INVALID_INPUT", 400);
  if (key.endsWith(".svg")) {
    const slug = key.slice(0, -4);
    let icon: BadgeIconId = "star";
    let color = "#00ffc8";
    if (hasDatabaseUrl() && isValidBadgeSlug(slug)) {
      try {
        await ensureBadgesTables();
        const rows = (await sql`
          SELECT icon, accent_color FROM badge_definitions WHERE slug = ${slug} LIMIT 1
        `) as Array<{ icon: string; accent_color: string }>;
        if (rows[0]) {
          if (isBadgeIconId(rows[0].icon)) icon = rows[0].icon;
          color = rows[0].accent_color;
        }
      } catch {
        // Fallback to default emblem if DB lookup fails.
      }
    }
    const svg = buildBadgeSvg(icon, color);
    return new Response(svg, {
      status: 200,
      headers: {
        "Content-Type": "image/svg+xml; charset=utf-8",
        ...CORS_HEADERS,
        ...cacheHeaders(3600, 600, 86400),
      },
    });
  }

  try {
    const store = badgeArtStore();
    const res = await store.getWithMetadata(key, { type: "arrayBuffer" });
    if (!res) return err("Artwork not found", "NOT_FOUND", 404);
    const contentType =
      typeof res.metadata?.contentType === "string"
        ? res.metadata.contentType
        : "application/octet-stream";
    return new Response(res.data, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        ...CORS_HEADERS,
        ...IMMUTABLE_HEADERS,
      },
    });
  } catch {
    return err("Artwork storage unavailable", "UPSTREAM_ERROR", 502);
  }
}

// ---------------------------------------------------------------------------
// Admin handlers
// ---------------------------------------------------------------------------

async function handleAdminOverview(req: Request, url: URL): Promise<Response> {
  const admin = await requireAdmin(req);
  if (admin instanceof Response) return admin;
  if (!hasDatabaseUrl()) return err("Database not configured", "SERVER_MISCONFIGURED", 503);
  await ensureBadgesTables();

  const [defRows, awardRows, auditRows] = await Promise.all([
    sql`SELECT * FROM badge_definitions ORDER BY sort_order ASC, name ASC`,
    sql`
      SELECT
        a.id, a.badge_slug, a.wallet_address, a.awarded_at, a.note,
        a.work_title, a.work_url, a.awarded_by, a.created_at, a.updated_at,
        a.revoked_at, a.revoked_by, a.revoke_reason,
        d.name, d.short_name, d.event_slug, d.event_name, d.issuer, d.issuer_url,
        d.description, d.icon, d.accent_color, d.artwork_key, d.sort_order
      FROM badge_awards a
      JOIN badge_definitions d ON d.slug = a.badge_slug
      ORDER BY a.awarded_at DESC, a.created_at DESC
    `,
    sql`
      SELECT id, action, target, actor, details, created_at
      FROM badge_audit_log
      ORDER BY created_at DESC, id DESC
      LIMIT 100
    `,
  ]);

  return json(
    {
      data: {
        definitions: (defRows as BadgeDefinitionRow[]).map((r) => toBadgeDefinition(r, url.origin)),
        awards: (awardRows as BadgeAwardJoinedRow[]).map((r) => toAdminBadgeAward(r, url.origin)),
        audit: (
          auditRows as Array<{
            id: number;
            action: string;
            target: string;
            actor: string;
            details: unknown;
            created_at: string | Date;
          }>
        ).map((r) => ({
          id: Number(r.id),
          action: r.action,
          target: r.target,
          actor: r.actor,
          details: r.details ?? null,
          createdAt:
            r.created_at instanceof Date ? r.created_at.toISOString() : new Date(r.created_at).toISOString(),
        })),
      },
    },
    200,
    { "Cache-Control": "no-store" },
  );
}

async function handleAdminResolve(
  req: Request,
  url: URL,
  net: Network & { name: TezosNetwork },
): Promise<Response> {
  const admin = await requireAdmin(req);
  if (admin instanceof Response) return admin;

  const raw = url.searchParams.get("input")?.trim() ?? "";
  if (!raw) return err("input query parameter is required", "INVALID_INPUT", 400);

  let address: string;
  if (isValidTezosAddress(raw)) {
    address = raw;
  } else {
    const label = normalizeLabel(raw, net.tld);
    if (!LABEL_RE.test(label)) {
      return err("Enter a valid Tezos address or hack.tez name", "INVALID_INPUT", 400);
    }
    const found = await resolveDomainOwner(label, net);
    if (!found) return err(`Domain ${label}.hack.${net.tld} not found`, "NOT_FOUND", 404);
    address = found.owner;
  }

  let domains: string[] = [];
  let primaryDomain: string | null = null;
  try {
    const owned = await fetchOwnerDomains(address, net);
    domains = owned.map((d) => d.name);
    primaryDomain = resolvePrimary(address, owned);
  } catch {
    // Non-fatal: still return the resolved address.
  }

  return json(
    { data: { address, primaryDomain, domains }, network: net.name },
    200,
    { "Cache-Control": "no-store" },
  );
}

async function handleAdminCreateDefinition(req: Request, url: URL): Promise<Response> {
  const admin = await requireAdmin(req);
  if (admin instanceof Response) return admin;
  if (!hasDatabaseUrl()) return err("Database not configured", "SERVER_MISCONFIGURED", 503);
  await ensureBadgesTables();

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return err("Invalid JSON body", "INVALID_JSON", 400);
  }

  const slug = typeof body.slug === "string" ? body.slug.trim().toLowerCase() : "";
  if (!isValidBadgeSlug(slug)) {
    return err("slug must be lowercase alphanumeric with hyphens (2-64 chars)", "INVALID_INPUT", 400);
  }
  const name = normalizeOptionalText(body.name, 120);
  const shortName = normalizeOptionalText(body.shortName, 40);
  if (!name || !shortName) return err("name and shortName are required", "INVALID_INPUT", 400);

  const eventSlugRaw = normalizeOptionalText(body.eventSlug, 64)?.toLowerCase() ?? null;
  if (eventSlugRaw && !isValidBadgeSlug(eventSlugRaw)) {
    return err("eventSlug must be lowercase alphanumeric with hyphens", "INVALID_INPUT", 400);
  }
  const eventName = normalizeOptionalText(body.eventName, 80);
  const issuer = normalizeOptionalText(body.issuer, 80) ?? "hack.tez";
  const issuerUrl = sanitizeSafeHttpUrl(typeof body.issuerUrl === "string" ? body.issuerUrl : null);
  const description = typeof body.description === "string" ? body.description.trim().slice(0, 600) : "";
  const icon = typeof body.icon === "string" && isBadgeIconId(body.icon) ? body.icon : "star";
  const accentColor =
    typeof body.accentColor === "string" && isValidHexColor(body.accentColor)
      ? body.accentColor.trim()
      : "#00ffc8";
  const sortOrder = Number.isFinite(Number(body.sortOrder)) ? Math.round(Number(body.sortOrder)) : 100;

  try {
    const rows = (await sql`
      INSERT INTO badge_definitions (
        slug, name, short_name, event_slug, event_name, issuer, issuer_url,
        description, icon, accent_color, sort_order, created_by
      ) VALUES (
        ${slug}, ${name}, ${shortName}, ${eventSlugRaw}, ${eventName}, ${issuer}, ${issuerUrl},
        ${description}, ${icon}, ${accentColor}, ${sortOrder}, ${admin.activeDomain}
      )
      RETURNING *
    `) as BadgeDefinitionRow[];
    const def = toBadgeDefinition(rows[0], url.origin);
    await badgeAudit("definition.create", slug, admin.activeDomain, { name, shortName, eventSlug: eventSlugRaw, icon, accentColor });
    return json({ data: def }, 201, { "Cache-Control": "no-store" });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/duplicate|unique/i.test(msg)) return err("A badge with that slug already exists", "DUPLICATE_SLUG", 409);
    return err("Failed to create badge definition", "DB_ERROR", 500);
  }
}

async function handleAdminUpdateDefinition(
  req: Request,
  slug: string,
  url: URL,
): Promise<Response> {
  const admin = await requireAdmin(req);
  if (admin instanceof Response) return admin;
  if (!hasDatabaseUrl()) return err("Database not configured", "SERVER_MISCONFIGURED", 503);
  await ensureBadgesTables();

  const existing = (await sql`SELECT * FROM badge_definitions WHERE slug = ${slug} LIMIT 1`) as BadgeDefinitionRow[];
  const cur = existing[0];
  if (!cur) return err("Badge definition not found", "NOT_FOUND", 404);

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return err("Invalid JSON body", "INVALID_JSON", 400);
  }

  const name = body.name !== undefined ? normalizeOptionalText(body.name, 120) : cur.name;
  const shortName = body.shortName !== undefined ? normalizeOptionalText(body.shortName, 40) : cur.short_name;
  if (!name || !shortName) return err("name and shortName cannot be empty", "INVALID_INPUT", 400);

  let eventSlug = cur.event_slug;
  if (body.eventSlug !== undefined) {
    eventSlug = normalizeOptionalText(body.eventSlug, 64)?.toLowerCase() ?? null;
    if (eventSlug && !isValidBadgeSlug(eventSlug)) {
      return err("eventSlug must be lowercase alphanumeric with hyphens", "INVALID_INPUT", 400);
    }
  }
  const eventName = body.eventName !== undefined ? normalizeOptionalText(body.eventName, 80) : cur.event_name;
  const issuer = body.issuer !== undefined ? (normalizeOptionalText(body.issuer, 80) ?? "hack.tez") : cur.issuer;
  const issuerUrl =
    body.issuerUrl !== undefined
      ? sanitizeSafeHttpUrl(typeof body.issuerUrl === "string" ? body.issuerUrl : null)
      : cur.issuer_url;
  const description =
    body.description !== undefined
      ? (typeof body.description === "string" ? body.description.trim().slice(0, 600) : "")
      : cur.description;
  const icon =
    body.icon !== undefined && typeof body.icon === "string" && isBadgeIconId(body.icon)
      ? body.icon
      : cur.icon;
  const accentColor =
    body.accentColor !== undefined && typeof body.accentColor === "string" && isValidHexColor(body.accentColor)
      ? body.accentColor.trim()
      : cur.accent_color;
  const sortOrder =
    body.sortOrder !== undefined && Number.isFinite(Number(body.sortOrder))
      ? Math.round(Number(body.sortOrder))
      : cur.sort_order;

  const rows = (await sql`
    UPDATE badge_definitions
    SET name = ${name}, short_name = ${shortName}, event_slug = ${eventSlug}, event_name = ${eventName},
        issuer = ${issuer}, issuer_url = ${issuerUrl}, description = ${description},
        icon = ${icon}, accent_color = ${accentColor}, sort_order = ${sortOrder}, updated_at = NOW()
    WHERE slug = ${slug}
    RETURNING *
  `) as BadgeDefinitionRow[];

  await badgeAudit("definition.update", slug, admin.activeDomain, { name, shortName, eventSlug, icon, accentColor });
  return json({ data: toBadgeDefinition(rows[0], url.origin) }, 200, { "Cache-Control": "no-store" });
}

async function handleAdminDeleteDefinition(req: Request, slug: string): Promise<Response> {
  const admin = await requireAdmin(req);
  if (admin instanceof Response) return admin;
  if (!hasDatabaseUrl()) return err("Database not configured", "SERVER_MISCONFIGURED", 503);
  await ensureBadgesTables();

  const counts = (await sql`
    SELECT COUNT(*)::int AS cnt FROM badge_awards WHERE badge_slug = ${slug}
  `) as Array<{ cnt: number }>;
  if ((counts[0]?.cnt ?? 0) > 0) {
    return err("Cannot delete a badge type that has awards. Delete those awards first.", "HAS_AWARDS", 409);
  }

  const deleted = (await sql`
    DELETE FROM badge_definitions WHERE slug = ${slug} RETURNING slug, artwork_key
  `) as Array<{ slug: string; artwork_key: string | null }>;
  if (!deleted[0]) return err("Badge definition not found", "NOT_FOUND", 404);

  if (deleted[0].artwork_key) {
    await badgeArtStore().delete(deleted[0].artwork_key).catch(() => {});
  }
  await badgeAudit("definition.delete", slug, admin.activeDomain, { slug });
  return json({ data: { deleted: slug } }, 200, { "Cache-Control": "no-store" });
}

async function handleAdminUploadArtwork(
  req: Request,
  slug: string,
  url: URL,
): Promise<Response> {
  const admin = await requireAdmin(req);
  if (admin instanceof Response) return admin;
  if (!hasDatabaseUrl()) return err("Database not configured", "SERVER_MISCONFIGURED", 503);
  await ensureBadgesTables();

  const existing = (await sql`SELECT * FROM badge_definitions WHERE slug = ${slug} LIMIT 1`) as BadgeDefinitionRow[];
  const cur = existing[0];
  if (!cur) return err("Badge definition not found", "NOT_FOUND", 404);

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return err("Expected multipart/form-data", "INVALID_BODY", 400);
  }
  const file = form.get("file");
  if (!(file instanceof File)) return err("Missing file field", "INVALID_BODY", 400);
  if (!ART_ALLOWED_TYPES.has(file.type)) {
    return err("Supported formats: PNG, JPEG, WebP, GIF, SVG", "UNSUPPORTED_TYPE", 400);
  }
  if (file.size === 0 || file.size > ART_MAX_BYTES) {
    return err("Artwork must be between 1 byte and 2 MB", "INVALID_SIZE", 400);
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!isAllowedImageMagic(bytes, file.type)) {
    return err("File contents do not match claimed image type", "INVALID_FILE", 400);
  }

  const extMap: Record<string, string> = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
    "image/svg+xml": "svg",
  };
  const key = `${slug}-${Date.now()}.${extMap[file.type] ?? "bin"}`;
  const store = badgeArtStore();
  await store.set(
    key,
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    { metadata: { contentType: file.type, slug } },
  );

  if (cur.artwork_key) {
    await store.delete(cur.artwork_key).catch(() => {});
  }

  const rows = (await sql`
    UPDATE badge_definitions SET artwork_key = ${key}, updated_at = NOW()
    WHERE slug = ${slug}
    RETURNING *
  `) as BadgeDefinitionRow[];

  await badgeAudit("definition.artwork_upload", slug, admin.activeDomain, { key, type: file.type, bytes: file.size });
  return json({ data: toBadgeDefinition(rows[0], url.origin) }, 200, { "Cache-Control": "no-store" });
}

async function handleAdminDeleteArtwork(
  req: Request,
  slug: string,
  url: URL,
): Promise<Response> {
  const admin = await requireAdmin(req);
  if (admin instanceof Response) return admin;
  if (!hasDatabaseUrl()) return err("Database not configured", "SERVER_MISCONFIGURED", 503);
  await ensureBadgesTables();

  const existing = (await sql`SELECT * FROM badge_definitions WHERE slug = ${slug} LIMIT 1`) as BadgeDefinitionRow[];
  const cur = existing[0];
  if (!cur) return err("Badge definition not found", "NOT_FOUND", 404);

  if (cur.artwork_key) {
    await badgeArtStore().delete(cur.artwork_key).catch(() => {});
  }

  const rows = (await sql`
    UPDATE badge_definitions SET artwork_key = NULL, updated_at = NOW()
    WHERE slug = ${slug}
    RETURNING *
  `) as BadgeDefinitionRow[];

  await badgeAudit("definition.artwork_clear", slug, admin.activeDomain, { previousKey: cur.artwork_key });
  return json({ data: toBadgeDefinition(rows[0], url.origin) }, 200, { "Cache-Control": "no-store" });
}

async function loadAwardJoined(id: string): Promise<BadgeAwardJoinedRow | null> {
  const rows = (await sql`
    SELECT
      a.id, a.badge_slug, a.wallet_address, a.awarded_at, a.note,
      a.work_title, a.work_url, a.awarded_by, a.created_at, a.updated_at,
      a.revoked_at, a.revoked_by, a.revoke_reason,
      d.name, d.short_name, d.event_slug, d.event_name, d.issuer, d.issuer_url,
      d.description, d.icon, d.accent_color, d.artwork_key, d.sort_order
    FROM badge_awards a
    JOIN badge_definitions d ON d.slug = a.badge_slug
    WHERE a.id = ${id}
    LIMIT 1
  `) as BadgeAwardJoinedRow[];
  return rows[0] ?? null;
}

async function handleAdminCreateAward(
  req: Request,
  url: URL,
  net: Network & { name: TezosNetwork },
): Promise<Response> {
  const admin = await requireAdmin(req);
  if (admin instanceof Response) return admin;
  if (!hasDatabaseUrl()) return err("Database not configured", "SERVER_MISCONFIGURED", 503);
  await ensureBadgesTables();

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return err("Invalid JSON body", "INVALID_JSON", 400);
  }

  const badgeSlug = typeof body.badgeSlug === "string" ? body.badgeSlug.trim().toLowerCase() : "";
  if (!isValidBadgeSlug(badgeSlug)) return err("Valid badgeSlug is required", "INVALID_INPUT", 400);

  const defExists = (await sql`SELECT slug FROM badge_definitions WHERE slug = ${badgeSlug} LIMIT 1`) as Array<{ slug: string }>;
  if (!defExists[0]) return err("Badge definition not found", "NOT_FOUND", 404);

  let walletAddress = typeof body.walletAddress === "string" ? body.walletAddress.trim() : "";
  if (!walletAddress && typeof body.domain === "string" && body.domain.trim()) {
    const label = normalizeLabel(body.domain, net.tld);
    if (!LABEL_RE.test(label)) return err("Invalid domain name", "INVALID_INPUT", 400);
    const found = await resolveDomainOwner(label, net);
    if (!found) return err(`Domain ${label}.hack.${net.tld} not found`, "NOT_FOUND", 404);
    walletAddress = found.owner;
  }
  if (!isValidTezosAddress(walletAddress)) {
    return err("Valid Tezos wallet address (or hack.tez name) is required", "INVALID_ADDRESS", 400);
  }

  const awardedAt = parseAwardedAt(body.awardedAt);
  if (!awardedAt) return err("Invalid awardedAt date", "INVALID_INPUT", 400);

  const note = normalizeOptionalText(body.note, 80);
  const workTitle = normalizeOptionalText(body.workTitle, 140);
  const workUrl = sanitizeSafeHttpUrl(typeof body.workUrl === "string" ? body.workUrl : null);
  const id = newAwardId();

  await sql`
    INSERT INTO badge_awards (
      id, badge_slug, wallet_address, awarded_at, note, work_title, work_url, awarded_by
    ) VALUES (
      ${id}, ${badgeSlug}, ${walletAddress}, ${awardedAt.toISOString()}, ${note}, ${workTitle}, ${workUrl}, ${admin.activeDomain}
    )
  `;

  const joined = await loadAwardJoined(id);
  await badgeAudit("award.grant", id, admin.activeDomain, {
    badgeSlug,
    walletAddress,
    awardedAt: awardedAt.toISOString(),
    note,
    workTitle,
    workUrl,
  });
  return json(
    { data: joined ? toAdminBadgeAward(joined, url.origin) : { id } },
    201,
    { "Cache-Control": "no-store" },
  );
}

async function handleAdminUpdateAward(
  req: Request,
  id: string,
  url: URL,
): Promise<Response> {
  const admin = await requireAdmin(req);
  if (admin instanceof Response) return admin;
  if (!hasDatabaseUrl()) return err("Database not configured", "SERVER_MISCONFIGURED", 503);
  await ensureBadgesTables();

  const cur = await loadAwardJoined(id);
  if (!cur) return err("Award not found", "NOT_FOUND", 404);

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return err("Invalid JSON body", "INVALID_JSON", 400);
  }

  let badgeSlug = cur.badge_slug;
  if (body.badgeSlug !== undefined) {
    const next = typeof body.badgeSlug === "string" ? body.badgeSlug.trim().toLowerCase() : "";
    if (!isValidBadgeSlug(next)) return err("Invalid badgeSlug", "INVALID_INPUT", 400);
    const exists = (await sql`SELECT slug FROM badge_definitions WHERE slug = ${next} LIMIT 1`) as Array<{ slug: string }>;
    if (!exists[0]) return err("Badge definition not found", "NOT_FOUND", 404);
    badgeSlug = next;
  }

  let walletAddress = cur.wallet_address;
  if (body.walletAddress !== undefined) {
    const next = typeof body.walletAddress === "string" ? body.walletAddress.trim() : "";
    if (!isValidTezosAddress(next)) return err("Invalid Tezos address", "INVALID_ADDRESS", 400);
    walletAddress = next;
  }

  let awardedAt = cur.awarded_at instanceof Date ? cur.awarded_at : new Date(cur.awarded_at);
  if (body.awardedAt !== undefined) {
    const parsed = parseAwardedAt(body.awardedAt);
    if (!parsed) return err("Invalid awardedAt date", "INVALID_INPUT", 400);
    awardedAt = parsed;
  }

  const note = body.note !== undefined ? normalizeOptionalText(body.note, 80) : cur.note;
  const workTitle = body.workTitle !== undefined ? normalizeOptionalText(body.workTitle, 140) : cur.work_title;
  const workUrl =
    body.workUrl !== undefined
      ? sanitizeSafeHttpUrl(typeof body.workUrl === "string" ? body.workUrl : null)
      : cur.work_url;

  await sql`
    UPDATE badge_awards
    SET badge_slug = ${badgeSlug},
        wallet_address = ${walletAddress},
        awarded_at = ${awardedAt.toISOString()},
        note = ${note},
        work_title = ${workTitle},
        work_url = ${workUrl},
        updated_at = NOW()
    WHERE id = ${id}
  `;

  const updated = await loadAwardJoined(id);
  await badgeAudit("award.update", id, admin.activeDomain, {
    badgeSlug,
    walletAddress,
    awardedAt: awardedAt.toISOString(),
    note,
    workTitle,
    workUrl,
  });
  return json(
    { data: updated ? toAdminBadgeAward(updated, url.origin) : null },
    200,
    { "Cache-Control": "no-store" },
  );
}

async function handleAdminRevokeAward(
  req: Request,
  id: string,
  url: URL,
): Promise<Response> {
  const admin = await requireAdmin(req);
  if (admin instanceof Response) return admin;
  if (!hasDatabaseUrl()) return err("Database not configured", "SERVER_MISCONFIGURED", 503);
  await ensureBadgesTables();

  let reason: string | null = null;
  try {
    const text = await req.text();
    if (text.trim()) {
      const body = JSON.parse(text) as Record<string, unknown>;
      reason = normalizeOptionalText(body.reason, 240);
    }
  } catch {
    return err("Invalid JSON body", "INVALID_JSON", 400);
  }

  const updatedRows = (await sql`
    UPDATE badge_awards
    SET revoked_at = NOW(), revoked_by = ${admin.activeDomain}, revoke_reason = ${reason}, updated_at = NOW()
    WHERE id = ${id}
    RETURNING id
  `) as Array<{ id: string }>;
  if (!updatedRows[0]) return err("Award not found", "NOT_FOUND", 404);

  const joined = await loadAwardJoined(id);
  await badgeAudit("award.revoke", id, admin.activeDomain, {
    badgeSlug: joined?.badge_slug,
    walletAddress: joined?.wallet_address,
    reason,
  });
  return json({ data: joined ? toAdminBadgeAward(joined, url.origin) : null }, 200, { "Cache-Control": "no-store" });
}

async function handleAdminRestoreAward(
  req: Request,
  id: string,
  url: URL,
): Promise<Response> {
  const admin = await requireAdmin(req);
  if (admin instanceof Response) return admin;
  if (!hasDatabaseUrl()) return err("Database not configured", "SERVER_MISCONFIGURED", 503);
  await ensureBadgesTables();

  const updatedRows = (await sql`
    UPDATE badge_awards
    SET revoked_at = NULL, revoked_by = NULL, revoke_reason = NULL, updated_at = NOW()
    WHERE id = ${id}
    RETURNING id
  `) as Array<{ id: string }>;
  if (!updatedRows[0]) return err("Award not found", "NOT_FOUND", 404);

  const joined = await loadAwardJoined(id);
  await badgeAudit("award.restore", id, admin.activeDomain, {
    badgeSlug: joined?.badge_slug,
    walletAddress: joined?.wallet_address,
  });
  return json({ data: joined ? toAdminBadgeAward(joined, url.origin) : null }, 200, { "Cache-Control": "no-store" });
}

async function handleAdminDeleteAward(req: Request, id: string): Promise<Response> {
  const admin = await requireAdmin(req);
  if (admin instanceof Response) return admin;
  if (!hasDatabaseUrl()) return err("Database not configured", "SERVER_MISCONFIGURED", 503);
  await ensureBadgesTables();

  const cur = await loadAwardJoined(id);
  if (!cur) return err("Award not found", "NOT_FOUND", 404);

  await sql`DELETE FROM badge_awards WHERE id = ${id}`;
  await badgeAudit("award.delete", id, admin.activeDomain, {
    badgeSlug: cur.badge_slug,
    walletAddress: cur.wallet_address,
    note: cur.note,
    workTitle: cur.work_title,
    workUrl: cur.work_url,
    revokedAt: cur.revoked_at,
  });
  return json({ data: { deleted: id } }, 200, { "Cache-Control": "no-store" });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export default async function handler(req: Request, ctx: Context): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const url = new URL(req.url);
  const net = getNetwork();
  const [s0, s1, s2, s3] = parseSegments(req, ctx);

  try {
    // ── Admin routes ────────────────────────────────────────────────
    if (s0 === "admin") {
      if (s1 === "overview" && req.method === "GET") {
        return await handleAdminOverview(req, url);
      }
      if (s1 === "resolve" && req.method === "GET") {
        return await handleAdminResolve(req, url, net);
      }
      if (s1 === "definitions") {
        if (!s2 && req.method === "POST") return await handleAdminCreateDefinition(req, url);
        if (s2 && !s3 && req.method === "PATCH") return await handleAdminUpdateDefinition(req, s2, url);
        if (s2 && !s3 && req.method === "DELETE") return await handleAdminDeleteDefinition(req, s2);
        if (s2 && s3 === "artwork" && req.method === "POST") return await handleAdminUploadArtwork(req, s2, url);
        if (s2 && s3 === "artwork" && req.method === "DELETE") return await handleAdminDeleteArtwork(req, s2, url);
      }
      if (s1 === "awards") {
        if (!s2 && req.method === "POST") return await handleAdminCreateAward(req, url, net);
        if (s2 && !s3 && req.method === "PATCH") return await handleAdminUpdateAward(req, s2, url);
        if (s2 && !s3 && req.method === "DELETE") return await handleAdminDeleteAward(req, s2);
        if (s2 && s3 === "revoke" && req.method === "POST") return await handleAdminRevokeAward(req, s2, url);
        if (s2 && s3 === "restore" && req.method === "POST") return await handleAdminRestoreAward(req, s2, url);
      }
      return err("Not found", "NOT_FOUND", 404);
    }

    // ── Public routes ───────────────────────────────────────────────
    if (req.method !== "GET") return err("Method not allowed", "METHOD_NOT_ALLOWED", 405);

    if (!s0) return await handleListCatalog(url, net);
    if (s0 === "wallet" && s1) return await handleWalletBadges(s1, url, net);
    if (s0 === "wallets") return await handleWalletsBatch(url, net);
    if (s0 === "domain" && s1) return await handleDomainBadges(s1, url, net);
    if (s0 === "art" && s1) return await handleArtwork(s1);
    if (s0 && s1 === "holders") return await handleBadgeHolders(s0, url, net);

    return err("Not found", "NOT_FOUND", 404);
  } catch (e) {
    const message = e instanceof Error ? e.message : "Unknown error";
    console.error("[badges] error:", message);
    return err(message, "UPSTREAM_ERROR", 502);
  }
}
