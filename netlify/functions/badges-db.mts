/**
 * Neon Postgres data layer for admin-assigned badges.
 *
 * Badges are keyed by wallet_address (never domain name or TED profile data)
 * so transfers automatically follow the wallet and pre-claim awards show up
 * the moment a winner claims a hack.tez name.
 */
import { sql } from "./wiki-db.mts";
import {
  isBadgeIconId,
  type AdminBadgeAward,
  type BadgeAward,
  type BadgeDefinition,
  type BadgeIconId,
} from "../../src/types/badges.ts";

export function hasDatabaseUrl(): boolean {
  return Boolean(process.env.DATABASE_URL);
}

let badgesTablesPromise: Promise<void> | null = null;

/** Ensure badge tables, indexes, and initial Genuary 2027 seeds exist. */
export function ensureBadgesTables(): Promise<void> {
  if (!hasDatabaseUrl()) return Promise.resolve();
  if (!badgesTablesPromise) {
    badgesTablesPromise = (async () => {
      await sql`
        CREATE TABLE IF NOT EXISTS badge_definitions (
          slug          TEXT PRIMARY KEY,
          name          TEXT NOT NULL,
          short_name    TEXT NOT NULL,
          event_slug    TEXT,
          event_name    TEXT,
          issuer        TEXT NOT NULL DEFAULT 'hack.tez',
          issuer_url    TEXT,
          description   TEXT NOT NULL DEFAULT '',
          icon          TEXT NOT NULL DEFAULT 'star',
          accent_color  TEXT NOT NULL DEFAULT '#00ffc8',
          artwork_key   TEXT,
          sort_order    INTEGER NOT NULL DEFAULT 100,
          created_by    TEXT NOT NULL,
          created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `;
      await sql`
        CREATE TABLE IF NOT EXISTS badge_awards (
          id              TEXT PRIMARY KEY,
          badge_slug      TEXT NOT NULL REFERENCES badge_definitions(slug) ON UPDATE CASCADE,
          wallet_address  TEXT NOT NULL,
          awarded_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          note            TEXT,
          work_title      TEXT,
          work_url        TEXT,
          awarded_by      TEXT NOT NULL,
          created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          revoked_at      TIMESTAMPTZ,
          revoked_by      TEXT,
          revoke_reason   TEXT
        )
      `;
      await sql`
        CREATE TABLE IF NOT EXISTS badge_audit_log (
          id          SERIAL PRIMARY KEY,
          action      TEXT NOT NULL,
          target      TEXT NOT NULL,
          actor       TEXT NOT NULL,
          details     JSONB,
          created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_badge_definitions_event ON badge_definitions(event_slug, sort_order ASC)`;
      await sql`CREATE INDEX IF NOT EXISTS idx_badge_awards_wallet_active ON badge_awards(wallet_address) WHERE revoked_at IS NULL`;
      await sql`CREATE INDEX IF NOT EXISTS idx_badge_awards_slug_active ON badge_awards(badge_slug) WHERE revoked_at IS NULL`;
      await sql`CREATE INDEX IF NOT EXISTS idx_badge_audit_created ON badge_audit_log(created_at DESC)`;

      await sql`
        INSERT INTO badge_definitions (
          slug, name, short_name, event_slug, event_name, issuer, issuer_url,
          description, icon, accent_color, sort_order, created_by
        ) VALUES
          (
            'genuary-2027-grand-honor',
            'Genuary Honors 2027: Grand Honor',
            'Grand Honor ''27',
            'genuary-2027',
            'Genuary 2027',
            'Aleatory',
            'https://aleatory.art',
            'Awarded to the grand prize winner of Genuary 2027 on Aleatory.',
            'grand-honor',
            '#ffd166',
            10,
            'system'
          ),
          (
            'genuary-2027-weekly-honor',
            'Genuary Honors 2027: Weekly Honor',
            'Weekly Honor ''27',
            'genuary-2027',
            'Genuary 2027',
            'Aleatory',
            'https://aleatory.art',
            'Awarded to weekly jury winners during Genuary 2027 on Aleatory.',
            'weekly-honor',
            '#00ffc8',
            20,
            'system'
          ),
          (
            'collectors-cup-2027',
            'Collector''s Cup 2027',
            'Collector''s Cup ''27',
            'genuary-2027',
            'Genuary 2027',
            'Aleatory',
            'https://aleatory.art',
            'Awarded to the winner of the Collector''s Cup during Genuary 2027 on Aleatory.',
            'collectors-cup',
            '#d4a5ff',
            30,
            'system'
          )
        ON CONFLICT (slug) DO NOTHING
      `;
    })().catch((err) => {
      badgesTablesPromise = null;
      throw err;
    });
  }
  return badgesTablesPromise;
}

