/**
 * Shared badge schema, validation, and geometric SVG emblem builders.
 *
 * Runtime-agnostic on purpose: this module has ZERO imports so it can be
 * shared verbatim by the Vite client and Netlify Functions runtime.
 */

export const BADGE_ICONS = [
  "weekly-honor",
  "grand-honor",
  "collectors-cup",
  "trophy",
  "diamond",
  "star",
  "shield",
  "circuit",
] as const;

export type BadgeIconId = (typeof BADGE_ICONS)[number];

export interface BadgeDefinition {
  slug: string;
  name: string;
  shortName: string;
  eventSlug: string | null;
  eventName: string | null;
  issuer: string;
  issuerUrl: string | null;
  description: string;
  icon: BadgeIconId;
  accentColor: string;
  artworkKey: string | null;
  artworkUrl: string;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface BadgeAward {
  id: string;
  badgeSlug: string;
  walletAddress: string;
  name: string;
  shortName: string;
  eventSlug: string | null;
  eventName: string | null;
  issuer: string;
  issuerUrl: string | null;
  description: string;
  icon: BadgeIconId;
  accentColor: string;
  artworkUrl: string;
  sortOrder: number;
  awardedAt: string;
  note: string | null;
  workTitle: string | null;
  workUrl: string | null;
}

export interface AdminBadgeAward extends BadgeAward {
  awardedBy: string;
  createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
  revokedBy: string | null;
  revokeReason: string | null;
}

export interface BadgeAuditEntry {
  id: number;
  action: string;
  target: string;
  actor: string;
  details: unknown;
  createdAt: string;
}

export interface ShareBadgeItem {
  slug: string;
  shortName: string;
  note?: string | null;
  icon: BadgeIconId;
  accentColor: string;
}

// ── Validation helpers ───────────────────────────────────────────────

export const TZ_ADDRESS_RE =
  /^(tz[123][1-9A-HJ-NP-Za-km-z]{33}|KT1[1-9A-HJ-NP-Za-km-z]{33})$/;

export const BADGE_SLUG_RE = /^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$/;
export const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export function isValidTezosAddress(addr: string): boolean {
  return TZ_ADDRESS_RE.test(addr.trim());
}

export function isValidBadgeSlug(slug: string): boolean {
  return BADGE_SLUG_RE.test(slug.trim());
}

export function isValidHexColor(color: string): boolean {
  return HEX_COLOR_RE.test(color.trim());
}

export function isBadgeIconId(value: string): value is BadgeIconId {
  return (BADGE_ICONS as readonly string[]).includes(value);
}

export function sanitizeSafeHttpUrl(
  url: string | null | undefined,
): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > 500) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function formatBadgeChipLabel(badge: {
  shortName: string;
  note?: string | null;
}): string {
  const base = badge.shortName.trim();
  const note = badge.note?.trim();
  const full = note ? `${base} · ${note}` : base;
  return full.length > 26 ? `${full.slice(0, 25)}…` : full;
}

// ── Built-in geometric punk-terminal SVG emblems ─────────────────────

function safeSvgColor(color: string | undefined): string {
  if (color && HEX_COLOR_RE.test(color.trim())) return color.trim();
  return "#00ffc8";
}

/**
 * Inner SVG shapes for a 24x24 viewBox emblem.
 * Shared verbatim by React `<BadgeEmblem>`, `/api/v1/badges/art/:slug.svg`,
 * and server OG share cards (Resvg).
 */
