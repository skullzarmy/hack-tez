/**
 * Batch Buyer — loads any objkt collection (with preflight guard + pagination
 * for massive contracts like HEN), lets users allocate editions across tokens
 * in ascending price order, verifies every ask on chain against TzKT bigmaps,
 * and packs buys into gas-safe batches (1 signature for typical collections).
 *
 * Scope (v0.1):
 *  - Mainnet only.
 *  - XTZ-denominated fixed-price asks/swaps only.
 *  - Supported contracts: objkt v1/v4/v6/v6.1/v6.2, teia v1, hen v2.
 */
import type { DAppClient } from "@tezos-x/octez.connect-sdk";
import config from "../config/tezos";
import {
    gatewayUri,
    mutezToTez,
    OBJKT_GRAPHQL,
    type PreparedOp,
    submitBatch,
    tezToMutez,
} from "./bulkRelist";
import { OBJKT_SOURCE_CONTRACTS } from "./marketplaces/objkt";
import { TEIA_CONTRACTS } from "./marketplaces/teia";

export { gatewayUri, mutezToTez, tezToMutez };

const TZKT = "https://api.tzkt.io";
const DOMAINS_GRAPHQL = config.domainsGraphql || "https://api.tezos.domains/graphql";

// ---------------------------------------------------------------------------
// Thresholds & batching constants
// ---------------------------------------------------------------------------

export const AUTO_LOAD_ITEM_LIMIT = 200;
export const MAX_LOAD_ALL_LIMIT = 500;
export const HEAVY_CONTRACT_THRESHOLD = 2000;
export const DEFAULT_PAGE_SIZE = 100;

/** Default op cap per wallet signature. Mainnet hardBlockGasLimit is 1,040,000;
 *  objkt v6.2 fulfill_ask measured ~14.7k gas (no ref) / ~16.9k (with ref), so
 *  55 ops lands comfortably under the block gas cap in 1 signature. */
export const DEFAULT_MAX_OPS_PER_BATCH = 55;
export const BATCH_GAS_CAP = 980_000;

const EST_GAS_V6_NO_REF = 15_200;
const EST_GAS_V6_WITH_REF = 17_200;
const EST_GAS_LEGACY = 18_000;

// ---------------------------------------------------------------------------
// Supported marketplace contracts
// ---------------------------------------------------------------------------

export const BUY_MARKETPLACES = {
    OBJKT_V62: OBJKT_SOURCE_CONTRACTS.V62,
    OBJKT_V61: OBJKT_SOURCE_CONTRACTS.V61,
    OBJKT_V6: OBJKT_SOURCE_CONTRACTS.V6,
    OBJKT_V4: OBJKT_SOURCE_CONTRACTS.V4,
    OBJKT_V1: OBJKT_SOURCE_CONTRACTS.V1,
    TEIA_V1: TEIA_CONTRACTS.TEIAV1,
    HEN_V2: TEIA_CONTRACTS.HENV2,
} as const;

const SUPPORTED_BUY_SET = new Set<string>(Object.values(BUY_MARKETPLACES));

const MULTI_EDITION_SET = new Set<string>([
    BUY_MARKETPLACES.OBJKT_V62,
    BUY_MARKETPLACES.OBJKT_V61,
    BUY_MARKETPLACES.OBJKT_V6,
]);

const BIGMAP_BY_MARKETPLACE: Record<string, number> = {
    [BUY_MARKETPLACES.OBJKT_V62]: 684371,
    [BUY_MARKETPLACES.OBJKT_V61]: 591024,
    [BUY_MARKETPLACES.OBJKT_V6]: 574013,
    [BUY_MARKETPLACES.OBJKT_V4]: 103258,
    [BUY_MARKETPLACES.OBJKT_V1]: 5909,
    [BUY_MARKETPLACES.TEIA_V1]: 90366,
    [BUY_MARKETPLACES.HEN_V2]: 6072,
};

export function isSupportedBuyMarketplace(contract: string): boolean {
    return SUPPORTED_BUY_SET.has(contract);
}

export function supportsMultiEditionBuy(contract: string): boolean {
    return MULTI_EDITION_SET.has(contract);
}

// ---------------------------------------------------------------------------
// Address & URL parsing
// ---------------------------------------------------------------------------

const TEZOS_ADDR_RE = /^(tz[1-4]|KT1)[1-9A-HJ-NP-Za-km-z]{33}$/;
const IMPLICIT_ADDR_RE = /^tz[1-4][1-9A-HJ-NP-Za-km-z]{33}$/;
const KT1_RE = /^KT1[1-9A-HJ-NP-Za-km-z]{33}$/;
const SLUG_RE = /^[a-zA-Z0-9._-]+$/;
const TEZ_DOMAIN_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.tez$/i;
const HACK_LABEL_PREFIX_RE = /^[a-z0-9-]+$/i;

export function isValidTezosAddress(addr: string): boolean {
    return TEZOS_ADDR_RE.test(addr.trim());
}

export function isValidImplicitAddress(addr: string): boolean {
    return IMPLICIT_ADDR_RE.test(addr.trim());
}

export function isValidKt1(addr: string): boolean {
    return KT1_RE.test(addr.trim());
}

export function isTezDomain(input: string): boolean {
    return TEZ_DOMAIN_RE.test(input.trim());
}

export type ParsedCollectionInput =
    | { kind: "contract"; contract: string; ref: string | null }
    | { kind: "slug"; slug: string; ref: string | null };

export type ParsedObjktInput =
    | { kind: "contract"; contract: string; ref: string | null }
    | { kind: "slug"; slug: string; ref: string | null }
    | { kind: "token"; contract: string; tokenId: string; ref: string | null }
    | { kind: "wallet"; address: string; ref: string | null }
    | { kind: "domain"; domain: string; isHackTez: boolean; ref: string | null }
    | { kind: "search"; query: string };

const HEN_CONTRACT = "KT1RJ6PbjHpwc3M5rw5s2Nbmefwbuwbdxton";