export interface BadgeDefinitionRow {
  slug: string;
  name: string;
  short_name: string;
  event_slug: string | null;
  event_name: string | null;
  issuer: string;
  issuer_url: string | null;
  description: string;
  icon: string;
  accent_color: string;
  artwork_key: string | null;
  sort_order: number;
  created_at: string | Date;
  updated_at: string | Date;
}

export interface BadgeAwardJoinedRow {
  id: string;
  badge_slug: string;
  wallet_address: string;
  awarded_at: string | Date;
  note: string | null;
  work_title: string | null;
  work_url: string | null;
  awarded_by: string;
  created_at: string | Date;
  updated_at: string | Date;
  revoked_at: string | Date | null;
  revoked_by: string | null;
  revoke_reason: string | null;
  // Joined from badge_definitions
  name: string;
  short_name: string;
  event_slug: string | null;
  event_name: string | null;
  issuer: string;
  issuer_url: string | null;
  description: string;
  icon: string;
  accent_color: string;
  artwork_key: string | null;
  sort_order: number;
}

function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function safeIcon(icon: string): BadgeIconId {
  return isBadgeIconId(icon) ? icon : "star";
}

export function artworkUrlFor(
  def: { slug: string; artwork_key: string | null },
  siteOrigin: string,
): string {
  const origin = siteOrigin.replace(/\/+$/, "");
  if (def.artwork_key) {
    return `${origin}/api/v1/badges/art/${encodeURIComponent(def.artwork_key)}`;
  }
  return `${origin}/api/v1/badges/art/${encodeURIComponent(def.slug)}.svg`;
}