export function getBadgeEmblemInnerSvg(
  icon: BadgeIconId,
  rawColor?: string,
): string {
  const c = safeSvgColor(rawColor);
  switch (icon) {
    case "grand-honor":
      return [
        `<polygon points="12,1.8 19.2,4.8 22.2,12 19.2,19.2 12,22.2 4.8,19.2 1.8,12 4.8,4.8" stroke="${c}" stroke-width="1.6" fill="${c}" fill-opacity="0.14"/>`,
        `<path d="M7.5 9.2L9.6 11.2L12 6.8L14.4 11.2L16.5 9.2L15.8 14.5H8.2L7.5 9.2Z" stroke="${c}" stroke-width="1.4" stroke-linejoin="miter" fill="${c}" fill-opacity="0.28"/>`,
        `<line x1="8.2" y1="16.8" x2="15.8" y2="16.8" stroke="${c}" stroke-width="1.5"/>`,
        `<line x1="12" y1="18.2" x2="12" y2="20" stroke="${c}" stroke-width="1.4"/>`,
      ].join("");
    case "weekly-honor":
      return [
        `<polygon points="12,2 20.6,7 20.6,17 12,22 3.4,17 3.4,7" stroke="${c}" stroke-width="1.6" fill="${c}" fill-opacity="0.14"/>`,
        `<polygon points="12,6.8 16.8,12 12,17.2 7.2,12" stroke="${c}" stroke-width="1.4" fill="${c}" fill-opacity="0.26"/>`,
        `<circle cx="12" cy="12" r="1.4" fill="${c}"/>`,
        `<line x1="12" y1="2" x2="12" y2="4.4" stroke="${c}" stroke-width="1.4"/>`,
        `<line x1="12" y1="19.6" x2="12" y2="22" stroke="${c}" stroke-width="1.4"/>`,
      ].join("");
    case "collectors-cup":
      return [
        `<polygon points="6.2,4.5 17.8,4.5 15.6,12.2 12,14.4 8.4,12.2" stroke="${c}" stroke-width="1.6" stroke-linejoin="miter" fill="${c}" fill-opacity="0.18"/>`,
        `<path d="M6.6 6.2H3.8L4.9 10.6H7.6" stroke="${c}" stroke-width="1.4" fill="none"/>`,
        `<path d="M17.4 6.2H20.2L19.1 10.6H16.4" stroke="${c}" stroke-width="1.4" fill="none"/>`,
        `<line x1="12" y1="14.4" x2="12" y2="18.2" stroke="${c}" stroke-width="1.6"/>`,
        `<polygon points="7.5,20.5 9.2,18.2 14.8,18.2 16.5,20.5" stroke="${c}" stroke-width="1.5" fill="${c}" fill-opacity="0.25"/>`,
      ].join("");
    case "trophy":
      return [
        `<rect x="6.5" y="4" width="11" height="8.5" stroke="${c}" stroke-width="1.6" fill="${c}" fill-opacity="0.16"/>`,
        `<path d="M6.5 5.5H3.5V9.5H6.5" stroke="${c}" stroke-width="1.4" fill="none"/>`,
        `<path d="M17.5 5.5H20.5V9.5H17.5" stroke="${c}" stroke-width="1.4" fill="none"/>`,
        `<line x1="12" y1="12.5" x2="12" y2="17.5" stroke="${c}" stroke-width="1.6"/>`,
        `<rect x="7" y="17.5" width="10" height="2.8" stroke="${c}" stroke-width="1.5" fill="${c}" fill-opacity="0.24"/>`,
      ].join("");
    case "diamond":
      return [
        `<polygon points="7,4.5 17,4.5 21.5,10 12,20.5 2.5,10" stroke="${c}" stroke-width="1.6" fill="${c}" fill-opacity="0.14"/>`,
        `<line x1="2.5" y1="10" x2="21.5" y2="10" stroke="${c}" stroke-width="1.2"/>`,
        `<polyline points="7,4.5 12,10 17,4.5" stroke="${c}" stroke-width="1.2" fill="none"/>`,
        `<line x1="12" y1="10" x2="12" y2="20.5" stroke="${c}" stroke-width="1.2"/>`,
      ].join("");
    case "shield":
      return [
        `<polygon points="12,2.5 20,5.6 19.2,13.6 12,21.5 4.8,13.6 4,5.6" stroke="${c}" stroke-width="1.6" fill="${c}" fill-opacity="0.14"/>`,
        `<polygon points="12,6.4 16.4,8.2 15.8,12.8 12,17.1 8.2,12.8 7.6,8.2" stroke="${c}" stroke-width="1.2" fill="${c}" fill-opacity="0.22"/>`,
        `<line x1="12" y1="8.8" x2="12" y2="14.2" stroke="${c}" stroke-width="1.4"/>`,
      ].join("");
    case "circuit":
      return [
        `<rect x="6" y="6" width="12" height="12" stroke="${c}" stroke-width="1.6" fill="${c}" fill-opacity="0.14"/>`,
        `<rect x="9.5" y="9.5" width="5" height="5" stroke="${c}" stroke-width="1.3" fill="${c}" fill-opacity="0.28"/>`,
        `<line x1="9" y1="2.5" x2="9" y2="6" stroke="${c}" stroke-width="1.4"/>`,
        `<line x1="15" y1="2.5" x2="15" y2="6" stroke="${c}" stroke-width="1.4"/>`,
        `<line x1="9" y1="18" x2="9" y2="21.5" stroke="${c}" stroke-width="1.4"/>`,
        `<line x1="15" y1="18" x2="15" y2="21.5" stroke="${c}" stroke-width="1.4"/>`,
        `<line x1="2.5" y1="9" x2="6" y2="9" stroke="${c}" stroke-width="1.4"/>`,
        `<line x1="2.5" y1="15" x2="6" y2="15" stroke="${c}" stroke-width="1.4"/>`,
        `<line x1="18" y1="9" x2="21.5" y2="9" stroke="${c}" stroke-width="1.4"/>`,
        `<line x1="18" y1="15" x2="21.5" y2="15" stroke="${c}" stroke-width="1.4"/>`,
      ].join("");
    case "star":
    default:
      return [
        `<polygon points="12,2.2 14.9,8.7 21.8,9.4 16.6,14 18.1,20.8 12,17.2 5.9,20.8 7.4,14 2.2,9.4 9.1,8.7" stroke="${c}" stroke-width="1.5" stroke-linejoin="miter" fill="${c}" fill-opacity="0.18"/>`,
        `<circle cx="12" cy="12.2" r="1.8" fill="${c}"/>`,
      ].join("");
  }
}

/** Standalone SVG badge icon served at /api/v1/badges/art/:slug.svg */
export function buildBadgeSvg(icon: BadgeIconId, rawColor?: string): string {
  const c = safeSvgColor(rawColor);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24" fill="none"><rect x="0.5" y="0.5" width="23" height="23" rx="3" fill="#0d0d0d" stroke="${c}" stroke-opacity="0.4"/>${getBadgeEmblemInnerSvg(icon, c)}</svg>`;
}