/** Parse a unified omni-search input: objkt token/collection/profile URL, hacktez URL, KT1, KT1/id, tz address, .tez/.hack.tez domain, or search query. */
export function parseObjktInput(raw: string): ParsedObjktInput | null {
    const trimmed = raw.trim();
    if (!trimmed) return null;

    const looksLikeUrl =
        trimmed.startsWith("http://") ||
        trimmed.startsWith("https://") ||
        trimmed.startsWith("objkt.com/") ||
        trimmed.startsWith("www.objkt.com/") ||
        trimmed.startsWith("hacktez.com/") ||
        trimmed.startsWith("www.hacktez.com/");

    if (looksLikeUrl) {
        const normalized = trimmed.startsWith("http") ? trimmed : `https://${trimmed}`;
        let url: URL;
        try {
            url = new URL(normalized);
        } catch {
            return { kind: "search", query: trimmed };
        }
        const rawRef = url.searchParams.get("ref")?.trim() ?? "";
        const ref = isValidTezosAddress(rawRef) ? rawRef : null;
        const host = url.hostname.toLowerCase();

        // hacktez.com/u/<label> -> <label>.hack.tez
        if (host.endsWith("hacktez.com")) {
            const uMatch = url.pathname.match(/^\/u\/([^/?#]+)/i);
            if (uMatch?.[1]) {
                let label = uMatch[1];
                try {
                    label = decodeURIComponent(label);
                } catch {
                    // keep raw
                }
                const clean = label.toLowerCase().replace(/\.hack\.tez$/i, "");
                if (clean && HACK_LABEL_PREFIX_RE.test(clean)) {
                    return { kind: "domain", domain: `${clean}.hack.tez`, isHackTez: true, ref };
                }
            }
        }

        // objkt.com/tokens/KT1.../123 or objkt.com/asset/KT1.../123
        const tokMatch = url.pathname.match(/\/(?:tokens?|assets?)\/([^/?#]+)\/([^/?#]+)/i);
        if (tokMatch?.[1] && tokMatch?.[2]) {
            let contractSeg = tokMatch[1];
            let idSeg = tokMatch[2];
            try {
                contractSeg = decodeURIComponent(contractSeg);
                idSeg = decodeURIComponent(idSeg);
            } catch {
                // keep raw segments
            }
            if (contractSeg.toLowerCase() === "hicetnunc") {
                return { kind: "token", contract: HEN_CONTRACT, tokenId: idSeg, ref };
            }
            if (isValidKt1(contractSeg)) {
                return { kind: "token", contract: contractSeg, tokenId: idSeg, ref };
            }
        }

        // objkt.com/users/<tz|domain> or objkt.com/profile/<tz|domain>
        const profileMatch = url.pathname.match(/\/(?:users?|profile)\/([^/?#]+)/i);
        if (profileMatch?.[1]) {
            let seg = profileMatch[1];
            try {
                seg = decodeURIComponent(seg);
            } catch {
                // keep raw
            }
            if (isValidImplicitAddress(seg)) {
                return { kind: "wallet", address: seg, ref };
            }
            if (isTezDomain(seg)) {
                const lower = seg.toLowerCase();
                return { kind: "domain", domain: lower, isHackTez: lower.endsWith(".hack.tez"), ref };
            }
        }

        const colMatch = url.pathname.match(/\/collections?\/([^/?#]+)/i);
        if (colMatch?.[1]) {
            let segment = colMatch[1];
            try {
                segment = decodeURIComponent(segment);
            } catch {
                // keep raw segment
            }
            if (isValidKt1(segment)) {
                return { kind: "contract", contract: segment, ref };
            }
            if (SLUG_RE.test(segment)) {
                return { kind: "slug", slug: segment, ref };
            }
        }
        return { kind: "search", query: trimmed };
    }

    // Bare KT1/tokenId or KT1:tokenId
    const bareTokMatch = trimmed.match(/^(KT1[1-9A-HJ-NP-Za-km-z]{33})[/:](\d+)$/);
    if (bareTokMatch?.[1] && bareTokMatch?.[2]) {
        return { kind: "token", contract: bareTokMatch[1], tokenId: bareTokMatch[2], ref: null };
    }

    if (isValidKt1(trimmed)) {
        return { kind: "contract", contract: trimmed, ref: null };
    }

    if (isValidImplicitAddress(trimmed)) {
        return { kind: "wallet", address: trimmed, ref: null };
    }

    if (isTezDomain(trimmed)) {
        const lower = trimmed.toLowerCase();
        return { kind: "domain", domain: lower, isHackTez: lower.endsWith(".hack.tez"), ref: null };
    }

    return { kind: "search", query: trimmed };
}

export function parseCollectionInput(raw: string): ParsedCollectionInput | null {
    const trimmed = raw.trim();
    if (!trimmed) return null;

    const looksLikeUrl =
        trimmed.startsWith("http://") ||
        trimmed.startsWith("https://") ||
        trimmed.startsWith("objkt.com/") ||
        trimmed.startsWith("www.objkt.com/");

    if (looksLikeUrl) {
        const normalized = trimmed.startsWith("http") ? trimmed : `https://${trimmed}`;
        let url: URL;
        try {
            url = new URL(normalized);
        } catch {
            return null;
        }
        const rawRef = url.searchParams.get("ref")?.trim() ?? "";
        const ref = isValidTezosAddress(rawRef) ? rawRef : null;
        const match = url.pathname.match(/\/collections?\/([^/?#]+)/i);
        if (!match?.[1]) return null;
        let segment = match[1];
        try {
            segment = decodeURIComponent(segment);
        } catch {
            // keep raw segment if malformed percent-encoding
        }
        if (isValidKt1(segment)) {
            return { kind: "contract", contract: segment, ref };
        }
        if (SLUG_RE.test(segment)) {
            return { kind: "slug", slug: segment, ref };
        }
        return null;
    }

    if (isValidKt1(trimmed)) {
        return { kind: "contract", contract: trimmed, ref: null };
    }
    if (SLUG_RE.test(trimmed)) {
        return { kind: "slug", slug: trimmed, ref: null };
    }
    return null;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ServerSort = "pk-asc" | "pk-desc" | "price-asc" | "price-desc";
export type MarketScope = "all" | "primary" | "secondary";

export interface CollectionPreflight {
    contract: string;
    name: string;
    description: string | null;
    items: number;
    editions: number;
    activeListingCount: number;
    floorPriceMutez: string | null;
    logo: string | null;
    path: string | null;
    creatorAddress: string | null;
}

export interface ServerQueryOptions {
    contract: string;
    buyerAddress: string | null;
    limit: number;
    offset: number;
    listedOnly: boolean;
    creatorAddress?: string;
    sellerAddress?: string;
    nameSearch?: string;
    maxPriceMutez?: string | null;
    sort: ServerSort;
    collectionName?: string | null;
    collectionCreator?: string | null;
    signal?: AbortSignal;
}

export interface BuyableListing {
    id: string;
    bigmapKey: string;
    priceMutez: string;
    amountLeft: number;
    sellerAddress: string;
    marketplaceContract: string;
    startTime: string | null;
    expiry: string | null;
    targetAddress: string | null;
    /** True when the seller wallet matches the token's artist/creator wallet. */
    isPrimary: boolean;
}

export interface CollectionToken {
    pk: number;
    tokenId: string;
    fa2: string;
    name: string;
    displayUri: string | null;
    thumbnailUri: string | null;
    mime: string | null;
    supply: number;
    ownedQty: number;
    listings: BuyableListing[];
    maxBuyable: number;
    floorMutez: string | null;
    hasOwnListingOnly: boolean;
    hasUnsupportedListingOnly: boolean;
    collectionName: string | null;
    creators: string[];
}

export interface AllocationLeg {
    listing: BuyableListing;
    editions: number;
    subtotalMutez: bigint;
}

export interface TokenAllocation {
    token: CollectionToken;
    requestedQty: number;
    filledQty: number;
    totalMutez: bigint;
    legs: AllocationLeg[];
}

export interface PlannedBuyItem {
    token: CollectionToken;
    listing: BuyableListing;
    editions: number;
    unitPriceMutez: string;
    totalMutez: string;
    referrerApplied: boolean;
    op: PreparedOp;
    estGas: number;
}

export interface PlannedBuyBatch {
    label: string;
    ops: PreparedOp[];
    items: PlannedBuyItem[];
    totalMutez: string;
    totalEditions: number;
    estGas: number;
}

export interface BatchBuyPlan {
    batches: PlannedBuyBatch[];
    allItems: PlannedBuyItem[];
    totalOps: number;
    totalEditions: number;
    totalTokens: number;
    totalMutez: string;
    notes: string[];
    maxOpsPerBatch: number;
}

// ---------------------------------------------------------------------------
// GraphQL helpers
// ---------------------------------------------------------------------------

async function postObjktGraphql<T>(
    query: string,
    variables: Record<string, unknown>,
    signal?: AbortSignal,
): Promise<T> {
    const res = await fetch(OBJKT_GRAPHQL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query, variables }),
        signal,
    });
    if (!res.ok) {
        throw new Error(`objkt API returned ${res.status}`);
    }
    const json = (await res.json()) as {
        data?: T;
        errors?: Array<{ message: string }>;
    };
    if (json.errors?.length) {
        throw new Error(json.errors[0].message);
    }
    if (!json.data) {
        throw new Error("objkt API returned empty data");
    }
    return json.data;
}

interface RawFaRow {
    contract: string;
    name: string | null;
    description: string | null;
    items: number | null;
    editions: number | null;
    active_listing: number | null;
    floor_price: string | number | null;
    logo: string | null;
    path: string | null;
    creator_address: string | null;
}

const PREFLIGHT_BY_CONTRACT_QUERY = /* GraphQL */ `
  query CollectionPreflightByContract($fa: String!) {
    fa_by_pk(contract: $fa) {
      contract
      name
      description
      items
      editions
      active_listing
      floor_price
      logo
      path
      creator_address
    }
  }
`;

const PREFLIGHT_BY_SLUG_QUERY = /* GraphQL */ `
  query CollectionPreflightBySlug($slug: String!) {
    fa(where: { path: { _eq: $slug } }, limit: 1) {
      contract
      name
      description
      items
      editions
      active_listing
      floor_price
      logo
      path
      creator_address
    }
  }
`;

const SEARCH_COLLECTIONS_QUERY = /* GraphQL */ `
  query SearchCollections($q: String!) {
    fa(
      where: {
        live: { _eq: true }
        _or: [{ name: { _ilike: $q } }, { path: { _ilike: $q } }]
      }
      order_by: [{ volume_total: desc_nulls_last }, { items: desc_nulls_last }]
      limit: 8
    ) {
      contract
      name
      description
      items
      editions
      active_listing
      floor_price
      logo
      path
      creator_address
    }
  }
`;

function normalizePreflight(row: RawFaRow): CollectionPreflight {
    const floor =
        row.floor_price !== null && row.floor_price !== undefined
            ? String(row.floor_price)
            : null;
    return {
        contract: row.contract,
        name: row.name?.trim() || `${row.contract.slice(0, 7)}…${row.contract.slice(-4)}`,
        description: row.description ?? null,
        items: Number(row.items ?? 0),
        editions: Number(row.editions ?? 0),
        activeListingCount: Number(row.active_listing ?? 0),
        floorPriceMutez: floor,
        logo: row.logo ?? null,
        path: row.path ?? null,
        creatorAddress: row.creator_address ?? null,
    };
}

/** Search objkt collections by name or slug path. */
export async function searchCollections(
    query: string,
    signal?: AbortSignal,
): Promise<CollectionPreflight[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const data = await postObjktGraphql<{ fa: RawFaRow[] }>(
        SEARCH_COLLECTIONS_QUERY,
        { q: `%${trimmed}%` },
        signal,
    );
    return (data.fa ?? []).map(normalizePreflight);
}

/** Fast metadata-only preflight — never fetches tokens. */
export async function fetchCollectionPreflight(
    parsed: ParsedCollectionInput,
    signal?: AbortSignal,
): Promise<CollectionPreflight> {
    if (parsed.kind === "contract") {
        const data = await postObjktGraphql<{ fa_by_pk: RawFaRow | null }>(
            PREFLIGHT_BY_CONTRACT_QUERY,
            { fa: parsed.contract },
            signal,
        );
        if (!data.fa_by_pk) {
            throw new Error(`Collection ${parsed.contract} not found on objkt.`);
        }
        return normalizePreflight(data.fa_by_pk);
    }

    const data = await postObjktGraphql<{ fa: RawFaRow[] }>(
        PREFLIGHT_BY_SLUG_QUERY,
        { slug: parsed.slug },
        signal,
    );
    const row = data.fa?.[0];
    if (!row) {
        throw new Error(`Collection "${parsed.slug}" not found on objkt. Try pasting the KT1 contract address.`);
    }
    return normalizePreflight(row);
}

// ---------------------------------------------------------------------------
// Paginated token fetcher
// ---------------------------------------------------------------------------

interface RawTokenListing {
    id: number | string;
    bigmap_key: number | string | null;
    price: number | string;
    amount_left: number | null;
    seller_address: string;
    marketplace_contract: string;
    currency_id: number;
    start_time: string | null;
    expiry: string | null;
    target_address: string | null;
}

interface RawCollectionToken {
    pk: number;
    token_id: string;
    fa_contract?: string;
    name: string | null;
    display_uri: string | null;
    thumbnail_uri: string | null;
    mime: string | null;
    supply: number | null;
    fa?: { name: string | null; creator_address: string | null } | null;
    creators?: Array<{ creator_address: string | null }>;
    holders?: Array<{ quantity: number }>;
    listings_active: RawTokenListing[];
}

const TOKEN_PAGE_WITH_BUYER_QUERY = /* GraphQL */ `
  query CollectionTokensWithBuyer(
    $where: token_bool_exp!
    $orderBy: [token_order_by!]
    $limit: Int!
    $offset: Int!
    $buyer: String!
  ) {
    token(where: $where, order_by: $orderBy, limit: $limit, offset: $offset) {
      pk
      token_id
      name
      display_uri
      thumbnail_uri
      mime
      supply
      creators {
        creator_address
      }
      holders(where: { holder_address: { _eq: $buyer }, quantity: { _gt: 0 } }) {
        quantity
      }
      listings_active(
        where: { currency_id: { _eq: 1 }, amount_left: { _gt: 0 } }
        order_by: { price: asc }
      ) {
        id
        bigmap_key
        price
        amount_left
        seller_address
        marketplace_contract
        currency_id
        start_time
        expiry
        target_address
      }
    }
  }
`;

const TOKEN_PAGE_NO_BUYER_QUERY = /* GraphQL */ `
  query CollectionTokensNoBuyer(
    $where: token_bool_exp!
    $orderBy: [token_order_by!]
    $limit: Int!
    $offset: Int!
  ) {
    token(where: $where, order_by: $orderBy, limit: $limit, offset: $offset) {
      pk
      token_id
      name
      display_uri
      thumbnail_uri
      mime
      supply
      creators {
        creator_address
      }
      listings_active(
        where: { currency_id: { _eq: 1 }, amount_left: { _gt: 0 } }
        order_by: { price: asc }
      ) {
        id
        bigmap_key
        price
        amount_left
        seller_address
        marketplace_contract
        currency_id
        start_time
        expiry
        target_address
      }
    }
  }
`;

const SINGLE_TOKEN_WITH_BUYER_QUERY = /* GraphQL */ `
  query SingleTokenWithBuyer($fa: String!, $tid: String!, $buyer: String!) {
    token(where: { fa_contract: { _eq: $fa }, token_id: { _eq: $tid } }, limit: 1) {
      pk
      token_id
      fa_contract
      name
      display_uri
      thumbnail_uri
      mime
      supply
      fa {
        name
        creator_address
      }
      creators {
        creator_address
      }
      holders(where: { holder_address: { _eq: $buyer }, quantity: { _gt: 0 } }) {
        quantity
      }
      listings_active(
        where: { currency_id: { _eq: 1 }, amount_left: { _gt: 0 } }
        order_by: { price: asc }
      ) {
        id
        bigmap_key
        price
        amount_left
        seller_address
        marketplace_contract
        currency_id
        start_time
        expiry
        target_address
      }
    }
  }
`;

const SINGLE_TOKEN_NO_BUYER_QUERY = /* GraphQL */ `
  query SingleTokenNoBuyer($fa: String!, $tid: String!) {
    token(where: { fa_contract: { _eq: $fa }, token_id: { _eq: $tid } }, limit: 1) {
      pk
      token_id
      fa_contract
      name
      display_uri
      thumbnail_uri
      mime
      supply
      fa {
        name
        creator_address
      }
      creators {
        creator_address
      }
      listings_active(
        where: { currency_id: { _eq: 1 }, amount_left: { _gt: 0 } }
        order_by: { price: asc }
      ) {
        id
        bigmap_key
        price
        amount_left
        seller_address
        marketplace_contract
        currency_id
        start_time
        expiry
        target_address
      }
    }
  }
`;

function buildOrderBy(sort: ServerSort): Array<Record<string, string>> {
    switch (sort) {
        case "pk-desc":
            return [{ pk: "desc" }];
        case "price-asc":
            return [{ lowest_ask: "asc_nulls_last" }, { pk: "asc" }];
        case "price-desc":
            return [{ lowest_ask: "desc_nulls_last" }, { pk: "asc" }];
        default:
            return [{ pk: "asc" }];
    }
}

function normalizeToken(
    row: RawCollectionToken,
    fa2: string,
    buyerAddress: string | null,
    nowMs: number,
    collectionName?: string | null,
    collectionCreator?: string | null,
): CollectionToken {
    const ownedQty = row.holders?.[0]?.quantity ?? 0;
    const rawListings = row.listings_active ?? [];
    const creators = (row.creators ?? [])
        .map((c) => c.creator_address)
        .filter((a): a is string => !!a);
    const creatorSet = new Set(creators);
    if (creatorSet.size === 0 && collectionCreator) {
        creatorSet.add(collectionCreator);
    }

    const buyable: BuyableListing[] = [];
    let sawOwnListing = false;
    let sawUnsupported = false;

    for (const l of rawListings) {
        if (l.bigmap_key === null || l.bigmap_key === undefined) continue;
        const left = Number(l.amount_left ?? 0);
        if (left <= 0) continue;

        if (l.start_time) {
            const startMs = Date.parse(l.start_time);
            if (Number.isFinite(startMs) && startMs > nowMs) continue;
        }
        if (l.expiry) {
            const expMs = Date.parse(l.expiry);
            if (Number.isFinite(expMs) && expMs <= nowMs) continue;
        }
        if (l.target_address && l.target_address !== buyerAddress) continue;

        if (!isSupportedBuyMarketplace(l.marketplace_contract)) {
            sawUnsupported = true;
            continue;
        }
        if (buyerAddress && l.seller_address === buyerAddress) {
            sawOwnListing = true;
            continue;
        }

        buyable.push({
            id: `${l.marketplace_contract}:${String(l.bigmap_key)}`,
            bigmapKey: String(l.bigmap_key),
            priceMutez: String(l.price),
            amountLeft: left,
            sellerAddress: l.seller_address,
            marketplaceContract: l.marketplace_contract,
            startTime: l.start_time ?? null,
            expiry: l.expiry ?? null,
            targetAddress: l.target_address ?? null,
            isPrimary: creatorSet.has(l.seller_address),
        });
    }

    buyable.sort((a, b) => {
        const pa = BigInt(a.priceMutez || "0");
        const pb = BigInt(b.priceMutez || "0");
        return pa < pb ? -1 : pa > pb ? 1 : 0;
    });

    const maxBuyable = buyable.reduce((sum, l) => sum + l.amountLeft, 0);
    const floorMutez = buyable.length > 0 ? buyable[0].priceMutez : null;

    return {
        pk: row.pk,
        tokenId: row.token_id,
        fa2,
        name: row.name?.trim() || `Token #${row.token_id}`,
        displayUri: row.display_uri ?? null,
        thumbnailUri: row.thumbnail_uri ?? null,
        mime: row.mime ?? null,
        supply: Number(row.supply ?? 0),
        ownedQty: Number(ownedQty),
        listings: buyable,
        maxBuyable,
        floorMutez,
        hasOwnListingOnly: buyable.length === 0 && sawOwnListing && !sawUnsupported,
        hasUnsupportedListingOnly: buyable.length === 0 && sawUnsupported,
        collectionName: collectionName ?? row.fa?.name?.trim() ?? null,
        creators,
    };
}

/** Filter a token's buyable listings by primary (seller == artist) or secondary (seller != artist). */
export function filterTokenListingsByMarket(
    token: CollectionToken,
    scope: MarketScope,
): {
    listings: BuyableListing[];
    maxBuyable: number;
    floorMutez: string | null;
    floorIsPrimary: boolean | null;
} {
    const listings =
        scope === "primary"
            ? token.listings.filter((l) => l.isPrimary)
            : scope === "secondary"
              ? token.listings.filter((l) => !l.isPrimary)
              : token.listings;
    const maxBuyable = listings.reduce((sum, l) => sum + l.amountLeft, 0);
    const floorMutez = listings.length > 0 ? listings[0].priceMutez : null;
    const floorIsPrimary = listings.length > 0 ? listings[0].isPrimary : null;
    return { listings, maxBuyable, floorMutez, floorIsPrimary };
}

/** Fetch a single token by contract + token_id for quick cross-collection adding. */
export async function fetchSingleToken(
    contract: string,
    tokenId: string,
    buyerAddress: string | null,
    signal?: AbortSignal,
): Promise<CollectionToken | null> {
    const rows = buyerAddress
        ? (
              await postObjktGraphql<{ token: RawCollectionToken[] }>(
                  SINGLE_TOKEN_WITH_BUYER_QUERY,
                  { fa: contract, tid: tokenId, buyer: buyerAddress },
                  signal,
              )
          ).token
        : (
              await postObjktGraphql<{ token: RawCollectionToken[] }>(
                  SINGLE_TOKEN_NO_BUYER_QUERY,
                  { fa: contract, tid: tokenId },
                  signal,
              )
          ).token;
    const row = rows?.[0];
    if (!row) return null;
    return normalizeToken(
        row,
        row.fa_contract ?? contract,
        buyerAddress,
        Date.now(),
        row.fa?.name?.trim() ?? null,
        row.fa?.creator_address ?? null,
    );
}

// ---------------------------------------------------------------------------
// Tezos Domains (.tez / .hack.tez) resolution & search
// ---------------------------------------------------------------------------

export interface ResolvedDomain {
    name: string;
    address: string;
    isHackTez: boolean;
}

async function postDomainsGraphql<T>(
    query: string,
    variables: Record<string, unknown>,
    signal?: AbortSignal,
): Promise<T> {
    const res = await fetch(DOMAINS_GRAPHQL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query, variables }),
        signal,
    });
    if (!res.ok) {
        throw new Error(`Tezos Domains API returned ${res.status}`);
    }
    const json = (await res.json()) as {
        data?: T;
        errors?: Array<{ message: string }>;
    };
    if (json.errors?.length) {
        throw new Error(json.errors[0].message);
    }
    if (!json.data) {
        throw new Error("Tezos Domains API returned empty data");
    }
    return json.data;
}

const RESOLVE_DOMAIN_QUERY = /* GraphQL */ `
  query ResolveDomain($name: String!) {
    domain(name: $name) {
      name
      address
      owner
    }
  }
`;

const SEARCH_HACK_DOMAINS_QUERY = /* GraphQL */ `
  query SearchHackDomains($prefix: String!) {
    domains(
      where: { name: { startsWith: $prefix, endsWith: ".hack.tez" } }
      first: 6
      order: { field: NAME, direction: ASC }
    ) {
      items {
        name
        address
        owner
      }
    }
  }
`;

export async function resolveTezosDomain(
    domainName: string,
    signal?: AbortSignal,
): Promise<ResolvedDomain | null> {
    const name = domainName.trim().toLowerCase();
    if (!name) return null;
    const data = await postDomainsGraphql<{
        domain: { name: string; address: string | null; owner: string } | null;
    }>(RESOLVE_DOMAIN_QUERY, { name }, signal);
    const d = data.domain;
    if (!d) return null;
    const resolved = d.address ?? d.owner;
    if (!resolved) return null;
    return {
        name: d.name,
        address: resolved,
        isHackTez: d.name.toLowerCase().endsWith(".hack.tez"),
    };
}

export async function searchHackTezDomains(
    prefix: string,
    signal?: AbortSignal,
): Promise<ResolvedDomain[]> {
    const clean = prefix.trim().toLowerCase();
    if (!clean || !HACK_LABEL_PREFIX_RE.test(clean)) return [];
    const data = await postDomainsGraphql<{
        domains: {
            items: Array<{ name: string; address: string | null; owner: string }>;
        };
    }>(SEARCH_HACK_DOMAINS_QUERY, { prefix: clean }, signal);
    const out: ResolvedDomain[] = [];
    for (const d of data.domains?.items ?? []) {
        const resolved = d.address ?? d.owner;
        if (!resolved) continue;
        out.push({
            name: d.name,
            address: resolved,
            isHackTez: true,
        });
    }
    return out;
}

// ---------------------------------------------------------------------------
// Artist search, workspace profile & paginated token feed
// ---------------------------------------------------------------------------

export interface ArtistSearchHit {
    address: string;
    alias: string | null;
    tzdomain: string | null;
    hackTezDomain: string | null;
    logo: string | null;
    description: string | null;
}

export interface ArtistWorkspaceInfo extends ArtistSearchHit {
    collections: CollectionPreflight[];
}

export type ArtistFeedMode = "created" | "selling";

export interface ArtistTokenQueryOptions {
    artistAddress: string;
    mode: ArtistFeedMode;
    buyerAddress: string | null;
    limit: number;
    offset: number;
    listedOnly: boolean;
    sort: ServerSort;
    signal?: AbortSignal;
}

interface RawHolderRow {
    address: string;
    alias: string | null;
    tzdomain: string | null;
    logo: string | null;
    description: string | null;
}

const SEARCH_ARTISTS_QUERY = /* GraphQL */ `
  query SearchArtists($q: String!) {
    holder(
      where: { _or: [{ alias: { _ilike: $q } }, { tzdomain: { _ilike: $q } }] }
      limit: 10
    ) {
      address
      alias
      tzdomain
      logo
      description
    }
  }
`;

const ARTIST_WORKSPACE_QUERY = /* GraphQL */ `
  query ArtistWorkspace($addr: String!) {
    holder_by_pk(address: $addr) {
      address
      alias
      tzdomain
      logo
      description
    }
    fa(
      where: { creator_address: { _eq: $addr }, live: { _eq: true } }
      order_by: [{ items: desc_nulls_last }]
      limit: 24
    ) {
      contract
      name
      description
      items
      editions
      active_listing
      floor_price
      logo
      path
      creator_address
    }
  }
`;

const ARTIST_TOKENS_WITH_BUYER_QUERY = /* GraphQL */ `
  query ArtistTokensWithBuyer(
    $where: token_bool_exp!
    $orderBy: [token_order_by!]
    $limit: Int!
    $offset: Int!
    $buyer: String!
  ) {
    token(where: $where, order_by: $orderBy, limit: $limit, offset: $offset) {
      pk
      token_id
      fa_contract
      name
      display_uri
      thumbnail_uri
      mime
      supply
      fa {
        name
        creator_address
      }
      creators {
        creator_address
      }
      holders(where: { holder_address: { _eq: $buyer }, quantity: { _gt: 0 } }) {
        quantity
      }
      listings_active(
        where: { currency_id: { _eq: 1 }, amount_left: { _gt: 0 } }
        order_by: { price: asc }
      ) {
        id
        bigmap_key
        price
        amount_left
        seller_address
        marketplace_contract
        currency_id
        start_time
        expiry
        target_address
      }
    }
  }
`;

const ARTIST_TOKENS_NO_BUYER_QUERY = /* GraphQL */ `
  query ArtistTokensNoBuyer(
    $where: token_bool_exp!
    $orderBy: [token_order_by!]
    $limit: Int!
    $offset: Int!
  ) {
    token(where: $where, order_by: $orderBy, limit: $limit, offset: $offset) {
      pk
      token_id
      fa_contract
      name
      display_uri
      thumbnail_uri
      mime
      supply
      fa {
        name
        creator_address
      }
      creators {
        creator_address
      }
      listings_active(
        where: { currency_id: { _eq: 1 }, amount_left: { _gt: 0 } }
        order_by: { price: asc }
      ) {
        id
        bigmap_key
        price
        amount_left
        seller_address
        marketplace_contract
        currency_id
        start_time
        expiry
        target_address
      }
    }
  }
`;

function scoreArtistHit(qLower: string, hit: ArtistSearchHit): number {
    const alias = (hit.alias ?? "").toLowerCase();
    const tz = (hit.tzdomain ?? "").toLowerCase();
    const hack = (hit.hackTezDomain ?? "").toLowerCase();
    if (alias === qLower || tz === qLower || hack === qLower || hack === `${qLower}.hack.tez`) return 100;
    if (alias.startsWith(qLower) || tz.startsWith(qLower) || hack.startsWith(qLower)) return 80;
    if (alias.includes(qLower) || tz.includes(qLower) || hack.includes(qLower)) return 60;
    return 40;
}

export async function searchArtists(
    query: string,
    signal?: AbortSignal,
): Promise<ArtistSearchHit[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const qLower = trimmed.toLowerCase();

    const [holdersRes, hackRes] = await Promise.all([
        postObjktGraphql<{ holder: RawHolderRow[] }>(
            SEARCH_ARTISTS_QUERY,
            { q: `%${trimmed}%` },
            signal,
        ),
        HACK_LABEL_PREFIX_RE.test(qLower)
            ? searchHackTezDomains(qLower, signal).catch(() => [] as ResolvedDomain[])
            : Promise.resolve([] as ResolvedDomain[]),
    ]);

    const byAddr = new Map<string, ArtistSearchHit>();
    for (const h of holdersRes.holder ?? []) {
        byAddr.set(h.address, {
            address: h.address,
            alias: h.alias ?? null,
            tzdomain: h.tzdomain ?? null,
            hackTezDomain: null,
            logo: h.logo ?? null,
            description: h.description ?? null,
        });
    }
    for (const d of hackRes) {
        const existing = byAddr.get(d.address);
        if (existing) {
            if (!existing.hackTezDomain) existing.hackTezDomain = d.name;
        } else {
            byAddr.set(d.address, {
                address: d.address,
                alias: null,
                tzdomain: null,
                hackTezDomain: d.name,
                logo: null,
                description: null,
            });
        }
    }

    return Array.from(byAddr.values()).sort((a, b) => scoreArtistHit(qLower, b) - scoreArtistHit(qLower, a));
}

export async function fetchArtistWorkspace(
    address: string,
    hackTezDomainHint?: string | null,
    signal?: AbortSignal,
): Promise<ArtistWorkspaceInfo> {
    const data = await postObjktGraphql<{
        holder_by_pk: RawHolderRow | null;
        fa: RawFaRow[];
    }>(ARTIST_WORKSPACE_QUERY, { addr: address }, signal);
    const h = data.holder_by_pk;
    return {
        address,
        alias: h?.alias ?? null,
        tzdomain: h?.tzdomain ?? null,
        hackTezDomain: hackTezDomainHint ?? null,
        logo: h?.logo ?? null,
        description: h?.description ?? null,
        collections: (data.fa ?? []).map(normalizePreflight),
    };
}

export async function fetchArtistTokensPage(
    opts: ArtistTokenQueryOptions,
): Promise<{ tokens: CollectionToken[]; hasMore: boolean; nextOffset: number }> {
    const where: Record<string, unknown> =
        opts.mode === "selling"
            ? {
                  listings: {
                      status: { _eq: "active" },
                      currency_id: { _eq: 1 },
                      amount_left: { _gt: 0 },
                      seller_address: { _eq: opts.artistAddress },
                  },
              }
            : {
                  creators: { creator_address: { _eq: opts.artistAddress } },
                  ...(opts.listedOnly ? { lowest_ask: { _is_null: false } } : {}),
              };

    const orderBy: Array<Record<string, string>> =
        opts.sort === "pk-asc"
            ? [{ pk: "asc" }]
            : opts.sort === "price-asc"
              ? [{ lowest_ask: "asc_nulls_last" }, { pk: "desc" }]
              : opts.sort === "price-desc"
                ? [{ lowest_ask: "desc_nulls_last" }, { pk: "desc" }]
                : [{ pk: "desc" }];

    const limitPlusOne = opts.limit + 1;
    const rawRows = opts.buyerAddress
        ? (
              await postObjktGraphql<{ token: RawCollectionToken[] }>(
                  ARTIST_TOKENS_WITH_BUYER_QUERY,
                  {
                      where,
                      orderBy,
                      limit: limitPlusOne,
                      offset: opts.offset,
                      buyer: opts.buyerAddress,
                  },
                  opts.signal,
              )
          ).token
        : (
              await postObjktGraphql<{ token: RawCollectionToken[] }>(
                  ARTIST_TOKENS_NO_BUYER_QUERY,
                  {
                      where,
                      orderBy,
                      limit: limitPlusOne,
                      offset: opts.offset,
                  },
                  opts.signal,
              )
          ).token;

    const hasMore = rawRows.length > opts.limit;
    const slice = hasMore ? rawRows.slice(0, opts.limit) : rawRows;
    const nowMs = Date.now();
    const tokens = slice.map((r) =>
        normalizeToken(
            r,
            r.fa_contract ?? "",
            opts.buyerAddress,
            nowMs,
            r.fa?.name?.trim() ?? null,
            r.fa?.creator_address ?? null,
        ),
    );
    return {
        tokens,
        hasMore,
        nextOffset: opts.offset + tokens.length,
    };
}

// ---------------------------------------------------------------------------
// Piece search & progressive omni-search orchestrator (inspired by rejkt.xyz)
// ---------------------------------------------------------------------------

const SEARCH_PIECES_BY_NAME_QUERY = /* GraphQL */ `
  query SearchPiecesByName($q: String!) {
    token(
      where: { name: { _ilike: $q }, lowest_ask: { _is_null: false } }
      limit: 12
    ) {
      pk
      token_id
      fa_contract
      name
      display_uri
      thumbnail_uri
      mime
      supply
      fa {
        name
        creator_address
      }
      creators {
        creator_address
      }
      listings_active(
        where: { currency_id: { _eq: 1 }, amount_left: { _gt: 0 } }
        order_by: { price: asc }
      ) {
        id
        bigmap_key
        price
        amount_left
        seller_address
        marketplace_contract
        currency_id
        start_time
        expiry
        target_address
      }
    }
  }
`;

const SEARCH_PIECES_BY_TAG_QUERY = /* GraphQL */ `
  query SearchPiecesByTag($tag: String!) {
    token_tag(
      where: {
        tag: { name: { _eq: $tag } }
        token: { lowest_ask: { _is_null: false } }
      }
      limit: 10
    ) {
      token {
        pk
        token_id
        fa_contract
        name
        display_uri
        thumbnail_uri
        mime
        supply
        fa {
          name
          creator_address
        }
        creators {
          creator_address
        }
        listings_active(
          where: { currency_id: { _eq: 1 }, amount_left: { _gt: 0 } }
          order_by: { price: asc }
        ) {
          id
          bigmap_key
          price
          amount_left
          seller_address
          marketplace_contract
          currency_id
          start_time
          expiry
          target_address
        }
      }
    }
  }
`;

const SINGLE_TAG_RE = /^[a-z0-9_-]{2,32}$/i;

export async function searchPieces(
    query: string,
    buyerAddress: string | null,
    signal?: AbortSignal,
): Promise<{ tokens: CollectionToken[]; timedOut: boolean }> {
    const trimmed = query.trim();
    if (!trimmed) return { tokens: [], timedOut: false };

    const timeoutCtrl = new AbortController();
    let timedOut = false;
    const onParentAbort = () => timeoutCtrl.abort();
    signal?.addEventListener("abort", onParentAbort);
    const timer = setTimeout(() => {
        timedOut = true;
        timeoutCtrl.abort();
    }, 6000);

    try {
        const namePromise = postObjktGraphql<{ token: RawCollectionToken[] }>(
            SEARCH_PIECES_BY_NAME_QUERY,
            { q: `%${trimmed}%` },
            timeoutCtrl.signal,
        ).then((d) => d.token ?? []);

        const tagPromise = SINGLE_TAG_RE.test(trimmed)
            ? postObjktGraphql<{ token_tag: Array<{ token: RawCollectionToken | null }> }>(
                  SEARCH_PIECES_BY_TAG_QUERY,
                  { tag: trimmed.toLowerCase() },
                  timeoutCtrl.signal,
              ).then((d) => (d.token_tag ?? []).map((x) => x.token).filter((x): x is RawCollectionToken => !!x))
            : Promise.resolve([] as RawCollectionToken[]);

        const [nameSettled, tagSettled] = await Promise.allSettled([namePromise, tagPromise]);
        const rawList: RawCollectionToken[] = [];
        if (nameSettled.status === "fulfilled") rawList.push(...nameSettled.value);
        if (tagSettled.status === "fulfilled") rawList.push(...tagSettled.value);

        const nowMs = Date.now();
        const qLower = trimmed.toLowerCase();
        const seen = new Set<string>();
        const out: CollectionToken[] = [];

        for (const r of rawList) {
            const fa2 = r.fa_contract ?? "";
            if (!fa2) continue;
            const key = `${fa2}:${r.token_id}`;
            if (seen.has(key)) continue;
            seen.add(key);
            const tok = normalizeToken(
                r,
                fa2,
                buyerAddress,
                nowMs,
                r.fa?.name?.trim() ?? null,
                r.fa?.creator_address ?? null,
            );
            if (tok.maxBuyable > 0) out.push(tok);
        }

        out.sort((a, b) => {
            const an = a.name.toLowerCase();
            const bn = b.name.toLowerCase();
            const score = (n: string) =>
                n === qLower ? 3 : n.startsWith(qLower) ? 2 : n.includes(qLower) ? 1 : 0;
            return score(bn) - score(an);
        });

        const nameTimedOut = nameSettled.status === "rejected" && timedOut;
        return { tokens: out, timedOut: nameTimedOut };
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onParentAbort);
    }
}

export interface OmniSearchProgress {
    collections?: CollectionPreflight[];
    artists?: ArtistSearchHit[];
    pieces?: CollectionToken[];
    loading: { collections: boolean; artists: boolean; pieces: boolean };
    errors: { collections: string | null; artists: string | null; pieces: string | null };
    piecesTimedOut?: boolean;
}

/** Progressive omni-search streaming collections, artists (+ .hack.tez), and pieces independently. */
export async function runOmniSearch(
    query: string,
    buyerAddress: string | null,
    onProgress: (patch: Partial<OmniSearchProgress>) => void,
    signal?: AbortSignal,
): Promise<void> {
    const trimmed = query.trim();
    if (!trimmed) return;

    const loading = { collections: true, artists: true, pieces: true };
    const errors: { collections: string | null; artists: string | null; pieces: string | null } = {
        collections: null,
        artists: null,
        pieces: null,
    };

    onProgress({
        collections: [],
        artists: [],
        pieces: [],
        loading: { ...loading },
        errors: { ...errors },
        piecesTimedOut: false,
    });

    const colP = searchCollections(trimmed, signal)
        .then((collections) => {
            if (signal?.aborted) return;
            loading.collections = false;
            onProgress({ collections, loading: { ...loading }, errors: { ...errors } });
        })
        .catch((err) => {
            if (signal?.aborted) return;
            loading.collections = false;
            errors.collections = err instanceof Error ? err.message : "Collection search failed";
            onProgress({ collections: [], loading: { ...loading }, errors: { ...errors } });
        });

    const artP = searchArtists(trimmed, signal)
        .then((artists) => {
            if (signal?.aborted) return;
            loading.artists = false;
            onProgress({ artists, loading: { ...loading }, errors: { ...errors } });
        })
        .catch((err) => {
            if (signal?.aborted) return;
            loading.artists = false;
            errors.artists = err instanceof Error ? err.message : "Artist search failed";
            onProgress({ artists: [], loading: { ...loading }, errors: { ...errors } });
        });

    const pcsP = searchPieces(trimmed, buyerAddress, signal)
        .then(({ tokens, timedOut }) => {
            if (signal?.aborted) return;
            loading.pieces = false;
            onProgress({
                pieces: tokens,
                piecesTimedOut: timedOut,
                loading: { ...loading },
                errors: { ...errors },
            });
        })
        .catch((err) => {
            if (signal?.aborted) return;
            loading.pieces = false;
            errors.pieces = err instanceof Error ? err.message : "Piece search failed";
            onProgress({ pieces: [], loading: { ...loading }, errors: { ...errors } });
        });

    await Promise.allSettled([colP, artP, pcsP]);
}

export async function fetchCollectionTokensPage(
    opts: ServerQueryOptions,
): Promise<{ tokens: CollectionToken[]; hasMore: boolean; nextOffset: number }> {
    const where: Record<string, unknown> = {
        fa_contract: { _eq: opts.contract },
    };

    const listingFilter: Record<string, unknown> = {};
    if (opts.listedOnly) {
        listingFilter.status = { _eq: "active" };
        listingFilter.currency_id = { _eq: 1 };
        listingFilter.amount_left = { _gt: 0 };
    }
    const seller = opts.sellerAddress?.trim();
    if (seller && isValidTezosAddress(seller)) {
        listingFilter.status = { _eq: "active" };
        listingFilter.currency_id = { _eq: 1 };
        listingFilter.amount_left = { _gt: 0 };
        listingFilter.seller_address = { _eq: seller };
    }
    if (Object.keys(listingFilter).length > 0) {
        // Use `listings` (status: active) rather than `listings_active` in `where`:
        // Hasura throws "database query error" when joining `listings_active` in `where`.
        where.listings = listingFilter;
    }

    const creator = opts.creatorAddress?.trim();
    if (creator && isValidTezosAddress(creator)) {
        where.creators = { creator_address: { _eq: creator } };
    }

    const nameSearch = opts.nameSearch?.trim();
    if (nameSearch) {
        where.name = { _ilike: `%${nameSearch}%` };
    }

    if (opts.maxPriceMutez) {
        const cap = Number(opts.maxPriceMutez);
        if (Number.isFinite(cap) && cap > 0) {
            where.lowest_ask = { _lte: cap };
        }
    }

    const orderBy = buildOrderBy(opts.sort);
    const limitPlusOne = opts.limit + 1;

    const rawRows = opts.buyerAddress
        ? (
              await postObjktGraphql<{ token: RawCollectionToken[] }>(
                  TOKEN_PAGE_WITH_BUYER_QUERY,
                  {
                      where,
                      orderBy,
                      limit: limitPlusOne,
                      offset: opts.offset,
                      buyer: opts.buyerAddress,
                  },
                  opts.signal,
              )
          ).token
        : (
              await postObjktGraphql<{ token: RawCollectionToken[] }>(
                  TOKEN_PAGE_NO_BUYER_QUERY,
                  {
                      where,
                      orderBy,
                      limit: limitPlusOne,
                      offset: opts.offset,
                  },
                  opts.signal,
              )
          ).token;

    const hasMore = rawRows.length > opts.limit;
    const slice = hasMore ? rawRows.slice(0, opts.limit) : rawRows;
    const nowMs = Date.now();
    const tokens = slice.map((r) =>
        normalizeToken(
            r,
            opts.contract,
            opts.buyerAddress,
            nowMs,
            opts.collectionName ?? null,
            opts.collectionCreator ?? null,
        ),
    );

    return {
        tokens,
        hasMore,
        nextOffset: opts.offset + tokens.length,
    };
}

// ---------------------------------------------------------------------------
// Allocation & wallet balance
// ---------------------------------------------------------------------------

/** Walk a token's listings cheapest-first (scoped to primary/secondary/all) to fill `requestedQty` editions. */
export function allocateTokenPurchase(
    token: CollectionToken,
    requestedQty: number,
    scope: MarketScope = "all",
): TokenAllocation {
    const req = Math.max(0, Math.floor(requestedQty));
    let remaining = req;
    let totalMutez = 0n;
    const legs: AllocationLeg[] = [];
    const { listings } = filterTokenListingsByMarket(token, scope);

    for (const listing of listings) {
        if (remaining <= 0) break;
        const take = Math.min(remaining, listing.amountLeft);
        if (take <= 0) continue;
        const subtotal = BigInt(listing.priceMutez || "0") * BigInt(take);
        legs.push({ listing, editions: take, subtotalMutez: subtotal });
        totalMutez += subtotal;
        remaining -= take;
    }

    return {
        token,
        requestedQty: req,
        filledQty: req - remaining,
        totalMutez,
        legs,
    };
}

export async function fetchTezBalanceMutez(address: string): Promise<string | null> {
    try {
        const res = await fetch(`${TZKT}/v1/accounts/${encodeURIComponent(address)}/balance`);
        if (!res.ok) return null;
        const bal = (await res.json()) as number | string;
        return String(bal);
    } catch {
        return null;
    }
}

// ---------------------------------------------------------------------------
// On-chain bigmap verification
// ---------------------------------------------------------------------------

interface OnChainListing {
    marketplaceContract: string;
    bigmapKey: string;
    priceMutez: string;
    editionsLeft: number;
    isTez: boolean;
    hasCondition: boolean;
    startTime: string | null;
    expiryTime: string | null;
    targetAddress: string | null;
    referralBonus: bigint;
    sellerAddress: string | null;
}

interface RawV6Ask {
    amount?: string;
    editions?: string;
    creator?: string;
    currency?: { tez?: object; fa12?: string; fa2?: object };
    condition?: unknown;
    start_time?: string | null;
    expiry_time?: string | null;
    referral_bonus?: string;
    target?: string | null;
}

interface RawV4Ask {
    amount?: string;
    editions?: string;
    creator?: string;
    currency?: { tez?: object; fa12?: string; fa2?: object };
    expiry_time?: string | null;
    target?: string | null;
}

interface RawV1Ask {
    amount?: string;
    issuer?: string;
}

interface RawSwap {
    xtz_per_objkt?: string;
    objkt_amount?: string;
    issuer?: string;
}

function parseOnChainListing(
    contract: string,
    key: string,
    value: unknown,
): OnChainListing | null {
    if (!value || typeof value !== "object") return null;

    if (
        contract === BUY_MARKETPLACES.OBJKT_V62 ||
        contract === BUY_MARKETPLACES.OBJKT_V61 ||
        contract === BUY_MARKETPLACES.OBJKT_V6
    ) {
        const v = value as RawV6Ask;
        if (v.amount === undefined || v.editions === undefined) return null;
        const isTez = !v.currency || v.currency.tez !== undefined;
        return {
            marketplaceContract: contract,
            bigmapKey: key,
            priceMutez: String(v.amount),
            editionsLeft: Number(v.editions),
            isTez,
            hasCondition: v.condition !== null && v.condition !== undefined,
            startTime: v.start_time ?? null,
            expiryTime: v.expiry_time ?? null,
            targetAddress: v.target ?? null,
            referralBonus: BigInt(v.referral_bonus ?? "0"),
            sellerAddress: v.creator ?? null,
        };
    }

    if (contract === BUY_MARKETPLACES.OBJKT_V4) {
        const v = value as RawV4Ask;
        if (v.amount === undefined || v.editions === undefined) return null;
        const isTez = !v.currency || v.currency.tez !== undefined;
        return {
            marketplaceContract: contract,
            bigmapKey: key,
            priceMutez: String(v.amount),
            editionsLeft: Number(v.editions),
            isTez,
            hasCondition: false,
            startTime: null,
            expiryTime: v.expiry_time ?? null,
            targetAddress: v.target ?? null,
            referralBonus: 0n,
            sellerAddress: v.creator ?? null,
        };
    }

    if (contract === BUY_MARKETPLACES.OBJKT_V1) {
        const v = value as RawV1Ask;
        if (v.amount === undefined) return null;
        return {
            marketplaceContract: contract,
            bigmapKey: key,
            priceMutez: String(v.amount),
            editionsLeft: 1,
            isTez: true,
            hasCondition: false,
            startTime: null,
            expiryTime: null,
            targetAddress: null,
            referralBonus: 0n,
            sellerAddress: v.issuer ?? null,
        };
    }

    if (contract === BUY_MARKETPLACES.TEIA_V1 || contract === BUY_MARKETPLACES.HEN_V2) {
        const v = value as RawSwap;
        if (v.xtz_per_objkt === undefined || v.objkt_amount === undefined) return null;
        return {
            marketplaceContract: contract,
            bigmapKey: key,
            priceMutez: String(v.xtz_per_objkt),
            editionsLeft: Number(v.objkt_amount),
            isTez: true,
            hasCondition: false,
            startTime: null,
            expiryTime: null,
            targetAddress: null,
            referralBonus: 0n,
            sellerAddress: v.issuer ?? null,
        };
    }

    return null;
}

/** TzKT rejects 1-element `key.in` with HTTP 400 — dispatch to `key.eq`. */
async function fetchBigmapKeys(
    bigmap: number,
    keys: string[],
): Promise<Array<{ key: string; value: unknown }>> {
    if (keys.length === 0) return [];
    const base = `${TZKT}/v1/bigmaps/${bigmap}/keys?active=true&select=key,value&limit=${keys.length}`;
    const url =
        keys.length === 1
            ? `${base}&key.eq=${encodeURIComponent(keys[0])}`
            : `${base}&key.in=${keys.map(encodeURIComponent).join(",")}`;
    const res = await fetch(url);
    if (!res.ok) {
        throw new Error(`tzkt: bigmap ${bigmap} lookup failed (${res.status})`);
    }
    return (await res.json()) as Array<{ key: string; value: unknown }>;
}

export async function fetchOnChainListingsForBuy(
    refs: Array<{ marketplaceContract: string; bigmapKey: string }>,
): Promise<Map<string, OnChainListing>> {
    const out = new Map<string, OnChainListing>();
    const byContract = new Map<string, Set<string>>();

    for (const r of refs) {
        if (!r.bigmapKey) continue;
        const set = byContract.get(r.marketplaceContract) ?? new Set<string>();
        set.add(String(r.bigmapKey));
        byContract.set(r.marketplaceContract, set);
    }

    for (const [contract, keySet] of byContract) {
        const bigmap = BIGMAP_BY_MARKETPLACE[contract];
        if (!bigmap) continue;
        const ids = Array.from(keySet);
        for (let i = 0; i < ids.length; i += 50) {
            const chunk = ids.slice(i, i + 50);
            const rows = await fetchBigmapKeys(bigmap, chunk);
            for (const row of rows) {
                const parsed = parseOnChainListing(contract, String(row.key), row.value);
                if (parsed) out.set(`${contract}:${String(row.key)}`, parsed);
            }
        }
    }

    return out;
}

// ---------------------------------------------------------------------------
// Micheline op builders (verified via TzKT ?micheline=true)
// ---------------------------------------------------------------------------

function buildBuyOp(
    listing: BuyableListing,
    editions: number,
    unitPriceMutez: string,
    referrer: string | null,
    referralBonus: bigint,
): { op: PreparedOp; referrerApplied: boolean; estGas: number } {
    const contract = listing.marketplaceContract;

    if (
        contract === BUY_MARKETPLACES.OBJKT_V62 ||
        contract === BUY_MARKETPLACES.OBJKT_V61 ||
        contract === BUY_MARKETPLACES.OBJKT_V6
    ) {
        const applyRef =
            !!referrer && isValidTezosAddress(referrer) && referralBonus > 0n;
        const referrersMicheline = applyRef
            ? [{ prim: "Elt", args: [{ string: referrer }, { int: "10000" }] }]
            : [];
        const amount = (BigInt(unitPriceMutez) * BigInt(editions)).toString();
        return {
            op: {
                destination: contract,
                amount,
                entrypoint: "fulfill_ask",
                value: {
                    prim: "Pair",
                    args: [
                        { int: listing.bigmapKey },
                        {
                            prim: "Pair",
                            args: [
                                { int: String(editions) },
                                {
                                    prim: "Pair",
                                    args: [
                                        { prim: "None" },
                                        {
                                            prim: "Pair",
                                            args: [{ prim: "None" }, referrersMicheline],
                                        },
                                    ],
                                },
                            ],
                        },
                    ],
                },
            },
            referrerApplied: applyRef,
            estGas: applyRef ? EST_GAS_V6_WITH_REF : EST_GAS_V6_NO_REF,
        };
    }

    if (contract === BUY_MARKETPLACES.OBJKT_V4) {
        return {
            op: {
                destination: contract,
                amount: unitPriceMutez,
                entrypoint: "fulfill_ask",
                value: {
                    prim: "Pair",
                    args: [{ int: listing.bigmapKey }, { prim: "None" }],
                },
            },
            referrerApplied: false,
            estGas: EST_GAS_LEGACY,
        };
    }

    if (contract === BUY_MARKETPLACES.OBJKT_V1) {
        return {
            op: {
                destination: contract,
                amount: unitPriceMutez,
                entrypoint: "fulfill_ask",
                value: { int: listing.bigmapKey },
            },
            referrerApplied: false,
            estGas: EST_GAS_LEGACY,
        };
    }

    // teia v1 & hen v2: collect(swap_id: nat)
    return {
        op: {
            destination: contract,
            amount: unitPriceMutez,
            entrypoint: "collect",
            value: { int: listing.bigmapKey },
        },
        referrerApplied: false,
        estGas: EST_GAS_LEGACY,
    };
}

// ---------------------------------------------------------------------------
// Gas-aware batch planner + re-chunker
// ---------------------------------------------------------------------------

function chunkItemsIntoBatches(
    items: PlannedBuyItem[],
    maxOpsPerBatch: number,
): PlannedBuyBatch[] {
    const cap = Math.max(1, Math.floor(maxOpsPerBatch));
    const batches: PlannedBuyBatch[] = [];

    let curItems: PlannedBuyItem[] = [];
    let curGas = 0;
    let curMutez = 0n;
    let curEditions = 0;

    function flush() {
        if (curItems.length === 0) return;
        const uniqueTokens = new Set(curItems.map((it) => `${it.token.fa2}:${it.token.tokenId}`)).size;
        batches.push({
            label: `${curItems.length} op${curItems.length === 1 ? "" : "s"} · ${uniqueTokens} token${uniqueTokens === 1 ? "" : "s"}`,
            ops: curItems.map((it) => it.op),
            items: curItems,
            totalMutez: curMutez.toString(),
            totalEditions: curEditions,
            estGas: curGas,
        });
        curItems = [];
        curGas = 0;
        curMutez = 0n;
        curEditions = 0;
    }

    for (const item of items) {
        const wouldExceedOps = curItems.length >= cap;
        const wouldExceedGas = curItems.length > 0 && curGas + item.estGas > BATCH_GAS_CAP;
        if (wouldExceedOps || wouldExceedGas) {
            flush();
        }
        curItems.push(item);
        curGas += item.estGas;
        curMutez += BigInt(item.totalMutez);
        curEditions += item.editions;
    }
    flush();

    return batches;
}

export function estimateSignatureCount(
    allocations: TokenAllocation[],
    referrerActive: boolean,
    maxOpsPerBatch = DEFAULT_MAX_OPS_PER_BATCH,
): { estOps: number; estSigs: number } {
    const cap = Math.max(1, Math.floor(maxOpsPerBatch));
    let estOps = 0;
    let batchOps = 0;
    let batchGas = 0;
    let estSigs = 0;

    for (const alloc of allocations) {
        for (const leg of alloc.legs) {
            const multi = supportsMultiEditionBuy(leg.listing.marketplaceContract);
            const opCount = multi ? 1 : leg.editions;
            const gasEach = multi
                ? referrerActive
                    ? EST_GAS_V6_WITH_REF
                    : EST_GAS_V6_NO_REF
                : EST_GAS_LEGACY;

            for (let i = 0; i < opCount; i++) {
                estOps++;
                if (batchOps >= cap || (batchOps > 0 && batchGas + gasEach > BATCH_GAS_CAP)) {
                    estSigs++;
                    batchOps = 0;
                    batchGas = 0;
                }
                if (batchOps === 0 && estSigs === 0) {
                    estSigs = 1;
                }
                batchOps++;
                batchGas += gasEach;
            }
        }
    }

    return { estOps, estSigs };
}

export async function planBatchBuy(input: {
    allocations: TokenAllocation[];
    buyerAddress: string;
    referrer: string | null;
    maxOpsPerBatch?: number;
}): Promise<BatchBuyPlan> {
    const maxOpsPerBatch = input.maxOpsPerBatch ?? DEFAULT_MAX_OPS_PER_BATCH;
    const refTrimmed = input.referrer?.trim() || null;
    const validRef = refTrimmed && isValidTezosAddress(refTrimmed) ? refTrimmed : null;

    const allRefs: Array<{ marketplaceContract: string; bigmapKey: string }> = [];
    for (const alloc of input.allocations) {
        for (const leg of alloc.legs) {
            allRefs.push({
                marketplaceContract: leg.listing.marketplaceContract,
                bigmapKey: leg.listing.bigmapKey,
            });
        }
    }

    const onChain = await fetchOnChainListingsForBuy(allRefs);
    const notes: string[] = [];
    const items: PlannedBuyItem[] = [];

    let droppedStale = 0;
    let droppedNonTez = 0;
    let droppedCondition = 0;
    let droppedWindow = 0;
    let droppedPriceUp = 0;
    let droppedOwn = 0;
    let clampedCount = 0;
    let refAppliedCount = 0;
    const nowMs = Date.now();

    for (const alloc of input.allocations) {
        for (const leg of alloc.legs) {
            const key = `${leg.listing.marketplaceContract}:${leg.listing.bigmapKey}`;
            const live = onChain.get(key);
            if (!live || live.editionsLeft <= 0) {
                droppedStale++;
                continue;
            }
            if (!live.isTez) {
                droppedNonTez++;
                continue;
            }
            if (live.hasCondition) {
                droppedCondition++;
                continue;
            }
            if (live.sellerAddress && live.sellerAddress === input.buyerAddress) {
                droppedOwn++;
                continue;
            }
            if (live.targetAddress && live.targetAddress !== input.buyerAddress) {
                droppedWindow++;
                continue;
            }
            if (live.startTime && Date.parse(live.startTime) > nowMs) {
                droppedWindow++;
                continue;
            }
            if (live.expiryTime && Date.parse(live.expiryTime) <= nowMs) {
                droppedWindow++;
                continue;
            }

            const expectedPrice = BigInt(leg.listing.priceMutez || "0");
            const livePrice = BigInt(live.priceMutez || "0");
            if (livePrice > expectedPrice) {
                droppedPriceUp++;
                continue;
            }

            let editions = leg.editions;
            if (editions > live.editionsLeft) {
                editions = live.editionsLeft;
                clampedCount++;
            }
            if (editions <= 0) continue;

            if (supportsMultiEditionBuy(leg.listing.marketplaceContract)) {
                const { op, referrerApplied, estGas } = buildBuyOp(
                    leg.listing,
                    editions,
                    live.priceMutez,
                    validRef,
                    live.referralBonus,
                );
                if (referrerApplied) refAppliedCount++;
                items.push({
                    token: alloc.token,
                    listing: leg.listing,
                    editions,
                    unitPriceMutez: live.priceMutez,
                    totalMutez: (livePrice * BigInt(editions)).toString(),
                    referrerApplied,
                    op,
                    estGas,
                });
            } else {
                for (let i = 0; i < editions; i++) {
                    const { op, estGas } = buildBuyOp(
                        leg.listing,
                        1,
                        live.priceMutez,
                        null,
                        0n,
                    );
                    items.push({
                        token: alloc.token,
                        listing: leg.listing,
                        editions: 1,
                        unitPriceMutez: live.priceMutez,
                        totalMutez: live.priceMutez,
                        referrerApplied: false,
                        op,
                        estGas,
                    });
                }
            }
        }
    }

    if (droppedStale > 0) {
        notes.push(`${droppedStale} listing${droppedStale === 1 ? "" : "s"} dropped (sold or cancelled on chain).`);
    }
    if (droppedNonTez > 0) {
        notes.push(`${droppedNonTez} non-XTZ listing${droppedNonTez === 1 ? "" : "s"} skipped.`);
    }
    if (droppedCondition > 0) {
        notes.push(`${droppedCondition} conditional listing${droppedCondition === 1 ? "" : "s"} skipped (not supported).`);
    }
    if (droppedWindow > 0) {
        notes.push(`${droppedWindow} listing${droppedWindow === 1 ? "" : "s"} skipped (expired, not started, or private).`);
    }
    if (droppedOwn > 0) {
        notes.push(`${droppedOwn} listing${droppedOwn === 1 ? "" : "s"} skipped (owned by your wallet).`);
    }
    if (droppedPriceUp > 0) {
        notes.push(`${droppedPriceUp} listing${droppedPriceUp === 1 ? "" : "s"} dropped (price increased on chain since loading).`);
    }
    if (clampedCount > 0) {
        notes.push(`${clampedCount} item${clampedCount === 1 ? "" : "s"} clamped to remaining editions on chain.`);
    }
    if (validRef && refAppliedCount > 0) {
        notes.push(
            `referrer ${validRef.slice(0, 6)}…${validRef.slice(-4)} applied on ${refAppliedCount} op${refAppliedCount === 1 ? "" : "s"} (0 extra cost).`,
        );
    }

    const batches = chunkItemsIntoBatches(items, maxOpsPerBatch);
    const totalMutez = items.reduce((sum, it) => sum + BigInt(it.totalMutez), 0n);
    const totalEditions = items.reduce((sum, it) => sum + it.editions, 0);
    const totalTokens = new Set(items.map((it) => `${it.token.fa2}:${it.token.tokenId}`)).size;

    return {
        batches,
        allItems: items,
        totalOps: items.length,
        totalEditions,
        totalTokens,
        totalMutez: totalMutez.toString(),
        notes,
        maxOpsPerBatch,
    };
}

/** Re-split unsent batches without re-querying TzKT or touching already-signed batches. */
export function rechunkRemainingBatches(
    plan: BatchBuyPlan,
    signedBatchCount: number,
    newMaxOpsPerBatch: number,
): BatchBuyPlan {
    const keepBatches = plan.batches.slice(0, signedBatchCount);
    const remainingItems = plan.batches.slice(signedBatchCount).flatMap((b) => b.items);
    const newRemainingBatches = chunkItemsIntoBatches(remainingItems, newMaxOpsPerBatch);
    const batches = [...keepBatches, ...newRemainingBatches];
    return {
        ...plan,
        batches,
        maxOpsPerBatch: newMaxOpsPerBatch,
    };
}

export async function submitBuyBatch(
    client: Pick<DAppClient, "requestOperation">,
    batch: PlannedBuyBatch,
): Promise<{ transactionHash: string }> {
    return submitBatch(client, {
        label: batch.label,
        ops: batch.ops,
        listings: [],
    });
}