export function toBadgeDefinition(
  row: BadgeDefinitionRow,
  siteOrigin: string,
): BadgeDefinition {
  return {
    slug: row.slug,
    name: row.name,
    shortName: row.short_name,
    eventSlug: row.event_slug ?? null,
    eventName: row.event_name ?? null,
    issuer: row.issuer,
    issuerUrl: row.issuer_url ?? null,
    description: row.description,
    icon: safeIcon(row.icon),
    accentColor: row.accent_color,
    artworkKey: row.artwork_key ?? null,
    artworkUrl: artworkUrlFor(row, siteOrigin),
    sortOrder: Number(row.sort_order ?? 100),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export function toBadgeAward(
  row: BadgeAwardJoinedRow,
  siteOrigin: string,
): BadgeAward {
  return {
    id: row.id,
    badgeSlug: row.badge_slug,
    walletAddress: row.wallet_address,
    name: row.name,
    shortName: row.short_name,
    eventSlug: row.event_slug ?? null,
    eventName: row.event_name ?? null,
    issuer: row.issuer,
    issuerUrl: row.issuer_url ?? null,
    description: row.description,
    icon: safeIcon(row.icon),
    accentColor: row.accent_color,
    artworkUrl: artworkUrlFor(
      { slug: row.badge_slug, artwork_key: row.artwork_key },
      siteOrigin,
    ),
    sortOrder: Number(row.sort_order ?? 100),
    awardedAt: toIso(row.awarded_at),
    note: row.note ?? null,
    workTitle: row.work_title ?? null,
    workUrl: row.work_url ?? null,
  };
}

export function toAdminBadgeAward(
  row: BadgeAwardJoinedRow,
  siteOrigin: string,
): AdminBadgeAward {
  return {
    ...toBadgeAward(row, siteOrigin),
    awardedBy: row.awarded_by,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    revokedAt: row.revoked_at ? toIso(row.revoked_at) : null,
    revokedBy: row.revoked_by ?? null,
    revokeReason: row.revoke_reason ?? null,
  };
}

export async function listBadgeDefinitions(
  siteOrigin: string,
  eventSlug?: string,
): Promise<BadgeDefinition[]> {
  if (!hasDatabaseUrl()) return [];
  await ensureBadgesTables();
  const rows = (
    eventSlug
      ? await sql`
          SELECT * FROM badge_definitions
          WHERE event_slug = ${eventSlug}
          ORDER BY sort_order ASC, name ASC
        `
      : await sql`
          SELECT * FROM badge_definitions
          ORDER BY sort_order ASC, name ASC
        `
  ) as BadgeDefinitionRow[];
  return rows.map((r) => toBadgeDefinition(r, siteOrigin));
}

export async function getBadgesForWallet(
  walletAddress: string,
  siteOrigin: string,
): Promise<BadgeAward[]> {
  if (!hasDatabaseUrl() || !walletAddress) return [];
  await ensureBadgesTables();
  const rows = (await sql`
    SELECT
      a.id, a.badge_slug, a.wallet_address, a.awarded_at, a.note,
      a.work_title, a.work_url, a.awarded_by, a.created_at, a.updated_at,
      a.revoked_at, a.revoked_by, a.revoke_reason,
      d.name, d.short_name, d.event_slug, d.event_name, d.issuer, d.issuer_url,
      d.description, d.icon, d.accent_color, d.artwork_key, d.sort_order
    FROM badge_awards a
    JOIN badge_definitions d ON d.slug = a.badge_slug
    WHERE a.wallet_address = ${walletAddress}
      AND a.revoked_at IS NULL
    ORDER BY d.sort_order ASC, a.awarded_at DESC, a.created_at DESC
  `) as BadgeAwardJoinedRow[];
  return rows.map((r) => toBadgeAward(r, siteOrigin));
}

export async function getBadgesForWalletsBulk(
  wallets: string[],
  siteOrigin: string,
): Promise<Map<string, BadgeAward[]>> {
  const out = new Map<string, BadgeAward[]>();
  if (!hasDatabaseUrl() || wallets.length === 0) return out;
  const unique = Array.from(new Set(wallets.filter(Boolean)));
  if (unique.length === 0) return out;
  await ensureBadgesTables();
  const rows = (await sql`
    SELECT
      a.id, a.badge_slug, a.wallet_address, a.awarded_at, a.note,
      a.work_title, a.work_url, a.awarded_by, a.created_at, a.updated_at,
      a.revoked_at, a.revoked_by, a.revoke_reason,
      d.name, d.short_name, d.event_slug, d.event_name, d.issuer, d.issuer_url,
      d.description, d.icon, d.accent_color, d.artwork_key, d.sort_order
    FROM badge_awards a
    JOIN badge_definitions d ON d.slug = a.badge_slug
    WHERE a.wallet_address = ANY(${unique})
      AND a.revoked_at IS NULL
    ORDER BY d.sort_order ASC, a.awarded_at DESC, a.created_at DESC
  `) as BadgeAwardJoinedRow[];
  for (const r of rows) {
    const award = toBadgeAward(r, siteOrigin);
    const list = out.get(award.walletAddress);
    if (list) list.push(award);
    else out.set(award.walletAddress, [award]);
  }
  return out;
}

export async function badgeAudit(
  action: string,
  target: string,
  actor: string,
  details?: unknown,
): Promise<void> {
  if (!hasDatabaseUrl()) return;
  await sql`
    INSERT INTO badge_audit_log (action, target, actor, details)
    VALUES (${action}, ${target}, ${actor}, ${details !== undefined ? JSON.stringify(details) : null})
  `;
}
