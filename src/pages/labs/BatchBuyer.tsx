/** biome-ignore-all lint/suspicious/noCommentText: <intentional inline tone> */
import {
    AlertTriangle,
    ArrowLeft,
    Check,
    ChevronDown,
    ExternalLink,
    Grid3x3,
    Image as ImageIcon,
    Link2,
    List,
    Lock,
    Minus,
    Package,
    Plus,
    RefreshCw,
    Search,
    ShoppingBag,
    SlidersHorizontal,
    Trash2,
    User,
    X,
} from "lucide-react";
import {
    type CSSProperties,
    type FormEvent,
    useCallback,
    useEffect,
    useId,
    useMemo,
    useRef,
    useState,
} from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import ConnectWallet from "../../components/ConnectWallet";
import config, { siteUrl } from "../../config/tezos";
import { useAddressChangeEffect, useTezos } from "../../context/TezosContext";
import { usePageMeta } from "../../hooks/usePageMeta";
import {
    type ArtistFeedMode,
    type ArtistSearchHit,
    type ArtistWorkspaceInfo,
    AUTO_LOAD_ITEM_LIMIT,
    allocateTokenPurchase,
    type BatchBuyPlan,
    type CollectionPreflight,
    type CollectionToken,
    DEFAULT_MAX_OPS_PER_BATCH,
    DEFAULT_PAGE_SIZE,
    estimateSignatureCount,
    fetchArtistTokensPage,
    fetchArtistWorkspace,
    fetchCollectionPreflight,
    fetchCollectionTokensPage,
    fetchSingleToken,
    fetchTezBalanceMutez,
    filterTokenListingsByMarket,
    gatewayUri,
    HEAVY_CONTRACT_THRESHOLD,
    isValidTezosAddress,
    type MarketScope,
    MAX_LOAD_ALL_LIMIT,
    mutezToTez,
    type OmniSearchProgress,
    parseCollectionInput,
    parseObjktInput,
    planBatchBuy,
    rechunkRemainingBatches,
    resolveTezosDomain,
    runOmniSearch,
    type ServerSort,
    submitBuyBatch,
    tezToMutez,
    type TokenAllocation,
} from "../../lib/batchBuy";
import { getLab } from "../../lib/labs";
import "./batchBuyer.css";

type ViewMode = "grid" | "table";
type LocalFilter = "all" | "buyable" | "in-cart" | "unowned" | "excluded" | "unlisted";
type LocalSort = "token-asc" | "token-desc" | "price-asc" | "price-desc" | "cart-first" | "name-asc";
type WorkspaceMode = "none" | "collection" | "artist";
type OmniTab = "collections" | "artists" | "pieces";

interface OmniState {
    open: boolean;
    query: string;
    activeTab: OmniTab;
    collections: CollectionPreflight[];
    artists: ArtistSearchHit[];
    pieces: CollectionToken[];
    loading: { collections: boolean; artists: boolean; pieces: boolean };
    errors: { collections: string | null; artists: string | null; pieces: string | null };
    piecesTimedOut: boolean;
}

const EMPTY_OMNI: OmniState = {
    open: false,
    query: "",
    activeTab: "collections",
    collections: [],
    artists: [],
    pieces: [],
    loading: { collections: false, artists: false, pieces: false },
    errors: { collections: null, artists: null, pieces: null },
    piecesTimedOut: false,
};

function artistDisplayName(a: Pick<ArtistSearchHit, "alias" | "hackTezDomain" | "tzdomain" | "address">): string {
    return a.alias?.trim() || a.hackTezDomain || a.tzdomain || shortAddr(a.address);
}

function detectedIntentLabel(raw: string): { text: string; action: string; color: string } | null {
    const parsed = parseObjktInput(raw);
    if (!parsed) return null;
    switch (parsed.kind) {
        case "contract":
        case "slug":
            return { text: "collection", action: "Load collection", color: "var(--ok)" };
        case "token":
            return { text: "token", action: "Add work", color: "var(--accent)" };
        case "wallet":
            return { text: "artist wallet", action: "Open artist", color: "var(--info)" };
        case "domain":
            return {
                text: parsed.isHackTez ? "hack.tez" : ".tez",
                action: "Resolve",
                color: parsed.isHackTez ? "var(--accent)" : "var(--purple)",
            };
        default:
            return { text: "omni", action: "Search", color: "var(--fg-muted)" };
    }
}

type SubmitState =
    | { status: "idle" }
    | { status: "planning" }
    | { status: "ready"; plan: BatchBuyPlan; batchIdx: number; hashes: string[] }
    | { status: "signing"; plan: BatchBuyPlan; batchIdx: number; hashes: string[] }
    | { status: "done"; plan: BatchBuyPlan; hashes: string[] }
    | { status: "error"; message: string; plan?: BatchBuyPlan; batchIdx?: number; hashes?: string[] };

const TZKT_OP = "https://tzkt.io";
const BATCH_SIZE_OPTIONS = [
    { value: 55, label: "Auto (up to 55 ops/sig)" },
    { value: 40, label: "40 ops/sig" },
    { value: 25, label: "25 ops/sig" },
    { value: 15, label: "15 ops/sig" },
];

function tokenKey(token: CollectionToken): string {
    return `${token.fa2}:${token.tokenId}`;
}

function compareTokenId(a: string, b: string): number {
    try {
        const ba = BigInt(a);
        const bb = BigInt(b);
        return ba < bb ? -1 : ba > bb ? 1 : 0;
    } catch {
        return a.localeCompare(b);
    }
}

function shortAddr(addr: string): string {
    return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

interface BagEntry {
    token: CollectionToken;
    qty: number;
    marketScope: MarketScope;
}

interface BagGroup {
    contract: string;
    name: string;
    entries: BagEntry[];
    totalEditions: number;
    totalMutez: bigint;
}

const BAG_STORAGE_KEY = "hacktez:batch-buyer-bag:v1";

function loadStoredBag(): Record<string, BagEntry> {
    if (typeof sessionStorage === "undefined") return {};
    try {
        const raw = sessionStorage.getItem(BAG_STORAGE_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== "object") return {};
        const out: Record<string, BagEntry> = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (!v || typeof v !== "object") continue;
            const entry = v as Partial<BagEntry>;
            if (
                entry.token &&
                typeof entry.token.fa2 === "string" &&
                typeof entry.token.tokenId === "string" &&
                Array.isArray(entry.token.listings) &&
                typeof entry.qty === "number" &&
                entry.qty > 0
            ) {
                const scope: MarketScope =
                    entry.marketScope === "primary" || entry.marketScope === "secondary"
                        ? entry.marketScope
                        : "all";
                out[k] = { token: entry.token, qty: entry.qty, marketScope: scope };
            }
        }
        return out;
    } catch {
        return {};
    }
}

interface ShareUrlOpts {
    ref?: string | null;
    creator?: string;
    seller?: string;
    name?: string;
    maxPrice?: string;
    market?: MarketScope;
}

function buildSharePath(contract: string, opts: ShareUrlOpts = {}): string {
    const params = new URLSearchParams();
    const ref = opts.ref?.trim() ?? "";
    if (ref && isValidTezosAddress(ref)) params.set("ref", ref);
    if (opts.market === "primary" || opts.market === "secondary") {
        params.set("market", opts.market);
    }
    const creator = opts.creator?.trim() ?? "";
    if (creator && isValidTezosAddress(creator)) params.set("creator", creator);
    const seller = opts.seller?.trim() ?? "";
    if (seller && isValidTezosAddress(seller)) params.set("seller", seller);
    const name = opts.name?.trim() ?? "";
    if (name) params.set("q", name);
    const maxPrice = opts.maxPrice?.trim() ?? "";
    if (maxPrice && tezToMutez(maxPrice) !== null) params.set("maxPrice", maxPrice);
    const qs = params.toString();
    return `/labs/batch-buyer/${encodeURIComponent(contract)}${qs ? `?${qs}` : ""}`;
}

// ---------------------------------------------------------------------------
// Shared styles & small UI pieces
// ---------------------------------------------------------------------------

const ctrlBtn: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    gap: "0.35rem",
    fontFamily: "var(--font-mono)",
    fontSize: "0.72rem",
    padding: "0.38rem 0.65rem",
    border: "1px solid var(--border-2)",
    background: "var(--bg-2)",
    color: "var(--fg)",
    cursor: "pointer",
    minHeight: "34px",
};

const inputStyle: CSSProperties = {
    fontFamily: "var(--font-mono)",
    fontSize: "max(0.82rem, 12px)",
    padding: "0.42rem 0.6rem",
    border: "1px solid var(--border-2)",
    background: "var(--bg-2)",
    color: "var(--fg)",
    minHeight: "36px",
};

const labelStyle: CSSProperties = {
    fontFamily: "var(--font-mono)",
    fontSize: "0.7rem",
    color: "var(--fg-muted)",
    textTransform: "uppercase",
    letterSpacing: "0.06em",
};

function StatusBadge({ status = "beta" }: { status?: string }) {
    const isOk = status === "stable" || status === "production";
    const color = isOk ? "var(--ok)" : status === "beta" ? "var(--info)" : "var(--warn)";
    const bg = isOk ? "var(--ok-bg)" : status === "beta" ? "var(--info-bg)" : "var(--warn-bg)";
    return (
        <span
            style={{
                fontFamily: "var(--font-mono)",
                fontSize: "0.62rem",
                letterSpacing: "0.08em",
                textTransform: "uppercase",
                padding: "0.18em 0.55em",
                color,
                background: bg,
                border: `1px solid ${color}`,
                whiteSpace: "nowrap",
            }}
        >
            {status}
        </span>
    );
}

function AccessGate() {
    return (
        <div
            style={{
                border: "1px solid var(--border)",
                background: "var(--bg-2)",
                padding: "2rem 1.5rem",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: "1rem",
                textAlign: "center",
                marginTop: "2rem",
            }}
        >
            <Lock size={28} aria-hidden="true" style={{ color: "var(--fg-muted)" }} />
            <p style={{ fontFamily: "var(--font-mono)", fontSize: "0.9rem", color: "var(--fg)" }}>
                // members only
            </p>
            <ConnectWallet />
            <p style={{ fontFamily: "var(--font-mono)", fontSize: "0.7rem", color: "var(--fg-muted)" }}>
                <Link to="/" style={{ color: "var(--fg)" }}>
                    claim a subdomain →
                </Link>
            </p>
        </div>
    );
}

function NetworkGate() {
    return (
        <div
            style={{
                border: "1px solid var(--warn)",
                background: "var(--warn-bg)",
                padding: "1.25rem 1.5rem",
                marginTop: "2rem",
                fontFamily: "var(--font-mono)",
                fontSize: "0.85rem",
                color: "var(--fg)",
            }}
        >
            <p style={{ marginBottom: "0.35rem", color: "var(--warn)" }}>// mainnet only</p>
            <p style={{ color: "var(--fg-muted)", fontSize: "0.78rem" }}>
                connected to <span style={{ color: "var(--fg)" }}>{config.name}</span>.
            </p>
        </div>
    );
}

function TokenThumb({
    displayUri,
    thumbnailUri,
    alt,
    size,
}: {
    displayUri: string | null;
    thumbnailUri: string | null;
    alt: string;
    size: number;
}) {
    const displaySrc = gatewayUri(displayUri);
    const thumbSrc = gatewayUri(thumbnailUri);
    const [imgSrc, setImgSrc] = useState<string | null>(displaySrc ?? thumbSrc);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        setImgSrc(displaySrc ?? thumbSrc);
        setFailed(false);
    }, [displaySrc, thumbSrc]);

    if (!imgSrc || failed) {
        return (
            <div
                aria-hidden="true"
                style={{
                    width: size,
                    height: size,
                    background: "var(--bg-3)",
                    border: "1px solid var(--border)",
                    flexShrink: 0,
                }}
            />
        );
    }

    return (
        <img
            src={imgSrc}
            alt={alt}
            loading="lazy"
            width={size}
            height={size}
            onError={() => {
                if (imgSrc === displaySrc && thumbSrc && thumbSrc !== displaySrc) {
                    setImgSrc(thumbSrc);
                } else {
                    setFailed(true);
                }
            }}
            style={{
                width: size,
                height: size,
                objectFit: "cover",
                background: "var(--bg-3)",
                border: "1px solid var(--border)",
                flexShrink: 0,
            }}
        />
    );
}

function QtyStepper({
    token,
    max,
    value,
    disabled,
    onChange,
}: {
    token: CollectionToken;
    max: number;
    value: number;
    disabled: boolean;
    onChange: (next: number) => void;
}) {
    const dec = () => onChange(Math.max(0, value - 1));
    const inc = () => onChange(Math.min(max, value + 1));

    return (
        <div
            style={{
                display: "inline-flex",
                alignItems: "center",
                border: "1px solid var(--border-2)",
                background: "var(--bg)",
                opacity: disabled ? 0.45 : 1,
            }}
        >
            <button
                type="button"
                className="batch-buy-control"
                onClick={dec}
                disabled={disabled || value <= 0}
                aria-label={`Decrease quantity for ${token.name}`}
                style={{
                    border: "none",
                    background: "transparent",
                    color: "var(--fg)",
                    width: "30px",
                    height: "32px",
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    cursor: disabled || value <= 0 ? "not-allowed" : "pointer",
                }}
            >
                <Minus size={12} aria-hidden="true" />
            </button>
            <input
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                className="batch-buy-control"
                value={String(value)}
                disabled={disabled}
                aria-label={`Quantity for ${token.name}`}
                onChange={(e) => {
                    const digits = e.target.value.replace(/[^0-9]/g, "");
                    if (!digits) {
                        onChange(0);
                        return;
                    }
                    const n = Math.min(max, Math.max(0, Number.parseInt(digits, 10)));
                    onChange(n);
                }}
                style={{
                    width: "3rem",
                    textAlign: "center",
                    border: "none",
                    borderInline: "1px solid var(--border)",
                    background: "transparent",
                    color: value > 0 ? "var(--ok)" : "var(--fg)",
                    fontFamily: "var(--font-mono)",
                    fontSize: "0.78rem",
                    fontWeight: value > 0 ? 700 : 400,
                    height: "32px",
                    padding: "0 0.2rem",
                }}
            />
            <button
                type="button"
                className="batch-buy-control"
                onClick={inc}
                disabled={disabled || value >= max}
                aria-label={`Increase quantity for ${token.name}`}
                style={{
                    border: "none",
                    background: "transparent",
                    color: "var(--fg)",
                    width: "30px",
                    height: "32px",
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    cursor: disabled || value >= max ? "not-allowed" : "pointer",
                }}
            >
                <Plus size={12} aria-hidden="true" />
            </button>
        </div>
    );
}

function tokenStatusLabel(
    token: CollectionToken,
    filteredMaxBuyable: number,
    scope: MarketScope,
): string {
    if (filteredMaxBuyable > 0) return "";
    if (token.maxBuyable > 0) {
        return scope === "primary" ? "no primary asks" : "no secondary asks";
    }
    if (token.hasOwnListingOnly) return "your listing";
    if (token.hasUnsupportedListingOnly) return "unsupported market";
    return "unlisted";
}

// ---------------------------------------------------------------------------
// Main page component
// ---------------------------------------------------------------------------

export default function BatchBuyer() {
    const lab = getLab("batch-buyer");
    const { client, address, domain, restoring } = useTezos();
    const [searchParams] = useSearchParams();
    const { contract: routeContract } = useParams<{ contract?: string }>();
    const navigate = useNavigate();
    const location = useLocation();
    const [copiedShare, setCopiedShare] = useState(false);
    const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const collectionInputId = useId();
    const refInputId = useId();
    const refHelpId = useId();
    const setAllInputId = useId();
    const dialogTitleId = useId();

    const [collectionInput, setCollectionInput] = useState("");
    const [referrerInput, setReferrerInput] = useState("");
    const [referrerTouched, setReferrerTouched] = useState(false);
    const [showRefEditor, setShowRefEditor] = useState(false);

    const [workspaceMode, setWorkspaceMode] = useState<WorkspaceMode>("none");
    const [preflight, setPreflight] = useState<CollectionPreflight | null>(null);
    const [artistInfo, setArtistInfo] = useState<ArtistWorkspaceInfo | null>(null);
    const [artistFeedMode, setArtistFeedMode] = useState<ArtistFeedMode>("created");
    const [preflightLoading, setPreflightLoading] = useState(false);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [statusMessage, setStatusMessage] = useState<string>("");

    // Server-side query / pagination state
    const [listedOnly, setListedOnly] = useState(true);
    const [serverCreator, setServerCreator] = useState("");
    const [serverSeller, setServerSeller] = useState("");
    const [serverName, setServerName] = useState("");
    const [serverMaxPrice, setServerMaxPrice] = useState("");
    const [serverSort, setServerSort] = useState<ServerSort>("pk-asc");
    const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);
    const [showServerFilters, setShowServerFilters] = useState(false);
    const [needsConfirmLoad, setNeedsConfirmLoad] = useState(false);

    // Loaded tokens & pagination tracking
    const [tokens, setTokens] = useState<CollectionToken[]>([]);
    const [loadingTokens, setLoadingTokens] = useState(false);
    const [loadingMore, setLoadingMore] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const [hasMore, setHasMore] = useState(false);
    const [nextOffset, setNextOffset] = useState(0);
    const hasLoadedRef = useRef(false);
    const abortRef = useRef<AbortController | null>(null);

    // Per-token persistent multi-collection bag & local exclusions
    const [bag, setBag] = useState<Record<string, BagEntry>>(loadStoredBag);
    const [bagOpen, setBagOpen] = useState(false);
    const [excluded, setExcluded] = useState<Set<string>>(new Set());
    const omniInputRef = useRef<HTMLInputElement | null>(null);

    useEffect(() => {
        if (typeof sessionStorage === "undefined") return;
        try {
            if (Object.keys(bag).length === 0) {
                sessionStorage.removeItem(BAG_STORAGE_KEY);
            } else {
                sessionStorage.setItem(BAG_STORAGE_KEY, JSON.stringify(bag));
            }
        } catch {
            // sessionStorage quota or private mode — keep working in memory
        }
    }, [bag]);

    const focusOmniSearch = useCallback(() => {
        setCollectionInput("");
        const el = omniInputRef.current;
        if (el) {
            el.scrollIntoView({ behavior: "smooth", block: "center" });
            el.focus();
        }
    }, []);

    // Progressive Omni Search state (Collections / Artists / Pieces)
    const [omni, setOmni] = useState<OmniState>(EMPTY_OMNI);
    const omniAbortRef = useRef<AbortController | null>(null);
    const omniAutoTabRef = useRef(false);

    // Local filter / sort / view state
    const [marketScope, setMarketScope] = useState<MarketScope>("all");
    const [search, setSearch] = useState("");
    const [localFilter, setLocalFilter] = useState<LocalFilter>("all");
    const [localMaxPrice, setLocalMaxPrice] = useState("");
    const [localSort, setLocalSort] = useState<LocalSort>("token-asc");
    const [viewMode, setViewMode] = useState<ViewMode>("grid");
    const [setAllValue, setSetAllValue] = useState("1");

    // Balance & submit modal
    const [balanceMutez, setBalanceMutez] = useState<string | null>(null);
    const [submit, setSubmit] = useState<SubmitState>({ status: "idle" });
    const dialogRef = useRef<HTMLDialogElement | null>(null);

    const activeShareTarget =
        workspaceMode === "artist" && artistInfo
            ? artistInfo.hackTezDomain || artistInfo.tzdomain || artistInfo.address
            : preflight?.contract ?? null;

    usePageMeta({
        title:
            workspaceMode === "artist" && artistInfo
                ? `${artistDisplayName(artistInfo)} — Batch Buyer — Labs — hack.tez`
                : preflight
                  ? `${preflight.name} — Batch Buyer — Labs — hack.tez`
                  : "Batch Buyer — sweep objkt collections — Labs — hack.tez",
        description:
            "Omni-search artists, collections, pieces, KT1, tz addresses, .tez and .hack.tez domains, and buy in one signature.",
        path: activeShareTarget
            ? `/labs/batch-buyer/${encodeURIComponent(activeShareTarget)}`
            : "/labs/batch-buyer",
    });

    const isMainnet = config.name === "mainnet";
    const showTool = !restoring && !!domain && isMainnet && !!address;

    const refTrimmed = referrerInput.trim();
    const refInvalid = refTrimmed !== "" && !isValidTezosAddress(refTrimmed);
    const activeReferrer = refTrimmed !== "" && !refInvalid ? refTrimmed : null;

    const shareUrl = useMemo(() => {
        if (!activeShareTarget) return "";
        return `${siteUrl}${buildSharePath(activeShareTarget, {
            ref: activeReferrer,
            creator: workspaceMode === "collection" ? serverCreator : "",
            seller: workspaceMode === "collection" ? serverSeller : "",
            name: workspaceMode === "collection" ? serverName : "",
            maxPrice: workspaceMode === "collection" ? serverMaxPrice : "",
            market: marketScope,
        })}`;
    }, [
        activeShareTarget,
        workspaceMode,
        activeReferrer,
        serverCreator,
        serverSeller,
        serverName,
        serverMaxPrice,
        marketScope,
    ]);

    useEffect(() => {
        return () => {
            if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
        };
    }, []);

    const handleCopyShareLink = useCallback(async () => {
        if (!shareUrl) return;
        let ok = false;
        try {
            if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(shareUrl);
                ok = true;
            }
        } catch {
            ok = false;
        }
        if (!ok) {
            try {
                const ta = document.createElement("textarea");
                ta.value = shareUrl;
                ta.setAttribute("readonly", "");
                ta.style.position = "fixed";
                ta.style.opacity = "0";
                document.body.appendChild(ta);
                ta.select();
                ok = document.execCommand("copy");
                document.body.removeChild(ta);
            } catch {
                ok = false;
            }
        }
        if (ok) {
            setCopiedShare(true);
            setStatusMessage("Copied share link to clipboard.");
            if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
            copiedTimerRef.current = setTimeout(() => setCopiedShare(false), 2000);
        } else {
            setStatusMessage("Could not copy automatically — copy the URL from your address bar.");
        }
    }, [shareUrl]);

    // Fetch wallet XTZ balance
    const refreshBalance = useCallback(async (addr: string) => {
        const bal = await fetchTezBalanceMutez(addr);
        setBalanceMutez(bal);
    }, []);

    useEffect(() => {
        if (showTool && address) {
            void refreshBalance(address);
        }
    }, [showTool, address, refreshBalance]);

    useAddressChangeEffect(() => {
        setBalanceMutez(null);
        setSubmit({ status: "idle" });
    });

    // Helper: cancel any in-flight paginated fetch or omni search
    const cancelInFlight = useCallback(() => {
        abortRef.current?.abort();
        abortRef.current = null;
    }, []);

    const cancelOmni = useCallback(() => {
        omniAbortRef.current?.abort();
        omniAbortRef.current = null;
    }, []);

    useEffect(() => {
        return () => {
            cancelInFlight();
            cancelOmni();
        };
    }, [cancelInFlight, cancelOmni]);

    const applyOmniProgress = useCallback((patch: Partial<OmniSearchProgress>) => {
        setOmni((prev) => {
            const nextCols = patch.collections ?? prev.collections;
            const nextArts = patch.artists ?? prev.artists;
            const nextPcs = patch.pieces ?? prev.pieces;
            const nextLoading = patch.loading ?? prev.loading;
            const nextErrors = patch.errors ?? prev.errors;

            // Auto-switch to the first tab that finishes with results if user hasn't picked a non-empty tab yet
            let nextTab = prev.activeTab;
            if (omniAutoTabRef.current) {
                const counts: Record<OmniTab, number> = {
                    collections: nextCols.length,
                    artists: nextArts.length,
                    pieces: nextPcs.length,
                };
                if (counts[nextTab] === 0 && !nextLoading[nextTab]) {
                    const order: OmniTab[] = ["collections", "artists", "pieces"];
                    const first = order.find((tab) => counts[tab] > 0);
                    if (first) {
                        nextTab = first;
                        omniAutoTabRef.current = false;
                    }
                } else if (counts[nextTab] > 0) {
                    omniAutoTabRef.current = false;
                }
            }

            return {
                ...prev,
                open: true,
                activeTab: nextTab,
                collections: nextCols,
                artists: nextArts,
                pieces: nextPcs,
                loading: nextLoading,
                errors: nextErrors,
                piecesTimedOut: patch.piecesTimedOut ?? prev.piecesTimedOut,
            };
        });
    }, []);

    const triggerOmniSearch = useCallback(
        (query: string) => {
            const trimmed = query.trim();
            if (!trimmed) return;
            cancelOmni();
            const controller = new AbortController();
            omniAbortRef.current = controller;
            omniAutoTabRef.current = true;
            setLoadError(null);
            setOmni({
                ...EMPTY_OMNI,
                open: true,
                query: trimmed,
                loading: { collections: true, artists: true, pieces: true },
            });
            void runOmniSearch(trimmed, address, applyOmniProgress, controller.signal);
        },
        [address, applyOmniProgress, cancelOmni],
    );

    // Update stored token snapshots in bag when active view loads/refreshes, clamping qty to live supply
    const syncBagWithTokens = useCallback((list: CollectionToken[]) => {
        const byKey = new Map<string, CollectionToken>();
        for (const t of list) byKey.set(tokenKey(t), t);
        setBag((prev) => {
            let changed = false;
            const next: Record<string, BagEntry> = { ...prev };
            for (const [k, entry] of Object.entries(prev)) {
                const tok = byKey.get(k);
                if (!tok) continue;
                const { maxBuyable } = filterTokenListingsByMarket(tok, entry.marketScope);
                const clampedQty = Math.min(entry.qty, maxBuyable);
                if (clampedQty <= 0) {
                    delete next[k];
                    changed = true;
                } else {
                    next[k] = { ...entry, token: tok, qty: clampedQty };
                    changed = true;
                }
            }
            return changed ? next : prev;
        });
    }, []);

    const buildServerOpts = useCallback(
        (contract: string, offset: number, limit: number, signal?: AbortSignal) => ({
            contract,
            buyerAddress: address,
            limit,
            offset,
            listedOnly,
            creatorAddress: serverCreator.trim() || undefined,
            sellerAddress: serverSeller.trim() || undefined,
            nameSearch: serverName.trim() || undefined,
            maxPriceMutez: serverMaxPrice.trim() ? tezToMutez(serverMaxPrice.trim()) : null,
            sort: serverSort,
            collectionName: preflight?.contract === contract ? preflight.name : undefined,
            collectionCreator: preflight?.contract === contract ? preflight.creatorAddress : undefined,
            signal,
        }),
        [address, listedOnly, serverCreator, serverSeller, serverName, serverMaxPrice, serverSort, preflight],
    );

    const loadFirstPage = useCallback(
        async (
            meta: CollectionPreflight,
            opts?: {
                autoLoadAll?: boolean;
                resetFilters?: boolean;
                filterOverrides?: { creator?: string; seller?: string; name?: string; maxPrice?: string };
            },
        ) => {
            cancelInFlight();
            const controller = new AbortController();
            abortRef.current = controller;

            setLoadingTokens(true);
            setLoadError(null);
            setNeedsConfirmLoad(false);
            setStatusMessage("Loading tokens…");

            const ov = opts?.filterOverrides;
            const useCreator = ov?.creator ?? (opts?.resetFilters ? undefined : serverCreator.trim() || undefined);
            const useSeller = ov?.seller ?? (opts?.resetFilters ? undefined : serverSeller.trim() || undefined);
            const useName = ov?.name ?? (opts?.resetFilters ? undefined : serverName.trim() || undefined);
            const useMaxPriceRaw = ov?.maxPrice ?? (opts?.resetFilters ? "" : serverMaxPrice.trim());

            try {
                const collected: CollectionToken[] = [];
                let offset = 0;
                let more = true;

                while (more) {
                    if (controller.signal.aborted) break;
                    const page = await fetchCollectionTokensPage({
                        contract: meta.contract,
                        buyerAddress: address,
                        limit: opts?.autoLoadAll ? DEFAULT_PAGE_SIZE : pageSize,
                        offset,
                        listedOnly: opts?.resetFilters ? true : listedOnly,
                        creatorAddress: useCreator,
                        sellerAddress: useSeller,
                        nameSearch: useName,
                        maxPriceMutez: useMaxPriceRaw ? tezToMutez(useMaxPriceRaw) : null,
                        sort: opts?.resetFilters ? "pk-asc" : serverSort,
                        collectionName: meta.name,
                        collectionCreator: meta.creatorAddress,
                        signal: controller.signal,
                    });

                    collected.push(...page.tokens);
                    offset = page.nextOffset;
                    more = page.hasMore;

                    setTokens([...collected]);
                    setNextOffset(offset);
                    setHasMore(more);
                    hasLoadedRef.current = true;
                    setStatusMessage(`Loaded ${collected.length} token${collected.length === 1 ? "" : "s"}…`);

                    if (!opts?.autoLoadAll || collected.length >= MAX_LOAD_ALL_LIMIT) {
                        break;
                    }
                }

                syncBagWithTokens(collected);
                setStatusMessage(
                    more
                        ? `Loaded ${collected.length} tokens. More available.`
                        : `Loaded all ${collected.length} token${collected.length === 1 ? "" : "s"}.`,
                );
            } catch (err) {
                if ((err as Error)?.name === "AbortError") {
                    setStatusMessage("Load cancelled.");
                } else {
                    setLoadError(err instanceof Error ? err.message : "Failed to load tokens");
                    setStatusMessage("");
                }
            } finally {
                setLoadingTokens(false);
                if (abortRef.current === controller) abortRef.current = null;
            }
        },
        [
            address,
            cancelInFlight,
            syncBagWithTokens,
            listedOnly,
            pageSize,
            serverCreator,
            serverMaxPrice,
            serverName,
            serverSeller,
            serverSort,
        ],
    );

    const loadArtistFirstPage = useCallback(
        async (artistAddr: string, mode: ArtistFeedMode) => {
            cancelInFlight();
            const controller = new AbortController();
            abortRef.current = controller;

            setLoadingTokens(true);
            setLoadError(null);
            setNeedsConfirmLoad(false);
            setStatusMessage(
                mode === "selling" ? "Loading wallet listings…" : "Loading artist creations…",
            );

            try {
                const page = await fetchArtistTokensPage({
                    artistAddress: artistAddr,
                    mode,
                    buyerAddress: address,
                    limit: pageSize,
                    offset: 0,
                    listedOnly: true,
                    sort: "pk-desc",
                    signal: controller.signal,
                });
                setTokens(page.tokens);
                setNextOffset(page.nextOffset);
                setHasMore(page.hasMore);
                hasLoadedRef.current = true;
                syncBagWithTokens(page.tokens);
                setStatusMessage(
                    page.hasMore
                        ? `Loaded ${page.tokens.length} works. More available.`
                        : `Loaded ${page.tokens.length} work${page.tokens.length === 1 ? "" : "s"}.`,
                );
            } catch (err) {
                if ((err as Error)?.name === "AbortError") {
                    setStatusMessage("Load cancelled.");
                } else {
                    setLoadError(err instanceof Error ? err.message : "Failed to load artist works");
                    setStatusMessage("");
                }
            } finally {
                setLoadingTokens(false);
                if (abortRef.current === controller) abortRef.current = null;
            }
        },
        [address, cancelInFlight, pageSize, syncBagWithTokens],
    );

    const loadNextPage = useCallback(async () => {
        if (!hasMore || loadingMore) return;
        if (workspaceMode === "collection" && !preflight) return;
        if (workspaceMode === "artist" && !artistInfo) return;
        cancelInFlight();
        const controller = new AbortController();
        abortRef.current = controller;

        setLoadingMore(true);
        setLoadError(null);
        try {
            const page =
                workspaceMode === "artist" && artistInfo
                    ? await fetchArtistTokensPage({
                          artistAddress: artistInfo.address,
                          mode: artistFeedMode,
                          buyerAddress: address,
                          limit: pageSize,
                          offset: nextOffset,
                          listedOnly: true,
                          sort: "pk-desc",
                          signal: controller.signal,
                      })
                    : await fetchCollectionTokensPage(
                          buildServerOpts(preflight?.contract ?? "", nextOffset, pageSize, controller.signal),
                      );
            setTokens((prev) => {
                const seen = new Set(prev.map(tokenKey));
                const merged = [...prev];
                for (const t of page.tokens) {
                    if (!seen.has(tokenKey(t))) merged.push(t);
                }
                syncBagWithTokens(merged);
                return merged;
            });
            setNextOffset(page.nextOffset);
            setHasMore(page.hasMore);
            setStatusMessage(
                page.hasMore
                    ? `Loaded ${nextOffset + page.tokens.length} tokens. More available.`
                    : `Loaded all ${nextOffset + page.tokens.length} tokens.`,
            );
        } catch (err) {
            if ((err as Error)?.name !== "AbortError") {
                setLoadError(err instanceof Error ? err.message : "Failed to load next page");
            }
        } finally {
            setLoadingMore(false);
            if (abortRef.current === controller) abortRef.current = null;
        }
    }, [
        workspaceMode,
        preflight,
        artistInfo,
        artistFeedMode,
        address,
        hasMore,
        loadingMore,
        cancelInFlight,
        buildServerOpts,
        nextOffset,
        pageSize,
        syncBagWithTokens,
    ]);

    const loadAllRemaining = useCallback(async () => {
        if (!preflight || !hasMore || loadingMore || preflight.items > MAX_LOAD_ALL_LIMIT) return;
        cancelInFlight();
        const controller = new AbortController();
        abortRef.current = controller;

        setLoadingMore(true);
        setLoadError(null);
        try {
            let offset = nextOffset;
            let more = true;
            const acc = [...tokens];

            while (more && acc.length < MAX_LOAD_ALL_LIMIT) {
                if (controller.signal.aborted) break;
                const page = await fetchCollectionTokensPage(
                    buildServerOpts(preflight.contract, offset, DEFAULT_PAGE_SIZE, controller.signal),
                );
                const seen = new Set(acc.map(tokenKey));
                for (const t of page.tokens) {
                    if (!seen.has(tokenKey(t))) acc.push(t);
                }
                offset = page.nextOffset;
                more = page.hasMore;
                setTokens([...acc]);
                setNextOffset(offset);
                setHasMore(more);
                setStatusMessage(`Loaded ${acc.length} tokens…`);
            }
            syncBagWithTokens(acc);
            setStatusMessage(
                more
                    ? `Loaded ${acc.length} tokens. More available.`
                    : `Loaded all ${acc.length} tokens.`,
            );
        } catch (err) {
            if ((err as Error)?.name === "AbortError") {
                setStatusMessage("Load cancelled.");
            } else {
                setLoadError(err instanceof Error ? err.message : "Failed to load remaining pages");
            }
        } finally {
            setLoadingMore(false);
            if (abortRef.current === controller) abortRef.current = null;
        }
    }, [preflight, hasMore, loadingMore, cancelInFlight, nextOffset, tokens, buildServerOpts, syncBagWithTokens]);

    // Silent in-place refresh — NEVER wipes the DOM or user's bag
    const refreshLoaded = useCallback(async () => {
        if (!hasLoadedRef.current || refreshing) return;
        if (workspaceMode === "collection" && !preflight) return;
        if (workspaceMode === "artist" && !artistInfo) return;
        cancelInFlight();
        const controller = new AbortController();
        abortRef.current = controller;

        setRefreshing(true);
        setLoadError(null);
        try {
            const targetCount = Math.max(tokens.length, pageSize);
            const collected: CollectionToken[] = [];
            let offset = 0;
            let more = true;

            while (more && collected.length < targetCount) {
                const limit = Math.min(DEFAULT_PAGE_SIZE, targetCount - collected.length);
                const page =
                    workspaceMode === "artist" && artistInfo
                        ? await fetchArtistTokensPage({
                              artistAddress: artistInfo.address,
                              mode: artistFeedMode,
                              buyerAddress: address,
                              limit,
                              offset,
                              listedOnly: true,
                              sort: "pk-desc",
                              signal: controller.signal,
                          })
                        : await fetchCollectionTokensPage(
                              buildServerOpts(preflight?.contract ?? "", offset, limit, controller.signal),
                          );
                collected.push(...page.tokens);
                offset = page.nextOffset;
                more = page.hasMore;
                if (page.tokens.length === 0) break;
            }

            setTokens(collected);
            setNextOffset(offset);
            setHasMore(more);
            syncBagWithTokens(collected);
            setStatusMessage(`Refreshed ${collected.length} token${collected.length === 1 ? "" : "s"}.`);
            if (address) void refreshBalance(address);
        } catch (err) {
            if ((err as Error)?.name !== "AbortError") {
                setLoadError(err instanceof Error ? err.message : "Refresh failed");
            }
        } finally {
            setRefreshing(false);
            if (abortRef.current === controller) abortRef.current = null;
        }
    }, [
        workspaceMode,
        preflight,
        artistInfo,
        artistFeedMode,
        refreshing,
        cancelInFlight,
        tokens.length,
        pageSize,
        buildServerOpts,
        syncBagWithTokens,
        address,
        refreshBalance,
    ]);

    const lastSyncedTargetRef = useRef<string | null>(null);

    const activateCollection = useCallback(
        (
            meta: CollectionPreflight,
            opts?: {
                syncUrl?: boolean;
                effectiveRef?: string | null;
                filterOverrides?: { creator?: string; seller?: string; name?: string; maxPrice?: string };
                marketOverride?: MarketScope;
            },
        ) => {
            const hasFilterOverrides = !!(
                opts?.filterOverrides?.creator ||
                opts?.filterOverrides?.seller ||
                opts?.filterOverrides?.name ||
                opts?.filterOverrides?.maxPrice
            );
            lastSyncedTargetRef.current = meta.contract;
            setWorkspaceMode("collection");
            setPreflight(meta);
            setArtistInfo(null);
            setTokens([]);
            // Keep `bag` intact so users can add works across multiple collections!
            setExcluded(new Set());
            setNextOffset(0);
            setHasMore(false);
            setOmni((prev) => ({ ...prev, open: false }));
            hasLoadedRef.current = false;

            if (opts?.syncUrl !== false) {
                const targetPath = buildSharePath(meta.contract, {
                    ref: opts?.effectiveRef ?? activeReferrer,
                    market: opts?.marketOverride ?? marketScope,
                });
                if (`${location.pathname}${location.search}` !== targetPath) {
                    navigate(targetPath, { replace: true });
                }
            }

            if (meta.items <= AUTO_LOAD_ITEM_LIMIT) {
                setNeedsConfirmLoad(false);
                setShowServerFilters(false);
                void loadFirstPage(meta, {
                    autoLoadAll: true,
                    resetFilters: !hasFilterOverrides,
                    filterOverrides: opts?.filterOverrides,
                });
            } else {
                setNeedsConfirmLoad(true);
                setShowServerFilters(true);
                setStatusMessage(
                    `Collection has ${meta.items.toLocaleString()} items — review filters before loading.`,
                );
            }
        },
        [activeReferrer, marketScope, location.pathname, location.search, navigate, loadFirstPage],
    );

    const activateArtist = useCallback(
        async (
            artistAddr: string,
            opts?: {
                syncUrl?: boolean;
                hackTezDomain?: string | null;
                tzdomain?: string | null;
                alias?: string | null;
                effectiveRef?: string | null;
                marketOverride?: MarketScope;
                feedMode?: ArtistFeedMode;
            },
        ) => {
            cancelInFlight();
            setPreflightLoading(true);
            setLoadError(null);
            setOmni((prev) => ({ ...prev, open: false }));
            setStatusMessage("Loading artist workspace…");

            const mode: ArtistFeedMode = opts?.feedMode ?? "created";
            try {
                const info = await fetchArtistWorkspace(artistAddr, opts?.hackTezDomain ?? null);
                const mergedInfo: ArtistWorkspaceInfo = {
                    ...info,
                    alias: info.alias ?? opts?.alias ?? null,
                    tzdomain: info.tzdomain ?? opts?.tzdomain ?? null,
                    hackTezDomain: info.hackTezDomain ?? opts?.hackTezDomain ?? null,
                };
                const canonicalTarget =
                    mergedInfo.hackTezDomain || mergedInfo.tzdomain || mergedInfo.address;
                lastSyncedTargetRef.current = canonicalTarget;
                setWorkspaceMode("artist");
                setArtistInfo(mergedInfo);
                setArtistFeedMode(mode);
                setPreflight(null);
                setTokens([]);
                setExcluded(new Set());
                setNextOffset(0);
                setHasMore(false);
                setShowServerFilters(false);
                setNeedsConfirmLoad(false);
                hasLoadedRef.current = false;

                if (opts?.syncUrl !== false) {
                    const targetPath = buildSharePath(canonicalTarget, {
                        ref: opts?.effectiveRef ?? activeReferrer,
                        market: opts?.marketOverride ?? marketScope,
                    });
                    if (`${location.pathname}${location.search}` !== targetPath) {
                        navigate(targetPath, { replace: true });
                    }
                }

                void loadArtistFirstPage(mergedInfo.address, mode);
            } catch (err) {
                setLoadError(err instanceof Error ? err.message : "Failed to load artist");
                setStatusMessage("");
            } finally {
                setPreflightLoading(false);
            }
        },
        [
            cancelInFlight,
            activeReferrer,
            marketScope,
            location.pathname,
            location.search,
            navigate,
            loadArtistFirstPage,
        ],
    );

    const resolveAndOpenDomain = useCallback(
        async (
            domainName: string,
            opts?: { syncUrl?: boolean; effectiveRef?: string | null; marketOverride?: MarketScope },
        ) => {
            cancelInFlight();
            setPreflightLoading(true);
            setLoadError(null);
            setStatusMessage(`Resolving ${domainName}…`);
            try {
                const resolved = await resolveTezosDomain(domainName);
                if (!resolved) {
                    setLoadError(`Could not resolve domain "${domainName}".`);
                    setStatusMessage("");
                    return;
                }
                lastSyncedTargetRef.current = resolved.name;
                await activateArtist(resolved.address, {
                    syncUrl: opts?.syncUrl,
                    hackTezDomain: resolved.isHackTez ? resolved.name : null,
                    tzdomain: resolved.isHackTez ? null : resolved.name,
                    effectiveRef: opts?.effectiveRef,
                    marketOverride: opts?.marketOverride,
                });
            } catch (err) {
                setLoadError(err instanceof Error ? err.message : `Failed to resolve ${domainName}`);
                setStatusMessage("");
            } finally {
                setPreflightLoading(false);
            }
        },
        [cancelInFlight, activateArtist],
    );

    const runPreflight = useCallback(
        async (
            rawInput: string,
            opts?: {
                syncUrl?: boolean;
                refOverride?: string | null;
                marketOverride?: MarketScope;
                filterOverrides?: { creator?: string; seller?: string; name?: string; maxPrice?: string };
            },
        ) => {
            const parsed = parseCollectionInput(rawInput);
            if (!parsed) {
                setLoadError("Paste an objkt collection URL, KT1 contract address, or collection slug.");
                return;
            }

            cancelInFlight();
            setPreflightLoading(true);
            setLoadError(null);
            setOmni((prev) => ({ ...prev, open: false }));
            setStatusMessage("Checking collection size…");

            const effectiveRef =
                parsed.ref ??
                (opts?.refOverride !== undefined ? opts.refOverride : activeReferrer);
            if (parsed.ref) {
                setReferrerInput(parsed.ref);
                setShowRefEditor(true);
            }

            try {
                const meta = await fetchCollectionPreflight(parsed);
                activateCollection(meta, {
                    syncUrl: opts?.syncUrl,
                    effectiveRef,
                    filterOverrides: opts?.filterOverrides,
                    marketOverride: opts?.marketOverride,
                });
            } catch (err) {
                setPreflight(null);
                setLoadError(err instanceof Error ? err.message : "Preflight check failed");
                setStatusMessage("");
            } finally {
                setPreflightLoading(false);
            }
        },
        [cancelInFlight, activeReferrer, activateCollection],
    );

    // URL preload: /labs/batch-buyer/:target (KT1, tz1, .tez, .hack.tez, slug) or ?collection= / ?contract= / ?c=
    useEffect(() => {
        if (!showTool) return;
        const routeTarget = (
            routeContract ??
            searchParams.get("collection") ??
            searchParams.get("contract") ??
            searchParams.get("c") ??
            ""
        ).trim();
        if (!routeTarget || routeTarget === lastSyncedTargetRef.current) return;

        const rawRef = searchParams.get("ref")?.trim() ?? "";
        const validRef = rawRef && isValidTezosAddress(rawRef) ? rawRef : null;
        if (validRef) {
            setReferrerInput(validRef);
            setShowRefEditor(true);
        }

        const rawMarket = searchParams.get("market")?.trim().toLowerCase() ?? "";
        const validMarket: MarketScope =
            rawMarket === "primary" || rawMarket === "secondary" ? rawMarket : "all";
        if (validMarket !== "all") setMarketScope(validMarket);

        const rawCreator = searchParams.get("creator")?.trim() ?? "";
        const validCreator = rawCreator && isValidTezosAddress(rawCreator) ? rawCreator : undefined;
        if (validCreator) setServerCreator(validCreator);

        const rawSeller = searchParams.get("seller")?.trim() ?? "";
        const validSeller = rawSeller && isValidTezosAddress(rawSeller) ? rawSeller : undefined;
        if (validSeller) setServerSeller(validSeller);

        const rawQ = searchParams.get("q")?.trim() ?? "";
        if (rawQ) setServerName(rawQ);

        const rawMaxPrice = searchParams.get("maxPrice")?.trim() ?? "";
        const validMaxPrice = rawMaxPrice && tezToMutez(rawMaxPrice) !== null ? rawMaxPrice : undefined;
        if (validMaxPrice) setServerMaxPrice(validMaxPrice);

        lastSyncedTargetRef.current = routeTarget;
        setCollectionInput(routeTarget);

        const parsedTarget = parseObjktInput(routeTarget);
        if (parsedTarget?.kind === "wallet") {
            void activateArtist(parsedTarget.address, {
                syncUrl: false,
                effectiveRef: validRef,
                marketOverride: validMarket,
            });
            return;
        }
        if (parsedTarget?.kind === "domain") {
            void resolveAndOpenDomain(parsedTarget.domain, {
                syncUrl: false,
                effectiveRef: validRef,
                marketOverride: validMarket,
            });
            return;
        }

        void runPreflight(routeTarget, {
            syncUrl: false,
            refOverride: validRef,
            marketOverride: validMarket,
            filterOverrides: {
                creator: validCreator,
                seller: validSeller,
                name: rawQ || undefined,
                maxPrice: validMaxPrice,
            },
        });
    }, [showTool, routeContract, searchParams, runPreflight, activateArtist, resolveAndOpenDomain]);

    // Keep URL bar in sync when referrer or market scope changes on an active workspace
    const prevUrlSyncKey = useRef<string | undefined>(undefined);
    useEffect(() => {
        if (!activeShareTarget) {
            prevUrlSyncKey.current = undefined;
            return;
        }
        const key = `${activeShareTarget}|${activeReferrer ?? ""}|${marketScope}`;
        if (prevUrlSyncKey.current === undefined) {
            prevUrlSyncKey.current = key;
            return;
        }
        if (prevUrlSyncKey.current === key) return;
        prevUrlSyncKey.current = key;

        const targetPath = buildSharePath(activeShareTarget, {
            ref: activeReferrer,
            creator: workspaceMode === "collection" ? serverCreator : "",
            seller: workspaceMode === "collection" ? serverSeller : "",
            name: workspaceMode === "collection" ? serverName : "",
            maxPrice: workspaceMode === "collection" ? serverMaxPrice : "",
            market: marketScope,
        });
        if (`${location.pathname}${location.search}` !== targetPath) {
            navigate(targetPath, { replace: true });
        }
    }, [
        activeShareTarget,
        workspaceMode,
        activeReferrer,
        marketScope,
        serverCreator,
        serverSeller,
        serverName,
        serverMaxPrice,
        location.pathname,
        location.search,
        navigate,
    ]);

    const handleSelectCollectionResult = useCallback(
        (meta: CollectionPreflight) => {
            setCollectionInput(meta.contract);
            setLoadError(null);
            activateCollection(meta, { syncUrl: true });
        },
        [activateCollection],
    );

    const handleSelectArtistResult = useCallback(
        (hit: ArtistSearchHit) => {
            setCollectionInput(hit.hackTezDomain || hit.tzdomain || hit.address);
            setLoadError(null);
            void activateArtist(hit.address, {
                syncUrl: true,
                hackTezDomain: hit.hackTezDomain,
                tzdomain: hit.tzdomain,
                alias: hit.alias,
            });
        },
        [activateArtist],
    );

    const handleArtistFeedModeChange = useCallback(
        (nextMode: ArtistFeedMode) => {
            if (!artistInfo || nextMode === artistFeedMode) return;
            setArtistFeedMode(nextMode);
            setTokens([]);
            setNextOffset(0);
            setHasMore(false);
            void loadArtistFirstPage(artistInfo.address, nextMode);
        },
        [artistInfo, artistFeedMode, loadArtistFirstPage],
    );

    const handleLoadSubmit = async (e: FormEvent) => {
        e.preventDefault();
        const parsed = parseObjktInput(collectionInput);
        if (!parsed) {
            setLoadError("Search an artist, collection, or piece — or paste a KT1, tz1, .tez, .hack.tez, or objkt URL.");
            return;
        }

        if ("ref" in parsed && parsed.ref) {
            setReferrerInput(parsed.ref);
            setShowRefEditor(true);
        }

        if (parsed.kind === "token") {
            setPreflightLoading(true);
            setLoadError(null);
            setStatusMessage("Fetching token…");
            try {
                const tok = await fetchSingleToken(parsed.contract, parsed.tokenId, address);
                if (!tok) {
                    setLoadError(`Token #${parsed.tokenId} not found on ${parsed.contract}.`);
                    setStatusMessage("");
                    return;
                }
                const { maxBuyable } = filterTokenListingsByMarket(tok, marketScope);
                if (maxBuyable <= 0) {
                    const reason =
                        tok.maxBuyable > 0
                            ? `no ${marketScope} listings available (switch to "All markets" or the other market)`
                            : tok.hasOwnListingOnly
                              ? "only your own listing is active"
                              : tok.hasUnsupportedListingOnly
                                ? "listed only on an unsupported marketplace"
                                : "no active XTZ listings found";
                    setLoadError(`Cannot add "${tok.name}": ${reason}.`);
                    setStatusMessage("");
                    return;
                }
                const k = tokenKey(tok);
                let addedQty = 1;
                setBag((prev) => {
                    const existing = prev[k];
                    const nextQty = Math.min(maxBuyable, (existing?.qty ?? 0) + 1);
                    addedQty = nextQty;
                    return {
                        ...prev,
                        [k]: { token: tok, qty: nextQty, marketScope },
                    };
                });
                setBagOpen(true);
                setCollectionInput("");
                setStatusMessage(`Added "${tok.name}" to bag (${addedQty}× in bag).`);
            } catch (err) {
                setLoadError(err instanceof Error ? err.message : "Failed to load token");
                setStatusMessage("");
            } finally {
                setPreflightLoading(false);
            }
            return;
        }

        if (parsed.kind === "wallet") {
            void activateArtist(parsed.address, {
                syncUrl: true,
                effectiveRef: parsed.ref ?? activeReferrer,
            });
            return;
        }

        if (parsed.kind === "domain") {
            void resolveAndOpenDomain(parsed.domain, {
                syncUrl: true,
                effectiveRef: parsed.ref ?? activeReferrer,
            });
            return;
        }

        if (parsed.kind === "search") {
            triggerOmniSearch(parsed.query);
            return;
        }

        void runPreflight(collectionInput, { syncUrl: true });
    };

    const handleServerFilterSubmit = (e: FormEvent) => {
        e.preventDefault();
        if (!preflight) return;
        const targetPath = buildSharePath(preflight.contract, {
            ref: activeReferrer,
            creator: serverCreator,
            seller: serverSeller,
            name: serverName,
            maxPrice: serverMaxPrice,
            market: marketScope,
        });
        if (`${location.pathname}${location.search}` !== targetPath) {
            navigate(targetPath, { replace: true });
        }
        setTokens([]);
        setNextOffset(0);
        setHasMore(false);
        void loadFirstPage(preflight, { autoLoadAll: false });
    };

    // ---------------------------------------------------------------------------
    // Filtering, sorting, allocations, cart totals
    // ---------------------------------------------------------------------------

    const maxPriceMutezLocal = useMemo(() => {
        if (!localMaxPrice.trim()) return null;
        return tezToMutez(localMaxPrice.trim());
    }, [localMaxPrice]);

    const marketViewMap = useMemo(() => {
        const map = new Map<
            string,
            { maxBuyable: number; floorMutez: string | null; floorIsPrimary: boolean | null }
        >();
        for (const t of tokens) {
            const v = filterTokenListingsByMarket(t, marketScope);
            map.set(tokenKey(t), {
                maxBuyable: v.maxBuyable,
                floorMutez: v.floorMutez,
                floorIsPrimary: v.floorIsPrimary,
            });
        }
        return map;
    }, [tokens, marketScope]);

    const marketCounts = useMemo(() => {
        let primary = 0;
        let secondary = 0;
        for (const t of tokens) {
            if (t.listings.some((l) => l.isPrimary)) primary++;
            if (t.listings.some((l) => !l.isPrimary)) secondary++;
        }
        return { primary, secondary };
    }, [tokens]);

    const visibleTokens = useMemo(() => {
        const q = search.trim().toLowerCase();
        const cap = maxPriceMutezLocal ? BigInt(maxPriceMutezLocal) : null;

        const rows = tokens.filter((t) => {
            const k = tokenKey(t);
            const isExcl = excluded.has(k);
            const qty = bag[k]?.qty ?? 0;
            const mv = marketViewMap.get(k);
            const maxBuy = mv?.maxBuyable ?? 0;
            const floor = mv?.floorMutez ?? null;

            if (localFilter === "buyable" && (maxBuy === 0 || isExcl)) return false;
            if (localFilter === "in-cart" && qty <= 0) return false;
            if (localFilter === "unowned" && t.ownedQty > 0) return false;
            if (localFilter === "excluded" && !isExcl) return false;
            if (localFilter === "unlisted" && maxBuy > 0) return false;

            if (cap !== null) {
                if (!floor) return false;
                if (BigInt(floor) > cap) return false;
            }

            if (q) {
                const hay = `${t.name} #${t.tokenId} ${t.tokenId}`.toLowerCase();
                if (!hay.includes(q)) return false;
            }
            return true;
        });

        rows.sort((a, b) => {
            const fa = marketViewMap.get(tokenKey(a))?.floorMutez ?? null;
            const fb = marketViewMap.get(tokenKey(b))?.floorMutez ?? null;
            switch (localSort) {
                case "token-desc":
                    return compareTokenId(b.tokenId, a.tokenId);
                case "price-asc": {
                    if (!fa && !fb) return compareTokenId(a.tokenId, b.tokenId);
                    if (!fa) return 1;
                    if (!fb) return -1;
                    const pa = BigInt(fa);
                    const pb = BigInt(fb);
                    return pa < pb ? -1 : pa > pb ? 1 : compareTokenId(a.tokenId, b.tokenId);
                }
                case "price-desc": {
                    if (!fa && !fb) return compareTokenId(a.tokenId, b.tokenId);
                    if (!fa) return 1;
                    if (!fb) return -1;
                    const pa = BigInt(fa);
                    const pb = BigInt(fb);
                    return pb < pa ? -1 : pb > pa ? 1 : compareTokenId(a.tokenId, b.tokenId);
                }
                case "cart-first": {
                    const qa = bag[tokenKey(a)]?.qty ?? 0;
                    const qb = bag[tokenKey(b)]?.qty ?? 0;
                    if (qa !== qb) return qb - qa;
                    return compareTokenId(a.tokenId, b.tokenId);
                }
                case "name-asc":
                    return a.name.localeCompare(b.name);
                default:
                    return compareTokenId(a.tokenId, b.tokenId);
            }
        });

        return rows;
    }, [tokens, excluded, bag, marketViewMap, localFilter, maxPriceMutezLocal, search, localSort]);

    // Allocations span ALL collections in the persistent bag
    const allocationMap = useMemo(() => {
        const map = new Map<string, TokenAllocation>();
        for (const [k, entry] of Object.entries(bag)) {
            if (entry.qty <= 0) continue;
            const alloc = allocateTokenPurchase(entry.token, entry.qty, entry.marketScope);
            if (alloc.filledQty > 0) map.set(k, alloc);
        }
        return map;
    }, [bag]);

    const cartAllocations = useMemo(() => Array.from(allocationMap.values()), [allocationMap]);

    const bagGroups = useMemo<BagGroup[]>(() => {
        const byContract = new Map<string, BagGroup>();
        for (const [k, entry] of Object.entries(bag)) {
            if (entry.qty <= 0) continue;
            const alloc = allocationMap.get(k);
            if (!alloc || alloc.filledQty <= 0) continue;
            const c = entry.token.fa2;
            const existing = byContract.get(c) ?? {
                contract: c,
                name: entry.token.collectionName ?? shortAddr(c),
                entries: [],
                totalEditions: 0,
                totalMutez: 0n,
            };
            existing.entries.push(entry);
            existing.totalEditions += alloc.filledQty;
            existing.totalMutez += alloc.totalMutez;
            byContract.set(c, existing);
        }
        return Array.from(byContract.values());
    }, [bag, allocationMap]);

    const cartSummary = useMemo(() => {
        let totalEditions = 0;
        let totalMutez = 0n;
        for (const a of cartAllocations) {
            totalEditions += a.filledQty;
            totalMutez += a.totalMutez;
        }
        const { estOps, estSigs } = estimateSignatureCount(
            cartAllocations,
            !!activeReferrer,
            DEFAULT_MAX_OPS_PER_BATCH,
        );
        return {
            tokenCount: cartAllocations.length,
            collectionCount: bagGroups.length,
            totalEditions,
            totalMutez,
            estOps,
            estSigs,
        };
    }, [cartAllocations, bagGroups.length, activeReferrer]);

    const ownedLoadedCount = useMemo(
        () => tokens.filter((t) => t.ownedQty > 0).length,
        [tokens],
    );

    const batchTargetTokens = useMemo(
        () =>
            visibleTokens.filter((t) => {
                const k = tokenKey(t);
                const maxBuy = marketViewMap.get(k)?.maxBuyable ?? 0;
                return maxBuy > 0 && !excluded.has(k);
            }),
        [visibleTokens, marketViewMap, excluded],
    );

    const insufficientBalance =
        balanceMutez !== null && cartSummary.totalMutez > BigInt(balanceMutez);

    // ---------------------------------------------------------------------------
    // Quantity, market-scope, bag & exclusion operations
    // ---------------------------------------------------------------------------

    const setBagQty = useCallback((token: CollectionToken, next: number, scope: MarketScope) => {
        const k = tokenKey(token);
        const { maxBuyable } = filterTokenListingsByMarket(token, scope);
        const clamped = Math.max(0, Math.min(maxBuyable, Math.floor(next)));
        setBag((prev) => {
            if (clamped <= 0) {
                if (!(k in prev)) return prev;
                const copy = { ...prev };
                delete copy[k];
                return copy;
            }
            return { ...prev, [k]: { token, qty: clamped, marketScope: scope } };
        });
    }, []);

    const handleMarketScopeChange = useCallback(
        (nextScope: MarketScope) => {
            setMarketScope(nextScope);
            // Re-scope only tokens belonging to the currently loaded view; leave other collections untouched.
            if (tokens.length === 0) return;
            const currentByKey = new Map(tokens.map((t) => [tokenKey(t), t]));
            let dropped = 0;
            setBag((prev) => {
                let changed = false;
                const next = { ...prev };
                for (const [k, entry] of Object.entries(prev)) {
                    const tok = currentByKey.get(k);
                    if (!tok) continue;
                    const { maxBuyable } = filterTokenListingsByMarket(tok, nextScope);
                    const clamped = Math.min(entry.qty, maxBuyable);
                    if (clamped <= 0) {
                        delete next[k];
                        dropped++;
                        changed = true;
                    } else if (entry.marketScope !== nextScope || clamped !== entry.qty) {
                        next[k] = { token: tok, qty: clamped, marketScope: nextScope };
                        changed = true;
                    }
                }
                return changed ? next : prev;
            });
            if (dropped > 0) {
                setStatusMessage(
                    `Switched to ${nextScope === "all" ? "all markets" : `${nextScope} only`} — removed ${dropped} token${dropped === 1 ? "" : "s"} with no matching listings.`,
                );
            }
        },
        [tokens],
    );

    const toggleExclude = useCallback((token: CollectionToken) => {
        const k = tokenKey(token);
        setExcluded((prev) => {
            const next = new Set(prev);
            if (next.has(k)) {
                next.delete(k);
            } else {
                next.add(k);
                setBag((b) => {
                    if (!(k in b)) return b;
                    const copy = { ...b };
                    delete copy[k];
                    return copy;
                });
            }
            return next;
        });
    }, []);

    const applyBatchQty = useCallback(
        (targetQty: number, onlyUnowned = false) => {
            let clampedCount = 0;
            let touched = 0;
            setBag((prev) => {
                const next = { ...prev };
                for (const t of batchTargetTokens) {
                    const k = tokenKey(t);
                    const maxBuy = marketViewMap.get(k)?.maxBuyable ?? 0;
                    if (onlyUnowned && t.ownedQty > 0) {
                        delete next[k];
                        continue;
                    }
                    const clamped = Math.max(0, Math.min(maxBuy, targetQty));
                    if (clamped < targetQty) clampedCount++;
                    if (clamped <= 0) delete next[k];
                    else next[k] = { token: t, qty: clamped, marketScope };
                    touched++;
                }
                return next;
            });
            setStatusMessage(
                clampedCount > 0
                    ? `Set ${touched} token${touched === 1 ? "" : "s"} (clamped ${clampedCount} to available supply).`
                    : `Updated ${touched} token${touched === 1 ? "" : "s"}.`,
            );
        },
        [batchTargetTokens, marketViewMap, marketScope],
    );

    const deltaBatchQty = useCallback(
        (delta: number) => {
            let clampedCount = 0;
            setBag((prev) => {
                const next = { ...prev };
                for (const t of batchTargetTokens) {
                    const k = tokenKey(t);
                    const maxBuy = marketViewMap.get(k)?.maxBuyable ?? 0;
                    const raw = (next[k]?.qty ?? 0) + delta;
                    const clamped = Math.max(0, Math.min(maxBuy, raw));
                    if (delta > 0 && raw > maxBuy) clampedCount++;
                    if (clamped <= 0) delete next[k];
                    else next[k] = { token: t, qty: clamped, marketScope };
                }
                return next;
            });
            if (clampedCount > 0) {
                setStatusMessage(`Clamped ${clampedCount} token${clampedCount === 1 ? "" : "s"} to available supply.`);
            }
        },
        [batchTargetTokens, marketViewMap, marketScope],
    );

    const clearBatchQty = useCallback(() => {
        setBag((prev) => {
            const next = { ...prev };
            for (const t of batchTargetTokens) {
                delete next[tokenKey(t)];
            }
            return next;
        });
        setStatusMessage("Cleared quantities for visible tokens.");
    }, [batchTargetTokens]);

    const removeCollectionFromBag = useCallback((contract: string) => {
        setBag((prev) => {
            const next: Record<string, BagEntry> = {};
            for (const [k, entry] of Object.entries(prev)) {
                if (entry.token.fa2 !== contract) next[k] = entry;
            }
            return next;
        });
    }, []);

    const clearBag = useCallback(() => {
        setBag({});
        setBagOpen(false);
        setStatusMessage("Cleared entire bag.");
    }, []);

    const excludeOwned = useCallback(() => {
        const ownedKeys = tokens.filter((t) => t.ownedQty > 0).map(tokenKey);
        if (ownedKeys.length === 0) return;
        setExcluded((prev) => {
            const next = new Set(prev);
            for (const k of ownedKeys) next.add(k);
            return next;
        });
        setBag((prev) => {
            const next = { ...prev };
            for (const k of ownedKeys) delete next[k];
            return next;
        });
        setStatusMessage(`Excluded ${ownedKeys.length} already-owned token${ownedKeys.length === 1 ? "" : "s"}.`);
    }, [tokens]);

    const excludeVisible = useCallback(() => {
        const keys = visibleTokens.map(tokenKey);
        if (keys.length === 0) return;
        setExcluded((prev) => {
            const next = new Set(prev);
            for (const k of keys) next.add(k);
            return next;
        });
        setBag((prev) => {
            const next = { ...prev };
            for (const k of keys) delete next[k];
            return next;
        });
        setStatusMessage(`Excluded ${keys.length} visible token${keys.length === 1 ? "" : "s"}.`);
    }, [visibleTokens]);

    const clearExclusions = useCallback(() => {
        setExcluded(new Set());
        setStatusMessage("Cleared all exclusions.");
    }, []);

    const handleSetAllSubmit = (e: FormEvent) => {
        e.preventDefault();
        const parsed = Number.parseInt(setAllValue.replace(/[^0-9]/g, ""), 10);
        if (!Number.isFinite(parsed) || parsed < 0) return;
        applyBatchQty(parsed, false);
    };

    // ---------------------------------------------------------------------------
    // Native <dialog> review & signing flow
    // ---------------------------------------------------------------------------

    useEffect(() => {
        const dialog = dialogRef.current;
        if (!dialog || typeof window === "undefined") return;
        if (submit.status !== "idle" && !dialog.open) {
            dialog.showModal();
        } else if (submit.status === "idle" && dialog.open) {
            dialog.close();
        }
    }, [submit.status]);

    // Safari fallback for closedby="any" light dismiss
    useEffect(() => {
        const dialog = dialogRef.current;
        if (!dialog || typeof window === "undefined") return;
        if ("closedBy" in HTMLDialogElement.prototype) return;

        let pressedOutside = false;
        const isOutside = (e: PointerEvent) => {
            const r = dialog.getBoundingClientRect();
            return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
        };
        const onDown = (e: PointerEvent) => {
            pressedOutside = isOutside(e);
        };
        const onUp = (e: PointerEvent) => {
            if (pressedOutside && isOutside(e) && submit.status !== "signing") {
                dialog.close();
            }
        };
        dialog.addEventListener("pointerdown", onDown);
        dialog.addEventListener("pointerup", onUp);
        return () => {
            dialog.removeEventListener("pointerdown", onDown);
            dialog.removeEventListener("pointerup", onUp);
        };
    }, [submit.status]);

    const openReview = useCallback(async () => {
        if (!address || cartAllocations.length === 0) return;
        setSubmit({ status: "planning" });
        try {
            const built = await planBatchBuy({
                allocations: cartAllocations,
                buyerAddress: address,
                referrer: activeReferrer,
                maxOpsPerBatch: DEFAULT_MAX_OPS_PER_BATCH,
            });
            if (built.batches.length === 0) {
                setSubmit({
                    status: "error",
                    message: "No valid listings survived on-chain verification (sold, expired, or price changed).",
                });
                return;
            }
            setSubmit({ status: "ready", plan: built, batchIdx: 0, hashes: [] });
        } catch (err) {
            setSubmit({
                status: "error",
                message: err instanceof Error ? err.message : "On-chain verification failed.",
            });
        }
    }, [address, cartAllocations, activeReferrer]);

    const signBatch = useCallback(
        async (plan: BatchBuyPlan, batchIdx: number, hashes: string[]) => {
            if (!client) return;
            const batch = plan.batches[batchIdx];
            if (!batch) return;
            setSubmit({ status: "signing", plan, batchIdx, hashes });
            try {
                const { transactionHash } = await submitBuyBatch(client, batch);
                const nextHashes = [...hashes, transactionHash];
                if (batchIdx + 1 >= plan.batches.length) {
                    setSubmit({ status: "done", plan, hashes: nextHashes });
                } else {
                    setSubmit({
                        status: "ready",
                        plan,
                        batchIdx: batchIdx + 1,
                        hashes: nextHashes,
                    });
                }
            } catch (err) {
                setSubmit({
                    status: "error",
                    message: err instanceof Error ? err.message : "Signing failed or rejected.",
                    plan,
                    batchIdx,
                    hashes,
                });
            }
        },
        [client],
    );

    const handleRechunk = useCallback(
        (newMaxOps: number) => {
            setSubmit((prev) => {
                if (!("plan" in prev) || !prev.plan) return prev;
                const hashes = prev.hashes ?? [];
                const nextPlan = rechunkRemainingBatches(prev.plan, hashes.length, newMaxOps);
                return {
                    status: "ready",
                    plan: nextPlan,
                    batchIdx: hashes.length,
                    hashes,
                };
            });
        },
        [],
    );

    const closeModal = useCallback(() => {
        const hadSuccess =
            submit.status === "done" ||
            (submit.status === "error" && (submit.hashes?.length ?? 0) > 0);
        setSubmit({ status: "idle" });
        if (hadSuccess) {
            // Clear quantities for items whose batches succeeded
            if ("plan" in submit && submit.plan) {
                const doneCount = submit.hashes?.length ?? 0;
                const purchasedKeys = new Set<string>();
                for (let i = 0; i < doneCount; i++) {
                    const batch = submit.plan.batches[i];
                    if (!batch) continue;
                    for (const it of batch.items) {
                        purchasedKeys.add(tokenKey(it.token));
                    }
                }
                if (purchasedKeys.size > 0) {
                    setBag((prev) => {
                        const next = { ...prev };
                        for (const k of purchasedKeys) delete next[k];
                        return next;
                    });
                }
            }
            void refreshLoaded();
        }
    }, [submit, refreshLoaded]);

    const handleDialogClose = () => {
        if (dialogRef.current) dialogRef.current.returnValue = "";
        if (submit.status !== "idle") closeModal();
    };

    const isHugeContract = (preflight?.items ?? 0) > HEAVY_CONTRACT_THRESHOLD;
    const isLargeContract = (preflight?.items ?? 0) > AUTO_LOAD_ITEM_LIMIT;

    return (
        <div className="container" style={{ paddingBlock: "2.5rem 5rem", maxWidth: "1360px" }}>
            <Link
                to="/labs"
                style={{
                    fontFamily: "var(--font-mono)",
                    fontSize: "0.8rem",
                    color: "var(--fg-muted)",
                    textDecoration: "none",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "0.35em",
                    marginBottom: "1rem",
                }}
            >
                <ArrowLeft size={14} aria-hidden="true" /> labs
            </Link>

            <header
                style={{
                    display: "flex",
                    alignItems: "flex-start",
                    justifyContent: "space-between",
                    flexWrap: "wrap",
                    gap: "1rem",
                    paddingBottom: "1.25rem",
                    borderBottom: "1px solid var(--border)",
                }}
            >
                <div style={{ minWidth: 0 }}>
                    <div
                        style={{
                            display: "flex",
                            alignItems: "center",
                            gap: "0.6rem",
                            flexWrap: "wrap",
                            marginBottom: "0.4rem",
                        }}
                    >
                        <h1
                            style={{
                                fontFamily: "var(--font-mono)",
                                fontSize: "clamp(1.2rem, 3.5vw, 1.75rem)",
                                letterSpacing: "-0.02em",
                                margin: 0,
                            }}
                        >
                            {lab?.title ?? "Batch Buyer"}
                        </h1>
                        <StatusBadge status={lab?.status ?? "beta"} />
                        <span style={{ fontFamily: "var(--font-mono)", fontSize: "0.75rem", color: "var(--fg-muted)" }}>
                            v{lab?.version ?? "0.1"}
                        </span>
                    </div>
                    <p style={{ color: "var(--fg-muted)", fontSize: "0.875rem", maxWidth: "66ch", margin: 0 }}>
                        {lab?.summary ??
                            "Load any objkt collection, set quantities across all tokens or individually, exclude items, and execute in as few signatures as possible."}
                    </p>
                </div>
            </header>

            {restoring ? (
                <p style={{ fontFamily: "var(--font-mono)", color: "var(--fg-muted)", fontSize: "0.8rem", marginTop: "2rem" }}>
                    // restoring session…
                </p>
            ) : !domain ? (
                <AccessGate />
            ) : !isMainnet ? (
                <NetworkGate />
            ) : (
                <>
                    <div className="batch-buy-workspace">
                    <div className="batch-buy-main">
                    {/* Section A: Omni-Search Command Bar */}
                    {(() => {
                        const intent = detectedIntentLabel(collectionInput);
                        const omniAnyLoading =
                            omni.loading.collections || omni.loading.artists || omni.loading.pieces;
                        return (
                            <form
                                onSubmit={handleLoadSubmit}
                                style={{
                                    border: "1px solid var(--border-2)",
                                    background: "var(--bg-2)",
                                    padding: "1rem",
                                    display: "flex",
                                    flexDirection: "column",
                                    gap: "0.7rem",
                                }}
                            >
                                <label htmlFor={collectionInputId} style={labelStyle}>
                                    Omni Search — artists, collections, pieces, KT1, tz1, .tez, or .hack.tez
                                </label>
                                <div style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem", alignItems: "center" }}>
                                    <div
                                        style={{
                                            position: "relative",
                                            flex: "1 1 320px",
                                            minWidth: 0,
                                            display: "flex",
                                            alignItems: "center",
                                            background: "var(--bg)",
                                            border: "1px solid var(--border-2)",
                                        }}
                                    >
                                        <Search
                                            size={15}
                                            aria-hidden="true"
                                            style={{ marginLeft: "0.65rem", color: "var(--fg-muted)", flexShrink: 0 }}
                                        />
                                        <input
                                            ref={omniInputRef}
                                            id={collectionInputId}
                                            name="collection"
                                            type="text"
                                            className="batch-buy-control"
                                            autoCorrect="off"
                                            autoCapitalize="none"
                                            spellCheck={false}
                                            enterKeyHint="search"
                                            placeholder="name, KT1…, tz1…, skllz.hack.tez, skullz.tez, or objkt URL"
                                            value={collectionInput}
                                            onChange={(e) => setCollectionInput(e.target.value)}
                                            style={{
                                                flex: 1,
                                                minWidth: 0,
                                                border: "none",
                                                background: "transparent",
                                                color: "var(--fg)",
                                                fontFamily: "var(--font-mono)",
                                                fontSize: "max(0.84rem, 13px)",
                                                padding: "0.52rem 0.55rem",
                                                minHeight: "40px",
                                                outline: "none",
                                            }}
                                        />
                                        {intent && (
                                            <span
                                                style={{
                                                    fontFamily: "var(--font-mono)",
                                                    fontSize: "0.6rem",
                                                    textTransform: "uppercase",
                                                    letterSpacing: "0.06em",
                                                    padding: "0.14rem 0.42rem",
                                                    border: `1px solid ${intent.color}`,
                                                    color: intent.color,
                                                    whiteSpace: "nowrap",
                                                    marginRight: "0.35rem",
                                                }}
                                            >
                                                {intent.text}
                                            </span>
                                        )}
                                        {collectionInput && (
                                            <button
                                                type="button"
                                                className="batch-buy-control"
                                                aria-label="Clear search input"
                                                onClick={() => {
                                                    setCollectionInput("");
                                                    setOmni((prev) => ({ ...prev, open: false }));
                                                }}
                                                style={{
                                                    background: "transparent",
                                                    border: "none",
                                                    color: "var(--fg-muted)",
                                                    cursor: "pointer",
                                                    padding: "0.35rem 0.5rem",
                                                    display: "inline-flex",
                                                }}
                                            >
                                                <X size={14} aria-hidden="true" />
                                            </button>
                                        )}
                                    </div>
                                    <button
                                        type="submit"
                                        className="batch-buy-control"
                                        disabled={preflightLoading}
                                        style={{
                                            ...ctrlBtn,
                                            borderColor: "var(--ok)",
                                            color: "var(--ok)",
                                            padding: "0.5rem 1.05rem",
                                            minHeight: "42px",
                                            fontWeight: 700,
                                            cursor: preflightLoading ? "wait" : "pointer",
                                        }}
                                    >
                                        {preflightLoading
                                            ? "Loading…"
                                            : omniAnyLoading && intent?.text === "omni"
                                              ? "Searching…"
                                              : (intent?.action ?? "Search")}
                                    </button>
                                </div>

                                <div
                                    style={{
                                        display: "flex",
                                        flexWrap: "wrap",
                                        alignItems: "center",
                                        justifyContent: "space-between",
                                        gap: "0.5rem",
                                        fontFamily: "var(--font-mono)",
                                        fontSize: "0.66rem",
                                        color: "var(--fg-muted)",
                                    }}
                                >
                                    <span>
                                        Mix artists, collections & individual pieces into one persistent bag · one sig checkout.
                                    </span>
                                    <button
                                        type="button"
                                        className="batch-buy-control"
                                        aria-expanded={showRefEditor}
                                        onClick={() => setShowRefEditor((v) => !v)}
                                        style={{
                                            background: "transparent",
                                            border: `1px solid ${activeReferrer ? "var(--info)" : "var(--border-2)"}`,
                                            color: activeReferrer ? "var(--info)" : "var(--fg-muted)",
                                            fontFamily: "var(--font-mono)",
                                            fontSize: "0.66rem",
                                            padding: "0.18rem 0.5rem",
                                            cursor: "pointer",
                                        }}
                                    >
                                        {activeReferrer
                                            ? `ref: ${shortAddr(activeReferrer)} [edit]`
                                            : "+ Referrer"}
                                    </button>
                                </div>

                                {showRefEditor && (
                                    <div
                                        style={{
                                            display: "flex",
                                            flexDirection: "column",
                                            gap: "0.3rem",
                                            paddingTop: "0.55rem",
                                            borderTop: "1px solid var(--border)",
                                        }}
                                    >
                                        <label htmlFor={refInputId} style={labelStyle}>
                                            Referrer address (optional)
                                        </label>
                                        <div style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem", alignItems: "center" }}>
                                            <input
                                                id={refInputId}
                                                name="referrer"
                                                type="text"
                                                className="batch-buy-control"
                                                autoCorrect="off"
                                                autoCapitalize="none"
                                                spellCheck={false}
                                                placeholder="tz1… (auto-filled from ?ref=)"
                                                value={referrerInput}
                                                onChange={(e) => setReferrerInput(e.target.value)}
                                                onBlur={() => setReferrerTouched(true)}
                                                aria-invalid={referrerTouched && refInvalid ? "true" : undefined}
                                                aria-describedby={refHelpId}
                                                style={{
                                                    ...inputStyle,
                                                    flex: "1 1 280px",
                                                    maxWidth: "420px",
                                                    background: "var(--bg)",
                                                    borderColor: referrerTouched && refInvalid ? "var(--err)" : "var(--border-2)",
                                                }}
                                            />
                                            {address && referrerInput.trim() !== address && (
                                                <button
                                                    type="button"
                                                    className="batch-buy-control"
                                                    onClick={() => {
                                                        setReferrerInput(address);
                                                        setReferrerTouched(false);
                                                    }}
                                                    style={ctrlBtn}
                                                >
                                                    Use my address
                                                </button>
                                            )}
                                            {referrerInput && (
                                                <button
                                                    type="button"
                                                    className="batch-buy-control"
                                                    onClick={() => {
                                                        setReferrerInput("");
                                                        setReferrerTouched(false);
                                                    }}
                                                    style={ctrlBtn}
                                                >
                                                    Clear
                                                </button>
                                            )}
                                        </div>
                                        <span
                                            id={refHelpId}
                                            style={{
                                                fontFamily: "var(--font-mono)",
                                                fontSize: "0.66rem",
                                                color: referrerTouched && refInvalid ? "var(--err)" : "var(--fg-muted)",
                                            }}
                                        >
                                            {referrerTouched && refInvalid
                                                ? "Enter a valid Tezos address (tz1/tz2/tz3/tz4/KT1)."
                                                : "Applied only on objkt v6+ listings that offer a referral bonus — 0 extra cost to you."}
                                        </span>
                                    </div>
                                )}
                            </form>
                        );
                    })()}

                    {/* Progressive Tabbed Omni Search Results Panel */}
                    {omni.open && (
                        <section
                            aria-label="Omni search results"
                            style={{
                                marginTop: "0.85rem",
                                border: "1px solid var(--border-2)",
                                background: "var(--bg-2)",
                                fontFamily: "var(--font-mono)",
                            }}
                        >
                            <div
                                style={{
                                    display: "flex",
                                    flexWrap: "wrap",
                                    alignItems: "center",
                                    justifyContent: "space-between",
                                    gap: "0.5rem",
                                    padding: "0.55rem 0.75rem",
                                    borderBottom: "1px solid var(--border)",
                                    background: "var(--bg)",
                                }}
                            >
                                <div role="tablist" aria-label="Search result categories" style={{ display: "flex", flexWrap: "wrap", gap: "0.35rem" }}>
                                    {(
                                        [
                                            {
                                                id: "collections",
                                                label: "Collections",
                                                count: omni.collections.length,
                                                loading: omni.loading.collections,
                                                icon: Package,
                                            },
                                            {
                                                id: "artists",
                                                label: "Artists",
                                                count: omni.artists.length,
                                                loading: omni.loading.artists,
                                                icon: User,
                                            },
                                            {
                                                id: "pieces",
                                                label: "Pieces",
                                                count: omni.pieces.length,
                                                loading: omni.loading.pieces,
                                                icon: ImageIcon,
                                            },
                                        ] as const
                                    ).map((tab) => {
                                        const Icon = tab.icon;
                                        const active = omni.activeTab === tab.id;
                                        return (
                                            <button
                                                key={tab.id}
                                                type="button"
                                                role="tab"
                                                aria-selected={active}
                                                className="batch-buy-control"
                                                onClick={() => {
                                                    omniAutoTabRef.current = false;
                                                    setOmni((prev) => ({ ...prev, activeTab: tab.id }));
                                                }}
                                                style={{
                                                    ...ctrlBtn,
                                                    minHeight: "30px",
                                                    padding: "0.25rem 0.65rem",
                                                    borderColor: active ? "var(--accent)" : "var(--border-2)",
                                                    color: active ? "var(--accent)" : "var(--fg-muted)",
                                                    background: active ? "var(--bg-2)" : "transparent",
                                                }}
                                            >
                                                <Icon size={12} aria-hidden="true" />
                                                {tab.label} ({tab.loading ? "…" : tab.count})
                                            </button>
                                        );
                                    })}
                                </div>
                                <button
                                    type="button"
                                    className="batch-buy-control"
                                    onClick={() => setOmni((prev) => ({ ...prev, open: false }))}
                                    style={{ ...ctrlBtn, minHeight: "28px", padding: "0.2rem 0.5rem" }}
                                >
                                    Close
                                </button>
                            </div>

                            <div style={{ padding: "0.85rem" }}>
                                {omni.activeTab === "collections" && (
                                    omni.loading.collections ? (
                                        <p style={{ margin: 0, fontSize: "0.75rem", color: "var(--fg-muted)" }}>
                                            // searching collections for "{omni.query}"…
                                        </p>
                                    ) : omni.errors.collections ? (
                                        <p style={{ margin: 0, fontSize: "0.75rem", color: "var(--err)" }}>
                                            // {omni.errors.collections}
                                        </p>
                                    ) : omni.collections.length === 0 ? (
                                        <p style={{ margin: 0, fontSize: "0.75rem", color: "var(--fg-muted)" }}>
                                            // no collections found for "{omni.query}".
                                        </p>
                                    ) : (
                                        <ul
                                            style={{
                                                listStyle: "none",
                                                margin: 0,
                                                padding: 0,
                                                display: "grid",
                                                gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))",
                                                gap: "0.6rem",
                                            }}
                                        >
                                            {omni.collections.map((res) => {
                                                const huge = res.items > HEAVY_CONTRACT_THRESHOLD;
                                                const large = res.items > AUTO_LOAD_ITEM_LIMIT;
                                                return (
                                                    <li key={res.contract}>
                                                        <button
                                                            type="button"
                                                            className="batch-buy-control"
                                                            onClick={() => handleSelectCollectionResult(res)}
                                                            style={{
                                                                width: "100%",
                                                                textAlign: "left",
                                                                background: "var(--bg)",
                                                                border: "1px solid var(--border)",
                                                                padding: "0.6rem",
                                                                display: "flex",
                                                                alignItems: "center",
                                                                gap: "0.65rem",
                                                                cursor: "pointer",
                                                                color: "var(--fg)",
                                                                fontFamily: "var(--font-mono)",
                                                            }}
                                                        >
                                                            <TokenThumb
                                                                displayUri={res.logo}
                                                                thumbnailUri={res.logo}
                                                                alt={res.name}
                                                                size={42}
                                                            />
                                                            <div style={{ minWidth: 0, flex: 1 }}>
                                                                <div style={{ fontSize: "0.78rem", fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                                                    {res.name}
                                                                </div>
                                                                <div style={{ fontSize: "0.65rem", color: "var(--fg-muted)", marginTop: "0.15rem" }}>
                                                                    {res.items.toLocaleString()} items · {res.activeListingCount.toLocaleString()} listed
                                                                </div>
                                                                <div style={{ display: "flex", alignItems: "center", gap: "0.4rem", marginTop: "0.2rem", fontSize: "0.64rem" }}>
                                                                    {res.floorPriceMutez && res.floorPriceMutez !== "0" && (
                                                                        <span style={{ color: "var(--ok)" }}>
                                                                            floor {mutezToTez(res.floorPriceMutez)} ꜩ
                                                                        </span>
                                                                    )}
                                                                    {(huge || large) && (
                                                                        <span
                                                                            style={{
                                                                                fontSize: "0.56rem",
                                                                                textTransform: "uppercase",
                                                                                padding: "0.08rem 0.35rem",
                                                                                border: `1px solid ${huge ? "var(--err)" : "var(--warn)"}`,
                                                                                color: huge ? "var(--err)" : "var(--warn)",
                                                                            }}
                                                                        >
                                                                            {huge ? "huge" : "large"}
                                                                        </span>
                                                                    )}
                                                                </div>
                                                            </div>
                                                        </button>
                                                    </li>
                                                );
                                            })}
                                        </ul>
                                    )
                                )}

                                {omni.activeTab === "artists" && (
                                    omni.loading.artists ? (
                                        <p style={{ margin: 0, fontSize: "0.75rem", color: "var(--fg-muted)" }}>
                                            // searching artists & .hack.tez domains for "{omni.query}"…
                                        </p>
                                    ) : omni.errors.artists ? (
                                        <p style={{ margin: 0, fontSize: "0.75rem", color: "var(--err)" }}>
                                            // {omni.errors.artists}
                                        </p>
                                    ) : omni.artists.length === 0 ? (
                                        <p style={{ margin: 0, fontSize: "0.75rem", color: "var(--fg-muted)" }}>
                                            // no artists found for "{omni.query}".
                                        </p>
                                    ) : (
                                        <ul
                                            style={{
                                                listStyle: "none",
                                                margin: 0,
                                                padding: 0,
                                                display: "grid",
                                                gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))",
                                                gap: "0.6rem",
                                            }}
                                        >
                                            {omni.artists.map((hit) => {
                                                const display = artistDisplayName(hit);
                                                return (
                                                    <li key={hit.address}>
                                                        <button
                                                            type="button"
                                                            className="batch-buy-control"
                                                            onClick={() => handleSelectArtistResult(hit)}
                                                            style={{
                                                                width: "100%",
                                                                textAlign: "left",
                                                                background: "var(--bg)",
                                                                border: "1px solid var(--border)",
                                                                padding: "0.6rem",
                                                                display: "flex",
                                                                alignItems: "center",
                                                                gap: "0.65rem",
                                                                cursor: "pointer",
                                                                color: "var(--fg)",
                                                                fontFamily: "var(--font-mono)",
                                                            }}
                                                        >
                                                            {hit.logo ? (
                                                                <TokenThumb
                                                                    displayUri={hit.logo}
                                                                    thumbnailUri={hit.logo}
                                                                    alt={display}
                                                                    size={42}
                                                                />
                                                            ) : (
                                                                <div
                                                                    aria-hidden="true"
                                                                    style={{
                                                                        width: 42,
                                                                        height: 42,
                                                                        background: "var(--bg-3)",
                                                                        border: "1px solid var(--border)",
                                                                        display: "flex",
                                                                        alignItems: "center",
                                                                        justifyContent: "center",
                                                                        color: "var(--fg-muted)",
                                                                        flexShrink: 0,
                                                                    }}
                                                                >
                                                                    <User size={18} />
                                                                </div>
                                                            )}
                                                            <div style={{ minWidth: 0, flex: 1 }}>
                                                                <div style={{ fontSize: "0.78rem", fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                                                    {display}
                                                                </div>
                                                                <div style={{ display: "flex", flexWrap: "wrap", gap: "0.25rem", marginTop: "0.2rem" }}>
                                                                    {hit.hackTezDomain && (
                                                                        <span style={{ fontSize: "0.58rem", padding: "0.06rem 0.35rem", border: "1px solid var(--accent)", color: "var(--accent)" }}>
                                                                            {hit.hackTezDomain}
                                                                        </span>
                                                                    )}
                                                                    {hit.tzdomain && (
                                                                        <span style={{ fontSize: "0.58rem", padding: "0.06rem 0.35rem", border: "1px solid var(--purple)", color: "var(--purple)" }}>
                                                                            {hit.tzdomain}
                                                                        </span>
                                                                    )}
                                                                </div>
                                                                <div style={{ fontSize: "0.62rem", color: "var(--fg-muted)", marginTop: "0.18rem" }}>
                                                                    {shortAddr(hit.address)}
                                                                </div>
                                                            </div>
                                                        </button>
                                                    </li>
                                                );
                                            })}
                                        </ul>
                                    )
                                )}

                                {omni.activeTab === "pieces" && (
                                    omni.loading.pieces ? (
                                        <p style={{ margin: 0, fontSize: "0.75rem", color: "var(--fg-muted)" }}>
                                            // searching buyable pieces for "{omni.query}"…
                                        </p>
                                    ) : omni.errors.pieces ? (
                                        <p style={{ margin: 0, fontSize: "0.75rem", color: "var(--err)" }}>
                                            // {omni.errors.pieces}
                                        </p>
                                    ) : omni.pieces.length === 0 ? (
                                        <p style={{ margin: 0, fontSize: "0.75rem", color: "var(--fg-muted)" }}>
                                            {omni.piecesTimedOut
                                                ? "// piece name search timed out on objkt — try the Collections or Artists tab, or paste an objkt.com/tokens/… URL."
                                                : `// no buyable pieces found for "${omni.query}".`}
                                        </p>
                                    ) : (
                                        <>
                                            {omni.piecesTimedOut && (
                                                <p style={{ margin: "0 0 0.6rem 0", fontSize: "0.68rem", color: "var(--warn)" }}>
                                                    // showing tag matches (objkt name search timed out).
                                                </p>
                                            )}
                                            <ul
                                                style={{
                                                    listStyle: "none",
                                                    margin: 0,
                                                    padding: 0,
                                                    display: "grid",
                                                    gridTemplateColumns: "repeat(auto-fill, minmax(185px, 1fr))",
                                                    gap: "0.6rem",
                                                }}
                                            >
                                                {omni.pieces.map((tok) => {
                                                    const k = tokenKey(tok);
                                                    const inBagQty = bag[k]?.qty ?? 0;
                                                    const floorIsPrimary = tok.listings[0]?.isPrimary ?? null;
                                                    return (
                                                        <li
                                                            key={k}
                                                            style={{
                                                                border: `1px solid ${inBagQty > 0 ? "var(--ok)" : "var(--border)"}`,
                                                                background: inBagQty > 0 ? "var(--ok-bg)" : "var(--bg)",
                                                                padding: "0.55rem",
                                                                display: "flex",
                                                                flexDirection: "column",
                                                                gap: "0.4rem",
                                                            }}
                                                        >
                                                            <a
                                                                href={`https://objkt.com/tokens/${tok.fa2}/${tok.tokenId}`}
                                                                target="_blank"
                                                                rel="noopener noreferrer"
                                                                style={{ display: "flex", justifyContent: "center" }}
                                                            >
                                                                <TokenThumb
                                                                    displayUri={tok.displayUri}
                                                                    thumbnailUri={tok.thumbnailUri}
                                                                    alt={tok.name}
                                                                    size={150}
                                                                />
                                                            </a>
                                                            <div style={{ fontSize: "0.74rem", fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={tok.name}>
                                                                {tok.name}
                                                            </div>
                                                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: "0.68rem" }}>
                                                                <span style={{ color: "var(--ok)", display: "inline-flex", alignItems: "center", gap: "0.25rem" }}>
                                                                    {tok.floorMutez ? `${mutezToTez(tok.floorMutez)} ꜩ` : "—"}
                                                                    {floorIsPrimary !== null && (
                                                                        <span style={{ fontSize: "0.54rem", padding: "0.04rem 0.25rem", border: `1px solid ${floorIsPrimary ? "var(--ok)" : "var(--border-2)"}`, color: floorIsPrimary ? "var(--ok)" : "var(--fg-muted)" }}>
                                                                            {floorIsPrimary ? "1st" : "2nd"}
                                                                        </span>
                                                                    )}
                                                                </span>
                                                                <button
                                                                    type="button"
                                                                    className="batch-buy-control"
                                                                    onClick={() => void runPreflight(tok.fa2, { syncUrl: true })}
                                                                    style={{
                                                                        background: "transparent",
                                                                        border: "none",
                                                                        padding: 0,
                                                                        fontSize: "0.6rem",
                                                                        color: "var(--accent)",
                                                                        cursor: "pointer",
                                                                        fontFamily: "var(--font-mono)",
                                                                        maxWidth: "95px",
                                                                        overflow: "hidden",
                                                                        textOverflow: "ellipsis",
                                                                        whiteSpace: "nowrap",
                                                                    }}
                                                                    title={`Open ${tok.collectionName ?? tok.fa2}`}
                                                                >
                                                                    {tok.collectionName ?? shortAddr(tok.fa2)} →
                                                                </button>
                                                            </div>
                                                            <div style={{ marginTop: "auto" }}>
                                                                {inBagQty > 0 ? (
                                                                    <QtyStepper
                                                                        token={tok}
                                                                        max={tok.maxBuyable}
                                                                        value={inBagQty}
                                                                        disabled={false}
                                                                        onChange={(next) => setBagQty(tok, next, "all")}
                                                                    />
                                                                ) : (
                                                                    <button
                                                                        type="button"
                                                                        className="batch-buy-control"
                                                                        onClick={() => {
                                                                            setBagQty(tok, 1, "all");
                                                                            setBagOpen(true);
                                                                            setStatusMessage(`Added "${tok.name}" to bag.`);
                                                                        }}
                                                                        style={{ ...ctrlBtn, width: "100%", justifyContent: "center", minHeight: "30px", borderColor: "var(--ok)", color: "var(--ok)" }}
                                                                    >
                                                                        + Bag
                                                                    </button>
                                                                )}
                                                            </div>
                                                        </li>
                                                    );
                                                })}
                                            </ul>
                                        </>
                                    )
                                )}
                            </div>
                        </section>
                    )}

                    {loadError && (
                        <p
                            role="alert"
                            style={{
                                fontFamily: "var(--font-mono)",
                                fontSize: "0.78rem",
                                color: "var(--err)",
                                background: "var(--err-bg)",
                                border: "1px solid var(--err)",
                                padding: "0.65rem 0.85rem",
                                marginTop: "0.85rem",
                            }}
                        >
                            // {loadError}
                        </p>
                    )}

                    {/* Back to search results pill when drilling into a result */}
                    {omni.query && !omni.open && (
                        <div style={{ marginTop: "0.85rem" }}>
                            <button
                                type="button"
                                className="batch-buy-control"
                                onClick={() => setOmni((prev) => ({ ...prev, open: true }))}
                                style={{
                                    ...ctrlBtn,
                                    minHeight: "30px",
                                    fontSize: "0.7rem",
                                    borderColor: "var(--accent)",
                                    color: "var(--accent)",
                                }}
                            >
                                <ArrowLeft size={12} aria-hidden="true" />
                                Back to search results ("{omni.query}")
                            </button>
                        </div>
                    )}

                    {/* Empty browse onboarding when nothing is loaded yet */}
                    {workspaceMode === "none" && !omni.open && !preflightLoading && !loadError && (
                        <section
                            aria-label="How Batch Buyer works"
                            style={{
                                marginTop: "1rem",
                                border: "1px solid var(--border)",
                                background: "var(--bg-2)",
                                padding: "1.25rem",
                                fontFamily: "var(--font-mono)",
                            }}
                        >
                            <p style={{ margin: "0 0 0.85rem 0", fontSize: "0.78rem", color: "var(--fg-muted)" }}>
                                // how it works — build one multi-collection transaction
                            </p>
                            <ol
                                style={{
                                    listStyle: "none",
                                    margin: 0,
                                    padding: 0,
                                    display: "grid",
                                    gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))",
                                    gap: "0.75rem",
                                }}
                            >
                                {[
                                    {
                                        step: "01",
                                        title: "Search or paste",
                                        desc: "Artist, collection, piece, KT1, tz1, .tez, or .hack.tez.",
                                    },
                                    {
                                        step: "02",
                                        title: "Pick what you want",
                                        desc: "Filter primary/secondary, set 1 of each, or tweak counts.",
                                    },
                                    {
                                        step: "03",
                                        title: "Add more & sign once",
                                        desc: "Your Bulk Tx Bag stays right there while you browse more.",
                                    },
                                ].map((item) => (
                                    <li
                                        key={item.step}
                                        style={{
                                            border: "1px solid var(--border)",
                                            background: "var(--bg)",
                                            padding: "0.75rem",
                                        }}
                                    >
                                        <span style={{ fontSize: "0.66rem", color: "var(--accent)" }}>
                                            {item.step}
                                        </span>
                                        <div style={{ fontSize: "0.8rem", fontWeight: 700, margin: "0.2rem 0" }}>
                                            {item.title}
                                        </div>
                                        <p style={{ margin: 0, fontSize: "0.7rem", color: "var(--fg-muted)", lineHeight: 1.45 }}>
                                            {item.desc}
                                        </p>
                                    </li>
                                ))}
                            </ol>
                        </section>
                    )}

                    {/* Section B-1: Artist Workspace Header + Collections Strip */}
                    {workspaceMode === "artist" && artistInfo && (
                        <section
                            aria-label="Artist details"
                            style={{
                                marginTop: "1rem",
                                border: "1px solid var(--border-2)",
                                background: "var(--bg-2)",
                                padding: "0.95rem 1rem",
                                display: "flex",
                                flexDirection: "column",
                                gap: "0.8rem",
                            }}
                        >
                            <div
                                style={{
                                    display: "flex",
                                    flexWrap: "wrap",
                                    alignItems: "center",
                                    justifyContent: "space-between",
                                    gap: "0.85rem",
                                }}
                            >
                                <div style={{ display: "flex", alignItems: "center", gap: "0.75rem", minWidth: 0 }}>
                                    {artistInfo.logo ? (
                                        <TokenThumb
                                            displayUri={artistInfo.logo}
                                            thumbnailUri={artistInfo.logo}
                                            alt={artistDisplayName(artistInfo)}
                                            size={48}
                                        />
                                    ) : (
                                        <div
                                            aria-hidden="true"
                                            style={{
                                                width: 48,
                                                height: 48,
                                                background: "var(--bg-3)",
                                                border: "1px solid var(--border)",
                                                display: "flex",
                                                alignItems: "center",
                                                justifyContent: "center",
                                                color: "var(--fg-muted)",
                                                flexShrink: 0,
                                            }}
                                        >
                                            <User size={22} />
                                        </div>
                                    )}
                                    <div style={{ minWidth: 0 }}>
                                        <div style={{ display: "flex", alignItems: "center", gap: "0.45rem", flexWrap: "wrap" }}>
                                            <h2 style={{ fontFamily: "var(--font-mono)", fontSize: "0.98rem", margin: 0, color: "var(--fg)" }}>
                                                {artistDisplayName(artistInfo)}
                                            </h2>
                                            {artistInfo.hackTezDomain && (
                                                <span style={{ fontFamily: "var(--font-mono)", fontSize: "0.62rem", padding: "0.1rem 0.4rem", border: "1px solid var(--accent)", color: "var(--accent)" }}>
                                                    {artistInfo.hackTezDomain}
                                                </span>
                                            )}
                                            {artistInfo.tzdomain && (
                                                <span style={{ fontFamily: "var(--font-mono)", fontSize: "0.62rem", padding: "0.1rem 0.4rem", border: "1px solid var(--purple)", color: "var(--purple)" }}>
                                                    {artistInfo.tzdomain}
                                                </span>
                                            )}
                                            <a
                                                href={`https://objkt.com/users/${artistInfo.address}`}
                                                target="_blank"
                                                rel="noopener noreferrer"
                                                style={{
                                                    fontFamily: "var(--font-mono)",
                                                    fontSize: "0.7rem",
                                                    color: "var(--accent)",
                                                    display: "inline-flex",
                                                    alignItems: "center",
                                                    gap: "0.2rem",
                                                    textDecoration: "none",
                                                }}
                                            >
                                                objkt <ExternalLink size={11} aria-hidden="true" />
                                            </a>
                                        </div>
                                        <div style={{ fontFamily: "var(--font-mono)", fontSize: "0.7rem", color: "var(--fg-muted)", marginTop: "0.2rem" }}>
                                            {shortAddr(artistInfo.address)} · {artistInfo.collections.length} collection{artistInfo.collections.length === 1 ? "" : "s"}
                                        </div>
                                    </div>
                                </div>

                                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "0.45rem" }}>
                                    <fieldset style={{ display: "inline-flex", border: "1px solid var(--border-2)", margin: 0, padding: 0 }}>
                                        <legend className="sr-only">Artist feed mode</legend>
                                        <button
                                            type="button"
                                            className="batch-buy-control"
                                            aria-pressed={artistFeedMode === "created"}
                                            onClick={() => handleArtistFeedModeChange("created")}
                                            style={{
                                                ...ctrlBtn,
                                                border: "none",
                                                minHeight: "30px",
                                                background: artistFeedMode === "created" ? "var(--bg)" : "var(--bg-2)",
                                                color: artistFeedMode === "created" ? "var(--accent)" : "var(--fg-muted)",
                                            }}
                                        >
                                            Created by artist
                                        </button>
                                        <button
                                            type="button"
                                            className="batch-buy-control"
                                            aria-pressed={artistFeedMode === "selling"}
                                            onClick={() => handleArtistFeedModeChange("selling")}
                                            style={{
                                                ...ctrlBtn,
                                                border: "none",
                                                borderLeft: "1px solid var(--border-2)",
                                                minHeight: "30px",
                                                background: artistFeedMode === "selling" ? "var(--bg)" : "var(--bg-2)",
                                                color: artistFeedMode === "selling" ? "var(--accent)" : "var(--fg-muted)",
                                            }}
                                        >
                                            Listed by wallet
                                        </button>
                                    </fieldset>
                                    <button
                                        type="button"
                                        className="batch-buy-control"
                                        onClick={() => void handleCopyShareLink()}
                                        title={shareUrl}
                                        style={{
                                            ...ctrlBtn,
                                            borderColor: copiedShare ? "var(--ok)" : "var(--border-2)",
                                            color: copiedShare ? "var(--ok)" : "var(--fg)",
                                        }}
                                    >
                                        {copiedShare ? (
                                            <>
                                                <Check size={12} aria-hidden="true" />
                                                Copied!
                                            </>
                                        ) : (
                                            <>
                                                <Link2 size={12} aria-hidden="true" />
                                                Share link
                                            </>
                                        )}
                                    </button>
                                </div>
                            </div>

                            {artistInfo.collections.length > 0 && (
                                <div style={{ display: "flex", flexWrap: "wrap", gap: "0.4rem", paddingTop: "0.55rem", borderTop: "1px solid var(--border)" }}>
                                    {artistInfo.collections.map((c) => (
                                        <button
                                            key={c.contract}
                                            type="button"
                                            className="batch-buy-control"
                                            onClick={() => handleSelectCollectionResult(c)}
                                            style={{
                                                ...ctrlBtn,
                                                minHeight: "28px",
                                                fontSize: "0.68rem",
                                                padding: "0.2rem 0.55rem",
                                                background: "var(--bg)",
                                            }}
                                        >
                                            <span>{c.name}</span>
                                            <span style={{ color: "var(--fg-muted)" }}>· {c.items}</span>
                                            {c.floorPriceMutez && c.floorPriceMutez !== "0" && (
                                                <span style={{ color: "var(--ok)" }}>· {mutezToTez(c.floorPriceMutez)} ꜩ</span>
                                            )}
                                        </button>
                                    ))}
                                </div>
                            )}
                        </section>
                    )}

                    {/* Section B-2: Collection header + Preflight warning gate */}
                    {workspaceMode === "collection" && preflight && (
                        <section
                            aria-label="Collection details"
                            style={{
                                marginTop: "1rem",
                                border: "1px solid var(--border)",
                                background: "var(--bg-2)",
                                padding: "0.9rem 1rem",
                                display: "flex",
                                flexWrap: "wrap",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: "0.85rem",
                            }}
                        >
                            <div style={{ display: "flex", alignItems: "center", gap: "0.75rem", minWidth: 0 }}>
                                <TokenThumb
                                    displayUri={preflight.logo}
                                    thumbnailUri={preflight.logo}
                                    alt={preflight.name}
                                    size={48}
                                />
                                <div style={{ minWidth: 0 }}>
                                    <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap" }}>
                                        <h2
                                            style={{
                                                fontFamily: "var(--font-mono)",
                                                fontSize: "0.95rem",
                                                margin: 0,
                                                color: "var(--fg)",
                                            }}
                                        >
                                            {preflight.name}
                                        </h2>
                                        <a
                                            href={`https://objkt.com/collections/${preflight.contract}`}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            style={{
                                                fontFamily: "var(--font-mono)",
                                                fontSize: "0.7rem",
                                                color: "var(--accent)",
                                                display: "inline-flex",
                                                alignItems: "center",
                                                gap: "0.2rem",
                                                textDecoration: "none",
                                            }}
                                        >
                                            objkt <ExternalLink size={11} aria-hidden="true" />
                                        </a>
                                    </div>
                                    <div
                                        style={{
                                            fontFamily: "var(--font-mono)",
                                            fontSize: "0.72rem",
                                            color: "var(--fg-muted)",
                                            display: "flex",
                                            flexWrap: "wrap",
                                            gap: "0.3rem 0.9rem",
                                            marginTop: "0.2rem",
                                        }}
                                    >
                                        <span>{preflight.items.toLocaleString()} items</span>
                                        <span>{preflight.activeListingCount.toLocaleString()} active listings</span>
                                        {preflight.floorPriceMutez && preflight.floorPriceMutez !== "0" && (
                                            <span>floor {mutezToTez(preflight.floorPriceMutez)} ꜩ</span>
                                        )}
                                    </div>
                                </div>
                            </div>

                            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "0.45rem" }}>
                                <button
                                    type="button"
                                    className="batch-buy-control"
                                    onClick={() => void handleCopyShareLink()}
                                    title={shareUrl}
                                    style={{
                                        ...ctrlBtn,
                                        borderColor: copiedShare ? "var(--ok)" : "var(--border-2)",
                                        color: copiedShare ? "var(--ok)" : "var(--fg)",
                                    }}
                                >
                                    {copiedShare ? (
                                        <>
                                            <Check size={12} aria-hidden="true" />
                                            Copied!
                                        </>
                                    ) : (
                                        <>
                                            <Link2 size={12} aria-hidden="true" />
                                            Share link
                                        </>
                                    )}
                                </button>
                                {isLargeContract && !needsConfirmLoad && (
                                    <button
                                        type="button"
                                        className="batch-buy-control"
                                        aria-expanded={showServerFilters}
                                        onClick={() => setShowServerFilters((v) => !v)}
                                        style={ctrlBtn}
                                    >
                                        <SlidersHorizontal size={12} aria-hidden="true" />
                                        {showServerFilters ? "Hide server filters" : "Server filters"}
                                    </button>
                                )}
                            </div>
                        </section>
                    )}

                    {/* Preflight warning & server-side filters */}
                    {preflight && (needsConfirmLoad || showServerFilters) && (
                        <form
                            onSubmit={handleServerFilterSubmit}
                            style={{
                                marginTop: "0.75rem",
                                border: `1px solid ${isHugeContract ? "var(--err)" : isLargeContract ? "var(--warn)" : "var(--border)"}`,
                                background: isHugeContract ? "var(--err-bg)" : isLargeContract ? "var(--warn-bg)" : "var(--bg-2)",
                                padding: "1rem",
                                display: "flex",
                                flexDirection: "column",
                                gap: "0.8rem",
                                fontFamily: "var(--font-mono)",
                            }}
                        >
                            {needsConfirmLoad && (
                                <div style={{ display: "flex", gap: "0.6rem", alignItems: "flex-start" }}>
                                    <AlertTriangle
                                        size={18}
                                        aria-hidden="true"
                                        style={{
                                            color: isHugeContract ? "var(--err)" : "var(--warn)",
                                            flexShrink: 0,
                                            marginTop: "0.15rem",
                                        }}
                                    />
                                    <div>
                                        <p
                                            style={{
                                                margin: "0 0 0.25rem 0",
                                                fontSize: "0.85rem",
                                                fontWeight: 700,
                                                color: isHugeContract ? "var(--err)" : "var(--warn)",
                                            }}
                                        >
                                            {isHugeContract
                                                ? `// huge contract warning — ${preflight.items.toLocaleString()} tokens`
                                                : `// large collection — ${preflight.items.toLocaleString()} tokens`}
                                        </p>
                                        <p style={{ margin: 0, fontSize: "0.74rem", color: "var(--fg-2)" }}>
                                            {isHugeContract
                                                ? "Loading this entire contract at once would freeze or crash your browser. Filter on the server (creator, seller, name, or max price) and load one page at a time."
                                                : "To keep things snappy, load this collection in pages or narrow it down with server-side filters first."}
                                        </p>
                                    </div>
                                </div>
                            )}

                            <div
                                style={{
                                    display: "grid",
                                    gridTemplateColumns: "repeat(auto-fit, minmax(175px, 1fr))",
                                    gap: "0.65rem",
                                }}
                            >
                                <label style={{ display: "flex", flexDirection: "column", gap: "0.25rem" }}>
                                    <span style={labelStyle}>Creator address</span>
                                    <input
                                        type="text"
                                        className="batch-buy-control"
                                        placeholder="tz1… (optional)"
                                        value={serverCreator}
                                        onChange={(e) => setServerCreator(e.target.value)}
                                        style={{ ...inputStyle, background: "var(--bg)" }}
                                    />
                                </label>
                                <label style={{ display: "flex", flexDirection: "column", gap: "0.25rem" }}>
                                    <span style={labelStyle}>Seller address</span>
                                    <input
                                        type="text"
                                        className="batch-buy-control"
                                        placeholder="tz1… (optional)"
                                        value={serverSeller}
                                        onChange={(e) => setServerSeller(e.target.value)}
                                        style={{ ...inputStyle, background: "var(--bg)" }}
                                    />
                                </label>
                                <label style={{ display: "flex", flexDirection: "column", gap: "0.25rem" }}>
                                    <span style={labelStyle}>Name contains</span>
                                    <input
                                        type="text"
                                        className="batch-buy-control"
                                        placeholder="optional"
                                        value={serverName}
                                        onChange={(e) => setServerName(e.target.value)}
                                        style={{ ...inputStyle, background: "var(--bg)" }}
                                    />
                                </label>
                                <label style={{ display: "flex", flexDirection: "column", gap: "0.25rem" }}>
                                    <span style={labelStyle}>Max price (ꜩ)</span>
                                    <input
                                        type="text"
                                        inputMode="decimal"
                                        className="batch-buy-control"
                                        placeholder="optional"
                                        value={serverMaxPrice}
                                        onChange={(e) => setServerMaxPrice(e.target.value)}
                                        style={{ ...inputStyle, background: "var(--bg)" }}
                                    />
                                </label>
                                <label style={{ display: "flex", flexDirection: "column", gap: "0.25rem" }}>
                                    <span style={labelStyle}>Server order</span>
                                    <select
                                        className="batch-buy-control"
                                        value={serverSort}
                                        onChange={(e) => setServerSort(e.target.value as ServerSort)}
                                        style={{ ...inputStyle, background: "var(--bg)" }}
                                    >
                                        <option value="pk-asc">Token order ↑</option>
                                        <option value="pk-desc">Newest first</option>
                                        <option value="price-asc">Cheapest first</option>
                                        <option value="price-desc">Most expensive</option>
                                    </select>
                                </label>
                                <label style={{ display: "flex", flexDirection: "column", gap: "0.25rem" }}>
                                    <span style={labelStyle}>Page size</span>
                                    <select
                                        className="batch-buy-control"
                                        value={pageSize}
                                        onChange={(e) => setPageSize(Number(e.target.value))}
                                        style={{ ...inputStyle, background: "var(--bg)" }}
                                    >
                                        <option value={50}>50 tokens</option>
                                        <option value={100}>100 tokens</option>
                                        <option value={200}>200 tokens</option>
                                    </select>
                                </label>
                            </div>

                            <div
                                style={{
                                    display: "flex",
                                    flexWrap: "wrap",
                                    alignItems: "center",
                                    justifyContent: "space-between",
                                    gap: "0.75rem",
                                }}
                            >
                                <label
                                    style={{
                                        display: "inline-flex",
                                        alignItems: "center",
                                        gap: "0.45rem",
                                        fontSize: "0.76rem",
                                        cursor: "pointer",
                                    }}
                                >
                                    <input
                                        type="checkbox"
                                        checked={listedOnly}
                                        onChange={(e) => setListedOnly(e.target.checked)}
                                    />
                                    Listed only (active XTZ asks)
                                </label>

                                <button
                                    type="submit"
                                    className="batch-buy-control"
                                    disabled={loadingTokens}
                                    style={{
                                        ...ctrlBtn,
                                        borderColor: "var(--ok)",
                                        color: "var(--ok)",
                                        fontWeight: 700,
                                        padding: "0.45rem 1rem",
                                        cursor: loadingTokens ? "wait" : "pointer",
                                    }}
                                >
                                    {loadingTokens
                                        ? "Loading…"
                                        : needsConfirmLoad
                                          ? `Load first ${pageSize} tokens →`
                                          : `Reload with filters (${pageSize}/page)`}
                                </button>
                            </div>
                        </form>
                    )}

                    {/* Status line (aria-live) */}
                    {statusMessage && (
                        <p
                            role="status"
                            aria-live="polite"
                            style={{
                                fontFamily: "var(--font-mono)",
                                fontSize: "0.74rem",
                                color: "var(--fg-muted)",
                                margin: "0.85rem 0 0 0",
                            }}
                        >
                            // {statusMessage}
                            {(loadingTokens || loadingMore) && (
                                <button
                                    type="button"
                                    className="batch-buy-control"
                                    onClick={cancelInFlight}
                                    style={{ ...ctrlBtn, marginLeft: "0.75rem", minHeight: "26px", padding: "0.15rem 0.5rem" }}
                                >
                                    Cancel
                                </button>
                            )}
                        </p>
                    )}

                    {/* Section C: Batch-level operations + Primary/Secondary toggle */}
                    {tokens.length > 0 && (
                        <section
                            aria-label="Batch operations"
                            style={{
                                marginTop: "1rem",
                                border: "1px solid var(--border)",
                                background: "var(--bg-2)",
                                padding: "0.85rem 1rem",
                                display: "flex",
                                flexDirection: "column",
                                gap: "0.7rem",
                            }}
                        >
                            <div
                                style={{
                                    display: "flex",
                                    flexWrap: "wrap",
                                    alignItems: "center",
                                    justifyContent: "space-between",
                                    gap: "0.6rem",
                                }}
                            >
                                <fieldset
                                    style={{
                                        display: "inline-flex",
                                        border: "1px solid var(--border-2)",
                                        margin: 0,
                                        padding: 0,
                                    }}
                                >
                                    <legend className="sr-only">Market type filter</legend>
                                    {(
                                        [
                                            { id: "all", label: "All markets" },
                                            { id: "primary", label: `Primary only (${marketCounts.primary})` },
                                            { id: "secondary", label: `Secondary only (${marketCounts.secondary})` },
                                        ] as Array<{ id: MarketScope; label: string }>
                                    ).map((opt, idx) => {
                                        const active = marketScope === opt.id;
                                        return (
                                            <button
                                                key={opt.id}
                                                type="button"
                                                className="batch-buy-control"
                                                aria-pressed={active}
                                                onClick={() => handleMarketScopeChange(opt.id)}
                                                style={{
                                                    ...ctrlBtn,
                                                    border: "none",
                                                    borderLeft: idx > 0 ? "1px solid var(--border-2)" : "none",
                                                    background: active ? "var(--bg)" : "var(--bg-2)",
                                                    color: active ? "var(--accent)" : "var(--fg-muted)",
                                                    fontWeight: active ? 700 : 400,
                                                    minHeight: "30px",
                                                    padding: "0.25rem 0.65rem",
                                                }}
                                            >
                                                {opt.label}
                                            </button>
                                        );
                                    })}
                                </fieldset>
                                <span style={{ fontFamily: "var(--font-mono)", fontSize: "0.66rem", color: "var(--fg-muted)" }}>
                                    primary = seller wallet matches artist
                                </span>
                            </div>

                            <div
                                style={{
                                    display: "flex",
                                    flexWrap: "wrap",
                                    alignItems: "center",
                                    justifyContent: "space-between",
                                    gap: "0.5rem",
                                    fontFamily: "var(--font-mono)",
                                    fontSize: "0.72rem",
                                    color: "var(--fg-muted)",
                                }}
                            >
                                <span>
                                    Batch ops apply to{" "}
                                    <strong style={{ color: "var(--fg)" }}>{batchTargetTokens.length}</strong> visible
                                    buyable token{batchTargetTokens.length === 1 ? "" : "s"}
                                    {marketScope !== "all" ? ` (${marketScope})` : ""} (excluded skipped)
                                </span>
                                {excluded.size > 0 && (
                                    <button
                                        type="button"
                                        className="batch-buy-control"
                                        onClick={clearExclusions}
                                        style={{ ...ctrlBtn, minHeight: "28px" }}
                                    >
                                        Clear exclusions ({excluded.size})
                                    </button>
                                )}
                            </div>

                            <div style={{ display: "flex", flexWrap: "wrap", gap: "0.45rem", alignItems: "center" }}>
                                <button
                                    type="button"
                                    className="batch-buy-control"
                                    onClick={() => applyBatchQty(1, false)}
                                    style={{ ...ctrlBtn, borderColor: "var(--ok)", color: "var(--ok)" }}
                                >
                                    1 of each
                                </button>
                                {ownedLoadedCount > 0 && (
                                    <button
                                        type="button"
                                        className="batch-buy-control"
                                        onClick={() => applyBatchQty(1, true)}
                                        style={ctrlBtn}
                                    >
                                        1 of each unowned
                                    </button>
                                )}
                                <button
                                    type="button"
                                    className="batch-buy-control"
                                    onClick={() => deltaBatchQty(1)}
                                    style={ctrlBtn}
                                >
                                    +1 all
                                </button>
                                <button
                                    type="button"
                                    className="batch-buy-control"
                                    onClick={() => deltaBatchQty(-1)}
                                    style={ctrlBtn}
                                >
                                    −1 all
                                </button>
                                <button
                                    type="button"
                                    className="batch-buy-control"
                                    onClick={clearBatchQty}
                                    style={ctrlBtn}
                                >
                                    Clear view
                                </button>

                                <form
                                    onSubmit={handleSetAllSubmit}
                                    style={{ display: "inline-flex", alignItems: "center", gap: "0.35rem" }}
                                >
                                    <label htmlFor={setAllInputId} className="sr-only">
                                        Set all quantities to
                                    </label>
                                    <input
                                        id={setAllInputId}
                                        type="text"
                                        inputMode="numeric"
                                        pattern="[0-9]*"
                                        className="batch-buy-control"
                                        value={setAllValue}
                                        onChange={(e) => setSetAllValue(e.target.value.replace(/[^0-9]/g, ""))}
                                        style={{ ...inputStyle, width: "3.5rem", textAlign: "center", minHeight: "34px", background: "var(--bg)" }}
                                    />
                                    <button type="submit" className="batch-buy-control" style={ctrlBtn}>
                                        Set all
                                    </button>
                                </form>

                                {ownedLoadedCount > 0 && (
                                    <button
                                        type="button"
                                        className="batch-buy-control"
                                        onClick={excludeOwned}
                                        style={ctrlBtn}
                                    >
                                        Exclude owned ({ownedLoadedCount})
                                    </button>
                                )}
                                <button
                                    type="button"
                                    className="batch-buy-control"
                                    onClick={excludeVisible}
                                    style={ctrlBtn}
                                >
                                    Exclude visible
                                </button>
                            </div>
                        </section>
                    )}

                    {/* Section D: Local filter / search / sort / view bar */}
                    {tokens.length > 0 && (
                        <search
                            style={{
                                display: "flex",
                                flexWrap: "wrap",
                                gap: "0.5rem",
                                alignItems: "center",
                                marginTop: "0.85rem",
                            }}
                        >
                            <input
                                type="search"
                                className="batch-buy-control"
                                aria-label="Search loaded tokens"
                                placeholder="search loaded name / #id"
                                value={search}
                                onChange={(e) => setSearch(e.target.value)}
                                style={{ ...inputStyle, flex: "1 1 200px", minWidth: 0 }}
                            />
                            <select
                                className="batch-buy-control"
                                aria-label="Filter loaded tokens"
                                value={localFilter}
                                onChange={(e) => setLocalFilter(e.target.value as LocalFilter)}
                                style={inputStyle}
                            >
                                <option value="all">All ({tokens.length})</option>
                                <option value="buyable">Buyable</option>
                                <option value="in-cart">In cart ({cartSummary.tokenCount})</option>
                                <option value="unowned">Unowned</option>
                                <option value="excluded">Excluded ({excluded.size})</option>
                                <option value="unlisted">Unlisted</option>
                            </select>
                            <input
                                type="text"
                                inputMode="decimal"
                                className="batch-buy-control"
                                aria-label="Max price in XTZ"
                                placeholder="≤ max ꜩ"
                                value={localMaxPrice}
                                onChange={(e) => setLocalMaxPrice(e.target.value)}
                                style={{ ...inputStyle, width: "6.5rem" }}
                            />
                            <select
                                className="batch-buy-control"
                                aria-label="Sort loaded tokens"
                                value={localSort}
                                onChange={(e) => setLocalSort(e.target.value as LocalSort)}
                                style={inputStyle}
                            >
                                <option value="token-asc">Token # ↑</option>
                                <option value="token-desc">Token # ↓</option>
                                <option value="price-asc">Price ↑</option>
                                <option value="price-desc">Price ↓</option>
                                <option value="cart-first">In cart first</option>
                                <option value="name-asc">Name A–Z</option>
                            </select>

                            <div style={{ display: "inline-flex", border: "1px solid var(--border-2)" }}>
                                <button
                                    type="button"
                                    className="batch-buy-control"
                                    onClick={() => setViewMode("grid")}
                                    aria-pressed={viewMode === "grid"}
                                    aria-label="Grid view"
                                    style={{
                                        ...ctrlBtn,
                                        border: "none",
                                        background: viewMode === "grid" ? "var(--bg)" : "var(--bg-2)",
                                        color: viewMode === "grid" ? "var(--accent)" : "var(--fg-muted)",
                                    }}
                                >
                                    <Grid3x3 size={14} aria-hidden="true" />
                                </button>
                                <button
                                    type="button"
                                    className="batch-buy-control"
                                    onClick={() => setViewMode("table")}
                                    aria-pressed={viewMode === "table"}
                                    aria-label="Table view"
                                    style={{
                                        ...ctrlBtn,
                                        border: "none",
                                        borderLeft: "1px solid var(--border-2)",
                                        background: viewMode === "table" ? "var(--bg)" : "var(--bg-2)",
                                        color: viewMode === "table" ? "var(--accent)" : "var(--fg-muted)",
                                    }}
                                >
                                    <List size={14} aria-hidden="true" />
                                </button>
                            </div>

                            <button
                                type="button"
                                className="batch-buy-control"
                                onClick={() => void refreshLoaded()}
                                disabled={refreshing}
                                style={{ ...ctrlBtn, cursor: refreshing ? "wait" : "pointer" }}
                            >
                                <RefreshCw size={13} aria-hidden="true" />
                                {refreshing ? "…" : "Refresh"}
                            </button>
                        </search>
                    )}

                    {/* Section E: Grid or Responsive Table */}
                    {tokens.length > 0 && visibleTokens.length === 0 && (
                        <p
                            style={{
                                fontFamily: "var(--font-mono)",
                                fontSize: "0.78rem",
                                color: "var(--fg-muted)",
                                marginTop: "1rem",
                            }}
                        >
                            // no loaded tokens match your filter.
                        </p>
                    )}

                    {visibleTokens.length > 0 && viewMode === "grid" && (
                        <ul
                            style={{
                                listStyle: "none",
                                padding: 0,
                                margin: "0.75rem 0 0 0",
                                display: "grid",
                                gridTemplateColumns: "repeat(auto-fill, minmax(185px, 1fr))",
                                gap: "0.7rem",
                            }}
                        >
                            {visibleTokens.map((t) => {
                                const k = tokenKey(t);
                                const isExcl = excluded.has(k);
                                const mv = marketViewMap.get(k);
                                const maxBuy = mv?.maxBuyable ?? 0;
                                const floor = mv?.floorMutez ?? null;
                                const floorIsPrimary = mv?.floorIsPrimary ?? null;
                                const qty = bag[k]?.qty ?? 0;
                                const alloc = allocationMap.get(k);
                                const status = tokenStatusLabel(t, maxBuy, marketScope);
                                const disabled = isExcl || maxBuy === 0;

                                return (
                                    <li
                                        key={k}
                                        style={{
                                            border: `1px solid ${qty > 0 && !isExcl ? "var(--ok)" : "var(--border)"}`,
                                            background: qty > 0 && !isExcl ? "var(--ok-bg)" : "var(--bg-2)",
                                            padding: "0.6rem",
                                            display: "flex",
                                            flexDirection: "column",
                                            gap: "0.45rem",
                                            opacity: isExcl ? 0.45 : 1,
                                        }}
                                    >
                                        <div
                                            style={{
                                                display: "flex",
                                                alignItems: "center",
                                                justifyContent: "space-between",
                                                gap: "0.35rem",
                                                fontFamily: "var(--font-mono)",
                                                fontSize: "0.66rem",
                                            }}
                                        >
                                            <span style={{ color: "var(--fg-muted)" }}>
                                                #{t.tokenId}
                                                {t.ownedQty > 0 && (
                                                    <span style={{ color: "var(--info)", marginLeft: "0.35rem" }}>
                                                        own:{t.ownedQty}
                                                    </span>
                                                )}
                                            </span>
                                            <button
                                                type="button"
                                                className="batch-buy-control"
                                                aria-pressed={isExcl}
                                                onClick={() => toggleExclude(t)}
                                                style={{
                                                    fontFamily: "var(--font-mono)",
                                                    fontSize: "0.62rem",
                                                    textTransform: "uppercase",
                                                    letterSpacing: "0.05em",
                                                    padding: "0.15rem 0.4rem",
                                                    border: `1px solid ${isExcl ? "var(--warn)" : "var(--border-2)"}`,
                                                    color: isExcl ? "var(--warn)" : "var(--fg-muted)",
                                                    background: "var(--bg)",
                                                    cursor: "pointer",
                                                }}
                                            >
                                                {isExcl ? "excl" : "incl"}
                                            </button>
                                        </div>

                                        <a
                                            href={`https://objkt.com/tokens/${t.fa2}/${t.tokenId}`}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            style={{ display: "flex", justifyContent: "center" }}
                                        >
                                            <TokenThumb
                                                displayUri={t.displayUri}
                                                thumbnailUri={t.thumbnailUri}
                                                alt={t.name}
                                                size={160}
                                            />
                                        </a>

                                        <span
                                            title={t.name}
                                            style={{
                                                fontFamily: "var(--font-mono)",
                                                fontSize: "0.75rem",
                                                color: "var(--fg)",
                                                overflow: "hidden",
                                                textOverflow: "ellipsis",
                                                whiteSpace: "nowrap",
                                            }}
                                        >
                                            {t.name}
                                        </span>

                                        <div
                                            style={{
                                                display: "flex",
                                                justifyContent: "space-between",
                                                alignItems: "center",
                                                fontFamily: "var(--font-mono)",
                                                fontSize: "0.72rem",
                                            }}
                                        >
                                            {floor ? (
                                                <span style={{ display: "inline-flex", alignItems: "center", gap: "0.3rem", color: "var(--ok)" }}>
                                                    {mutezToTez(floor)} ꜩ
                                                    {floorIsPrimary !== null && (
                                                        <span
                                                            title={floorIsPrimary ? "Primary (sold by artist)" : "Secondary (resale)"}
                                                            style={{
                                                                fontSize: "0.56rem",
                                                                padding: "0.05rem 0.3rem",
                                                                border: `1px solid ${floorIsPrimary ? "var(--ok)" : "var(--border-2)"}`,
                                                                color: floorIsPrimary ? "var(--ok)" : "var(--fg-muted)",
                                                            }}
                                                        >
                                                            {floorIsPrimary ? "1st" : "2nd"}
                                                        </span>
                                                    )}
                                                </span>
                                            ) : (
                                                <span style={{ color: "var(--fg-muted)", fontSize: "0.66rem" }}>
                                                    {status}
                                                </span>
                                            )}
                                            {maxBuy > 0 && (
                                                <span style={{ color: "var(--fg-muted)", fontSize: "0.66rem" }}>
                                                    avail:{maxBuy}
                                                </span>
                                            )}
                                        </div>

                                        <div
                                            style={{
                                                display: "flex",
                                                alignItems: "center",
                                                justifyContent: "space-between",
                                                gap: "0.35rem",
                                                marginTop: "auto",
                                            }}
                                        >
                                            <QtyStepper
                                                token={t}
                                                max={maxBuy}
                                                value={qty}
                                                disabled={disabled}
                                                onChange={(next) => setBagQty(t, next, marketScope)}
                                            />
                                            {alloc && alloc.filledQty > 0 && (
                                                <span
                                                    style={{
                                                        fontFamily: "var(--font-mono)",
                                                        fontSize: "0.7rem",
                                                        color: "var(--ok)",
                                                        textAlign: "right",
                                                    }}
                                                >
                                                    {mutezToTez(alloc.totalMutez.toString())} ꜩ
                                                    {alloc.legs.length > 1 && (
                                                        <span style={{ display: "block", fontSize: "0.6rem", color: "var(--fg-muted)" }}>
                                                            {alloc.legs.length} asks
                                                        </span>
                                                    )}
                                                </span>
                                            )}
                                        </div>
                                    </li>
                                );
                            })}
                        </ul>
                    )}

                    {visibleTokens.length > 0 && viewMode === "table" && (
                        <section
                            // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable table region needs keyboard focus so users can scroll overflow
                            tabIndex={0}
                            aria-label="Collection tokens"
                            className="batch-buy-table-wrap"
                        >
                            <table className="batch-buy-table">
                                <thead>
                                    <tr>
                                        <th>Token</th>
                                        <th>Floor</th>
                                        <th>Avail</th>
                                        <th>Owned</th>
                                        <th>Qty</th>
                                        <th>Subtotal</th>
                                        <th>Include</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {visibleTokens.map((t) => {
                                        const k = tokenKey(t);
                                        const isExcl = excluded.has(k);
                                        const mv = marketViewMap.get(k);
                                        const maxBuy = mv?.maxBuyable ?? 0;
                                        const floor = mv?.floorMutez ?? null;
                                        const floorIsPrimary = mv?.floorIsPrimary ?? null;
                                        const qty = bag[k]?.qty ?? 0;
                                        const alloc = allocationMap.get(k);
                                        const status = tokenStatusLabel(t, maxBuy, marketScope);
                                        const disabled = isExcl || maxBuy === 0;

                                        return (
                                            <tr
                                                key={k}
                                                className={
                                                    isExcl
                                                        ? "is-excluded"
                                                        : qty > 0
                                                          ? "is-selected"
                                                          : undefined
                                                }
                                            >
                                                <th scope="row">
                                                    <div style={{ display: "flex", alignItems: "center", gap: "0.6rem" }}>
                                                        <TokenThumb
                                                            displayUri={t.displayUri}
                                                            thumbnailUri={t.thumbnailUri}
                                                            alt={t.name}
                                                            size={36}
                                                        />
                                                        <div style={{ minWidth: 0 }}>
                                                            <a
                                                                href={`https://objkt.com/tokens/${t.fa2}/${t.tokenId}`}
                                                                target="_blank"
                                                                rel="noopener noreferrer"
                                                                style={{
                                                                    color: "var(--fg)",
                                                                    textDecoration: "none",
                                                                    display: "block",
                                                                    maxWidth: "240px",
                                                                    overflow: "hidden",
                                                                    textOverflow: "ellipsis",
                                                                    whiteSpace: "nowrap",
                                                                }}
                                                                title={t.name}
                                                            >
                                                                {t.name}
                                                            </a>
                                                            <span style={{ color: "var(--fg-muted)", fontSize: "0.64rem" }}>
                                                                #{t.tokenId}
                                                            </span>
                                                        </div>
                                                    </div>
                                                </th>
                                                <td data-label="Floor">
                                                    {floor ? (
                                                        <span style={{ display: "inline-flex", alignItems: "center", gap: "0.3rem", color: "var(--ok)" }}>
                                                            {mutezToTez(floor)} ꜩ
                                                            {floorIsPrimary !== null && (
                                                                <span
                                                                    title={floorIsPrimary ? "Primary (sold by artist)" : "Secondary (resale)"}
                                                                    style={{
                                                                        fontSize: "0.58rem",
                                                                        padding: "0.05rem 0.3rem",
                                                                        border: `1px solid ${floorIsPrimary ? "var(--ok)" : "var(--border-2)"}`,
                                                                        color: floorIsPrimary ? "var(--ok)" : "var(--fg-muted)",
                                                                    }}
                                                                >
                                                                    {floorIsPrimary ? "1st" : "2nd"}
                                                                </span>
                                                            )}
                                                        </span>
                                                    ) : (
                                                        <span style={{ color: "var(--fg-muted)" }}>{status}</span>
                                                    )}
                                                </td>
                                                <td data-label="Avail">{maxBuy}</td>
                                                <td data-label="Owned" style={{ color: t.ownedQty > 0 ? "var(--info)" : "var(--fg-muted)" }}>
                                                    {t.ownedQty}
                                                </td>
                                                <td data-label="Qty">
                                                    <QtyStepper
                                                        token={t}
                                                        max={maxBuy}
                                                        value={qty}
                                                        disabled={disabled}
                                                        onChange={(next) => setBagQty(t, next, marketScope)}
                                                    />
                                                </td>
                                                <td data-label="Subtotal">
                                                    {alloc && alloc.filledQty > 0 ? (
                                                        <span style={{ color: "var(--ok)" }}>
                                                            {mutezToTez(alloc.totalMutez.toString())} ꜩ
                                                            {alloc.legs.length > 1 && (
                                                                <span style={{ color: "var(--fg-muted)", marginLeft: "0.3rem", fontSize: "0.65rem" }}>
                                                                    ({alloc.legs.length} asks)
                                                                </span>
                                                            )}
                                                        </span>
                                                    ) : (
                                                        <span style={{ color: "var(--fg-muted)" }}>—</span>
                                                    )}
                                                </td>
                                                <td data-label="Include">
                                                    <button
                                                        type="button"
                                                        className="batch-buy-control"
                                                        aria-pressed={isExcl}
                                                        onClick={() => toggleExclude(t)}
                                                        style={{
                                                            ...ctrlBtn,
                                                            minHeight: "30px",
                                                            borderColor: isExcl ? "var(--warn)" : "var(--border-2)",
                                                            color: isExcl ? "var(--warn)" : "var(--fg-muted)",
                                                        }}
                                                    >
                                                        {isExcl ? "excl" : "incl"}
                                                    </button>
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </section>
                    )}

                    {/* Pagination bar */}
                    {tokens.length > 0 && hasMore && (
                        <div
                            style={{
                                marginTop: "1rem",
                                padding: "0.75rem 1rem",
                                border: "1px solid var(--border)",
                                background: "var(--bg-2)",
                                display: "flex",
                                flexWrap: "wrap",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: "0.6rem",
                                fontFamily: "var(--font-mono)",
                                fontSize: "0.74rem",
                                color: "var(--fg-muted)",
                            }}
                        >
                            <span>
                                Loaded <strong style={{ color: "var(--fg)" }}>{tokens.length}</strong>
                                {workspaceMode === "collection" && preflight
                                    ? ` of ${preflight.items.toLocaleString()} total tokens`
                                    : " works"}
                            </span>
                            <div style={{ display: "flex", flexWrap: "wrap", gap: "0.45rem" }}>
                                <button
                                    type="button"
                                    className="batch-buy-control"
                                    onClick={() => void loadNextPage()}
                                    disabled={loadingMore}
                                    style={ctrlBtn}
                                >
                                    {loadingMore ? "Loading…" : `Load next ${pageSize}`}
                                </button>
                                {workspaceMode === "collection" && preflight && preflight.items <= MAX_LOAD_ALL_LIMIT && (
                                    <button
                                        type="button"
                                        className="batch-buy-control"
                                        onClick={() => void loadAllRemaining()}
                                        disabled={loadingMore}
                                        style={ctrlBtn}
                                    >
                                        Load all remaining
                                    </button>
                                )}
                            </div>
                        </div>
                    )}

                    </div>{/* end .batch-buy-main */}

                    {/* Persistent Desktop Bulk Tx Bag Sidebar (>= 980px) */}
                    <aside className="batch-buy-sidebar" aria-label="Bulk transaction bag">
                        <BulkTxPanel
                            bagGroups={bagGroups}
                            allocationMap={allocationMap}
                            cartSummary={cartSummary}
                            balanceMutez={balanceMutez}
                            insufficientBalance={insufficientBalance}
                            activeReferrer={activeReferrer}
                            activeContract={preflight?.contract ?? null}
                            onJumpCollection={(contract) => void runPreflight(contract, { syncUrl: true })}
                            onRemoveCollection={removeCollectionFromBag}
                            onSetQty={(tok, next, scope) => setBagQty(tok, next, scope)}
                            onClearBag={clearBag}
                            onAddMore={focusOmniSearch}
                            onReview={() => void openReview()}
                        />
                    </aside>
                    </div>{/* end .batch-buy-workspace */}

                    {/* Section F: Mobile expandable multi-collection bag + sticky checkout summary bar (< 980px) */}
                    {(tokens.length > 0 || cartAllocations.length > 0) && (
                        <div className="batch-buy-mobile-dock">
                            {bagOpen && (
                                <section
                                    aria-label="Multi-collection bag"
                                    style={{
                                        border: "1px solid var(--border-2)",
                                        borderBottom: "none",
                                        background: "var(--bg)",
                                        maxHeight: "48dvh",
                                        overflowY: "auto",
                                        padding: "0.85rem 1rem",
                                        fontFamily: "var(--font-mono)",
                                        boxShadow: "0 -6px 24px rgba(0, 0, 0, 0.25)",
                                    }}
                                >
                                    <div
                                        style={{
                                            display: "flex",
                                            alignItems: "center",
                                            justifyContent: "space-between",
                                            gap: "0.5rem",
                                            marginBottom: "0.65rem",
                                        }}
                                    >
                                        <span style={{ fontSize: "0.74rem", fontWeight: 700, color: "var(--fg)" }}>
                                            // BULK TX BAG · {cartSummary.tokenCount} item{cartSummary.tokenCount === 1 ? "" : "s"}
                                            {bagGroups.length > 0
                                                ? ` across ${bagGroups.length} collection${bagGroups.length === 1 ? "" : "s"}`
                                                : ""}
                                        </span>
                                        {bagGroups.length > 0 && (
                                            <button
                                                type="button"
                                                className="batch-buy-control"
                                                onClick={clearBag}
                                                style={{ ...ctrlBtn, minHeight: "28px", fontSize: "0.68rem", color: "var(--err)", borderColor: "var(--err)" }}
                                            >
                                                <Trash2 size={11} aria-hidden="true" />
                                                Clear all
                                            </button>
                                        )}
                                    </div>
                                    <BagGroupsList
                                        bagGroups={bagGroups}
                                        allocationMap={allocationMap}
                                        activeContract={preflight?.contract ?? null}
                                        onJumpCollection={(contract) => {
                                            setBagOpen(false);
                                            void runPreflight(contract, { syncUrl: true });
                                        }}
                                        onRemoveCollection={removeCollectionFromBag}
                                        onSetQty={(tok, next, scope) => setBagQty(tok, next, scope)}
                                    />
                                    <button
                                        type="button"
                                        className="batch-buy-control"
                                        onClick={() => {
                                            setBagOpen(false);
                                            focusOmniSearch();
                                        }}
                                        style={{
                                            ...ctrlBtn,
                                            width: "100%",
                                            justifyContent: "center",
                                            marginTop: "0.75rem",
                                            borderStyle: "dashed",
                                            borderColor: "var(--accent)",
                                            color: "var(--accent)",
                                            background: "transparent",
                                        }}
                                    >
                                        <Plus size={13} aria-hidden="true" />
                                        Add another collection or piece
                                    </button>
                                </section>
                            )}

                            <div
                                style={{
                                    border: `1px solid ${insufficientBalance ? "var(--err)" : cartSummary.totalEditions > 0 ? "var(--ok)" : "var(--border-2)"}`,
                                    background: "var(--bg)",
                                    boxShadow: "0 6px 24px rgba(0, 0, 0, 0.35)",
                                    padding: "0.85rem 1rem",
                                    display: "flex",
                                    flexWrap: "wrap",
                                    alignItems: "center",
                                    justifyContent: "space-between",
                                    gap: "0.75rem",
                                    fontFamily: "var(--font-mono)",
                                }}
                            >
                                <div
                                    style={{
                                        display: "flex",
                                        flexWrap: "wrap",
                                        alignItems: "center",
                                        gap: "0.45rem 1rem",
                                        fontSize: "0.78rem",
                                    }}
                                >
                                    <span>
                                        <strong>{cartSummary.tokenCount}</strong> token{cartSummary.tokenCount === 1 ? "" : "s"} ·{" "}
                                        <strong>{cartSummary.totalEditions}</strong> ed ·{" "}
                                        <strong style={{ color: "var(--ok)" }}>
                                            {mutezToTez(cartSummary.totalMutez.toString())} ꜩ
                                        </strong>
                                    </span>
                                    {cartSummary.collectionCount > 1 && (
                                        <span style={{ color: "var(--accent)", fontSize: "0.7rem" }}>
                                            {cartSummary.collectionCount} collections
                                        </span>
                                    )}
                                    {cartSummary.estOps > 0 && (
                                        <span style={{ color: "var(--fg-muted)", fontSize: "0.7rem" }}>
                                            est. {cartSummary.estSigs} sig{cartSummary.estSigs === 1 ? "" : "s"}
                                        </span>
                                    )}
                                </div>

                                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "0.5rem" }}>
                                    <button
                                        type="button"
                                        className="batch-buy-control"
                                        aria-expanded={bagOpen}
                                        onClick={() => setBagOpen((v) => !v)}
                                        style={{
                                            ...ctrlBtn,
                                            borderColor: bagOpen ? "var(--accent)" : "var(--border-2)",
                                            color: bagOpen ? "var(--accent)" : "var(--fg)",
                                        }}
                                    >
                                        <ShoppingBag size={13} aria-hidden="true" />
                                        Bag ({cartSummary.tokenCount})
                                        <ChevronDown
                                            size={13}
                                            aria-hidden="true"
                                            style={{
                                                transform: bagOpen ? "rotate(180deg)" : "rotate(0deg)",
                                                transition: "transform 160ms ease",
                                            }}
                                        />
                                    </button>
                                    <button
                                        type="button"
                                        className="batch-buy-control"
                                        disabled={cartSummary.totalEditions === 0}
                                        onClick={() => void openReview()}
                                        style={{
                                            ...ctrlBtn,
                                            borderColor: cartSummary.totalEditions > 0 ? "var(--ok)" : "var(--border)",
                                            color: cartSummary.totalEditions > 0 ? "var(--ok)" : "var(--fg-muted)",
                                            fontWeight: 700,
                                            padding: "0.5rem 1rem",
                                            fontSize: "0.78rem",
                                            cursor: cartSummary.totalEditions > 0 ? "pointer" : "not-allowed",
                                        }}
                                    >
                                        {cartSummary.totalEditions > 0
                                            ? `Review · ${mutezToTez(cartSummary.totalMutez.toString())} ꜩ →`
                                            : "Add works"}
                                    </button>
                                </div>
                            </div>
                        </div>
                    )}

                    {/* Section G: Native <dialog> review & sign modal */}
                    <dialog
                        ref={dialogRef}
                        className="batch-buy-dialog"
                        aria-labelledby={dialogTitleId}
                        onClose={handleDialogClose}
                        onCancel={(e) => {
                            if (submit.status === "signing") {
                                e.preventDefault();
                            }
                        }}
                        {...({ closedby: submit.status === "signing" ? "none" : "any" } as Record<string, string>)}
                    >
                        <div className="batch-buy-dialog-inner">
                            <ReviewModalBody
                                titleId={dialogTitleId}
                                state={submit}
                                balanceMutez={balanceMutez}
                                onClose={closeModal}
                                onSign={(plan, idx, hashes) => void signBatch(plan, idx, hashes)}
                                onRechunk={handleRechunk}
                            />
                        </div>
                    </dialog>
                </>
            )}
        </div>
    );
}

// ---------------------------------------------------------------------------
// Persistent Bulk Tx Bag Panel (Desktop sidebar + shared groups list)
// ---------------------------------------------------------------------------

function BagGroupsList({
    bagGroups,
    allocationMap,
    activeContract,
    onJumpCollection,
    onRemoveCollection,
    onSetQty,
}: {
    bagGroups: BagGroup[];
    allocationMap: Map<string, TokenAllocation>;
    activeContract: string | null;
    onJumpCollection: (contract: string) => void;
    onRemoveCollection: (contract: string) => void;
    onSetQty: (token: CollectionToken, next: number, scope: MarketScope) => void;
}) {
    if (bagGroups.length === 0) {
        return (
            <div style={{ padding: "0.75rem 0", fontSize: "0.72rem", color: "var(--fg-muted)", lineHeight: 1.55 }}>
                <p style={{ margin: "0 0 0.5rem 0", color: "var(--fg)" }}>
                    Your bulk tx is empty.
                </p>
                <p style={{ margin: 0 }}>
                    Pick items from one collection, then search or paste another collection, artist, or piece — everything stays here and signs together in 1 transaction.
                </p>
            </div>
        );
    }

    return (
        <div style={{ display: "flex", flexDirection: "column", gap: "0.65rem" }}>
            {bagGroups.map((g) => {
                const isViewing = activeContract === g.contract;
                return (
                    <div
                        key={g.contract}
                        style={{
                            border: `1px solid ${isViewing ? "var(--accent)" : "var(--border)"}`,
                            background: "var(--bg-2)",
                            padding: "0.55rem 0.65rem",
                        }}
                    >
                        <div
                            style={{
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: "0.35rem",
                                paddingBottom: "0.35rem",
                                marginBottom: "0.4rem",
                                borderBottom: "1px solid var(--border)",
                            }}
                        >
                            <button
                                type="button"
                                className="batch-buy-control"
                                onClick={() => onJumpCollection(g.contract)}
                                title={`Browse ${g.name}`}
                                style={{
                                    background: "transparent",
                                    border: "none",
                                    padding: 0,
                                    cursor: "pointer",
                                    fontFamily: "var(--font-mono)",
                                    fontSize: "0.72rem",
                                    fontWeight: 700,
                                    color: "var(--accent)",
                                    textAlign: "left",
                                    overflow: "hidden",
                                    textOverflow: "ellipsis",
                                    whiteSpace: "nowrap",
                                    minWidth: 0,
                                    flex: 1,
                                }}
                            >
                                {g.name}
                            </button>
                            <span style={{ fontSize: "0.64rem", color: "var(--ok)", whiteSpace: "nowrap" }}>
                                {mutezToTez(g.totalMutez.toString())} ꜩ
                            </span>
                            <button
                                type="button"
                                className="batch-buy-control"
                                aria-label={`Remove ${g.name} from bag`}
                                onClick={() => onRemoveCollection(g.contract)}
                                style={{
                                    background: "transparent",
                                    border: "1px solid var(--border-2)",
                                    color: "var(--fg-muted)",
                                    fontSize: "0.58rem",
                                    padding: "0.08rem 0.3rem",
                                    cursor: "pointer",
                                    fontFamily: "var(--font-mono)",
                                }}
                            >
                                ×
                            </button>
                        </div>

                        <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: "0.4rem" }}>
                            {g.entries.map((entry) => {
                                const k = tokenKey(entry.token);
                                const alloc = allocationMap.get(k);
                                const { maxBuyable } = filterTokenListingsByMarket(entry.token, entry.marketScope);
                                return (
                                    <li
                                        key={k}
                                        style={{
                                            display: "flex",
                                            flexDirection: "column",
                                            gap: "0.28rem",
                                            fontSize: "0.7rem",
                                        }}
                                    >
                                        <div style={{ display: "flex", alignItems: "center", gap: "0.45rem", minWidth: 0 }}>
                                            <TokenThumb
                                                displayUri={entry.token.displayUri}
                                                thumbnailUri={entry.token.thumbnailUri}
                                                alt={entry.token.name}
                                                size={28}
                                            />
                                            <div style={{ minWidth: 0, flex: 1 }}>
                                                <div
                                                    title={entry.token.name}
                                                    style={{
                                                        overflow: "hidden",
                                                        textOverflow: "ellipsis",
                                                        whiteSpace: "nowrap",
                                                        color: "var(--fg)",
                                                    }}
                                                >
                                                    {entry.token.name}
                                                </div>
                                                <div style={{ fontSize: "0.6rem", color: "var(--fg-muted)" }}>
                                                    #{entry.token.tokenId}
                                                    {entry.marketScope !== "all" ? ` · ${entry.marketScope}` : ""}
                                                </div>
                                            </div>
                                            <button
                                                type="button"
                                                className="batch-buy-control"
                                                aria-label={`Remove ${entry.token.name} from bag`}
                                                onClick={() => onSetQty(entry.token, 0, entry.marketScope)}
                                                style={{
                                                    background: "transparent",
                                                    border: "none",
                                                    color: "var(--fg-muted)",
                                                    cursor: "pointer",
                                                    padding: "0.15rem",
                                                    display: "inline-flex",
                                                }}
                                            >
                                                <Trash2 size={12} aria-hidden="true" />
                                            </button>
                                        </div>
                                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "0.4rem" }}>
                                            <QtyStepper
                                                token={entry.token}
                                                max={maxBuyable}
                                                value={entry.qty}
                                                disabled={maxBuyable <= 0}
                                                onChange={(next) => onSetQty(entry.token, next, entry.marketScope)}
                                            />
                                            <span style={{ color: "var(--ok)", fontSize: "0.68rem", whiteSpace: "nowrap" }}>
                                                {alloc ? `${mutezToTez(alloc.totalMutez.toString())} ꜩ` : "—"}
                                            </span>
                                        </div>
                                    </li>
                                );
                            })}
                        </ul>
                    </div>
                );
            })}
        </div>
    );
}

function BulkTxPanel({
    bagGroups,
    allocationMap,
    cartSummary,
    balanceMutez,
    insufficientBalance,
    activeReferrer,
    activeContract,
    onJumpCollection,
    onRemoveCollection,
    onSetQty,
    onClearBag,
    onAddMore,
    onReview,
}: {
    bagGroups: BagGroup[];
    allocationMap: Map<string, TokenAllocation>;
    cartSummary: {
        tokenCount: number;
        collectionCount: number;
        totalEditions: number;
        totalMutez: bigint;
        estOps: number;
        estSigs: number;
    };
    balanceMutez: string | null;
    insufficientBalance: boolean;
    activeReferrer: string | null;
    activeContract: string | null;
    onJumpCollection: (contract: string) => void;
    onRemoveCollection: (contract: string) => void;
    onSetQty: (token: CollectionToken, next: number, scope: MarketScope) => void;
    onClearBag: () => void;
    onAddMore: () => void;
    onReview: () => void;
}) {
    return (
        <>
            <div
                style={{
                    padding: "0.75rem 0.9rem",
                    borderBottom: "1px solid var(--border)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "0.5rem",
                    background: "var(--bg-2)",
                }}
            >
                <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: "0.74rem", fontWeight: 700, color: "var(--fg)", display: "flex", alignItems: "center", gap: "0.4rem" }}>
                        <ShoppingBag size={13} aria-hidden="true" style={{ color: "var(--accent)" }} />
                        // BULK TX BAG
                    </div>
                    <div style={{ fontSize: "0.64rem", color: "var(--fg-muted)", marginTop: "0.15rem" }}>
                        {cartSummary.tokenCount === 0
                            ? "0 items queued"
                            : `${cartSummary.tokenCount} item${cartSummary.tokenCount === 1 ? "" : "s"} · ${cartSummary.collectionCount} collection${cartSummary.collectionCount === 1 ? "" : "s"}`}
                    </div>
                </div>
                {cartSummary.tokenCount > 0 && (
                    <button
                        type="button"
                        className="batch-buy-control"
                        onClick={onClearBag}
                        style={{
                            ...ctrlBtn,
                            minHeight: "26px",
                            fontSize: "0.64rem",
                            padding: "0.15rem 0.45rem",
                            color: "var(--err)",
                            borderColor: "var(--err)",
                        }}
                    >
                        Clear all
                    </button>
                )}
            </div>

            <div style={{ padding: "0.75rem 0.9rem", overflowY: "auto", flex: "1 1 auto", minHeight: 0 }}>
                <BagGroupsList
                    bagGroups={bagGroups}
                    allocationMap={allocationMap}
                    activeContract={activeContract}
                    onJumpCollection={onJumpCollection}
                    onRemoveCollection={onRemoveCollection}
                    onSetQty={onSetQty}
                />
                <button
                    type="button"
                    className="batch-buy-control"
                    onClick={onAddMore}
                    style={{
                        ...ctrlBtn,
                        width: "100%",
                        justifyContent: "center",
                        marginTop: "0.75rem",
                        borderStyle: "dashed",
                        borderColor: "var(--accent)",
                        color: "var(--accent)",
                        background: "transparent",
                        fontSize: "0.7rem",
                    }}
                >
                    <Plus size={13} aria-hidden="true" />
                    Add another collection or piece
                </button>
            </div>

            <div
                style={{
                    padding: "0.85rem 0.9rem",
                    borderTop: "1px solid var(--border-2)",
                    background: "var(--bg-2)",
                    display: "flex",
                    flexDirection: "column",
                    gap: "0.5rem",
                }}
            >
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.76rem" }}>
                    <span style={{ color: "var(--fg-muted)" }}>
                        {cartSummary.totalEditions} edition{cartSummary.totalEditions === 1 ? "" : "s"}
                        {cartSummary.estOps > 0 ? ` · est. ${cartSummary.estSigs} sig${cartSummary.estSigs === 1 ? "" : "s"}` : ""}
                    </span>
                    <strong style={{ color: "var(--ok)" }}>
                        {mutezToTez(cartSummary.totalMutez.toString())} ꜩ
                    </strong>
                </div>
                {(balanceMutez !== null || activeReferrer) && (
                    <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: "0.25rem", fontSize: "0.66rem" }}>
                        {balanceMutez !== null && (
                            <span style={{ color: insufficientBalance ? "var(--err)" : "var(--fg-muted)" }}>
                                bal: {mutezToTez(balanceMutez)} ꜩ
                                {insufficientBalance ? " (insufficient)" : ""}
                            </span>
                        )}
                        {activeReferrer && (
                            <span style={{ color: "var(--info)" }}>ref: {shortAddr(activeReferrer)}</span>
                        )}
                    </div>
                )}
                <button
                    type="button"
                    className="batch-buy-control"
                    disabled={cartSummary.totalEditions === 0}
                    onClick={onReview}
                    style={{
                        ...ctrlBtn,
                        width: "100%",
                        justifyContent: "center",
                        borderColor: cartSummary.totalEditions > 0 ? "var(--ok)" : "var(--border)",
                        color: cartSummary.totalEditions > 0 ? "var(--ok)" : "var(--fg-muted)",
                        fontWeight: 700,
                        padding: "0.55rem 1rem",
                        fontSize: "0.78rem",
                        cursor: cartSummary.totalEditions > 0 ? "pointer" : "not-allowed",
                    }}
                >
                    {cartSummary.totalEditions > 0
                        ? `Review & Buy · ${mutezToTez(cartSummary.totalMutez.toString())} ꜩ →`
                        : "Add works to build tx"}
                </button>
            </div>
        </>
    );
}

// ---------------------------------------------------------------------------
// Native dialog body
// ---------------------------------------------------------------------------

function ReviewModalBody({
    titleId,
    state,
    balanceMutez,
    onClose,
    onSign,
    onRechunk,
}: {
    titleId: string;
    state: SubmitState;
    balanceMutez: string | null;
    onClose: () => void;
    onSign: (plan: BatchBuyPlan, batchIdx: number, hashes: string[]) => void;
    onRechunk: (newMaxOps: number) => void;
}) {
    if (state.status === "idle") return null;

    if (state.status === "planning") {
        return (
            <div>
                <h1 id={titleId} style={{ fontSize: "0.95rem", margin: "0 0 0.5rem 0" }}>
                    // verifying asks on chain…
                </h1>
                <p style={{ fontSize: "0.76rem", color: "var(--fg-muted)", margin: 0 }}>
                    Checking live prices, remaining editions, and expiry against TzKT bigmaps.
                </p>
            </div>
        );
    }

    if (state.status === "error" && !state.plan) {
        return (
            <div>
                <h1 id={titleId} style={{ fontSize: "0.95rem", margin: "0 0 0.5rem 0", color: "var(--err)" }}>
                    // verification failed
                </h1>
                <p style={{ fontSize: "0.78rem", color: "var(--fg)", margin: "0 0 1rem 0" }}>
                    {state.message}
                </p>
                <button type="button" className="batch-buy-control" onClick={onClose} style={ctrlBtn}>
                    Close
                </button>
            </div>
        );
    }

    const plan = state.plan;
    if (!plan) return null;

    const hashes = "hashes" in state && state.hashes ? state.hashes : [];
    const currentIdx =
        state.status === "signing" || state.status === "ready"
            ? state.batchIdx
            : state.status === "error"
              ? (state.batchIdx ?? hashes.length)
              : hashes.length;
    const done = state.status === "done";
    const signing = state.status === "signing";
    const errored = state.status === "error";
    const currentBatch = plan.batches[currentIdx];
    const insufficient =
        balanceMutez !== null && BigInt(plan.totalMutez) > BigInt(balanceMutez);
    const smallerTarget = currentBatch && currentBatch.ops.length > 25 ? 25 : 15;
    const collectionCount = new Set(plan.allItems.map((it) => it.token.fa2)).size;
    const isMultiCollection = collectionCount > 1;

    return (
        <div>
            <div
                style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "0.5rem",
                    marginBottom: "0.8rem",
                }}
            >
                <h1 id={titleId} style={{ fontSize: "0.95rem", margin: 0 }}>
                    {done
                        ? "// purchase complete"
                        : errored
                          ? "// signing failed"
                          : `// review buy · batch ${currentIdx + 1} of ${plan.batches.length}`}
                </h1>
                <button
                    type="button"
                    className="batch-buy-control"
                    onClick={onClose}
                    disabled={signing}
                    style={{ ...ctrlBtn, cursor: signing ? "not-allowed" : "pointer" }}
                >
                    Close
                </button>
            </div>

            {plan.notes.length > 0 && (
                <ul
                    style={{
                        listStyle: "none",
                        padding: "0.55rem 0.7rem",
                        margin: "0 0 0.85rem 0",
                        border: "1px solid var(--border)",
                        background: "var(--bg-2)",
                        fontSize: "0.7rem",
                        color: "var(--fg-muted)",
                        display: "flex",
                        flexDirection: "column",
                        gap: "0.2rem",
                    }}
                >
                    {plan.notes.map((n) => (
                        <li key={n}>// {n}</li>
                    ))}
                </ul>
            )}

            {insufficient && !done && (
                <p
                    style={{
                        fontSize: "0.74rem",
                        color: "var(--err)",
                        background: "var(--err-bg)",
                        border: "1px solid var(--err)",
                        padding: "0.5rem 0.7rem",
                        margin: "0 0 0.85rem 0",
                    }}
                >
                    // wallet balance ({mutezToTez(balanceMutez ?? "0")} ꜩ) is below total (
                    {mutezToTez(plan.totalMutez)} ꜩ) before gas.
                </p>
            )}

            <div
                style={{
                    fontSize: "0.75rem",
                    color: "var(--fg-muted)",
                    marginBottom: "0.75rem",
                    display: "flex",
                    flexWrap: "wrap",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "0.5rem",
                }}
            >
                <span>
                    {plan.totalOps} op{plan.totalOps === 1 ? "" : "s"} · {plan.totalEditions} edition
                    {plan.totalEditions === 1 ? "" : "s"} ·{" "}
                    <strong style={{ color: "var(--ok)" }}>{mutezToTez(plan.totalMutez)} ꜩ</strong> ·{" "}
                    {plan.batches.length} sig{plan.batches.length === 1 ? "" : "s"}
                </span>

                {hashes.length === 0 && !done && !signing && (
                    <label style={{ display: "inline-flex", alignItems: "center", gap: "0.35rem", fontSize: "0.7rem" }}>
                        <span>Batch size:</span>
                        <select
                            className="batch-buy-control"
                            value={plan.maxOpsPerBatch}
                            onChange={(e) => onRechunk(Number(e.target.value))}
                            style={{ ...inputStyle, minHeight: "30px", fontSize: "0.7rem", padding: "0.2rem 0.4rem" }}
                        >
                            {BATCH_SIZE_OPTIONS.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                    {opt.label}
                                </option>
                            ))}
                        </select>
                    </label>
                )}
            </div>

            <ol
                style={{
                    listStyle: "none",
                    padding: 0,
                    margin: "0 0 1rem 0",
                    display: "flex",
                    flexDirection: "column",
                    gap: "0.55rem",
                }}
            >
                {plan.batches.map((b, i) => {
                    const isDone = i < hashes.length;
                    const isCurrent = i === currentIdx && !done;
                    const hash = hashes[i];
                    return (
                        <li
                            // biome-ignore lint/suspicious/noArrayIndexKey: batch index corresponds directly to hashes[]
                            key={i}
                            style={{
                                border: `1px solid ${isDone ? "var(--ok)" : isCurrent ? "var(--accent)" : "var(--border)"}`,
                                background: "var(--bg-2)",
                                padding: "0.6rem 0.75rem",
                            }}
                        >
                            <div
                                style={{
                                    display: "flex",
                                    alignItems: "center",
                                    justifyContent: "space-between",
                                    gap: "0.5rem",
                                    fontSize: "0.76rem",
                                }}
                            >
                                <span>
                                    <span style={{ color: "var(--fg-muted)" }}>#{i + 1}</span>{" "}
                                    {b.label} ·{" "}
                                    <strong style={{ color: "var(--ok)" }}>{mutezToTez(b.totalMutez)} ꜩ</strong>
                                </span>
                                <span
                                    style={{
                                        fontSize: "0.66rem",
                                        color: isDone ? "var(--ok)" : isCurrent ? "var(--warn)" : "var(--fg-muted)",
                                    }}
                                >
                                    {isDone ? "signed" : isCurrent ? (signing ? "signing…" : "ready") : "queued"}
                                </span>
                            </div>

                            <ul
                                style={{
                                    listStyle: "none",
                                    padding: "0.4rem 0 0 0",
                                    margin: 0,
                                    display: "flex",
                                    flexDirection: "column",
                                    gap: "0.18rem",
                                    fontSize: "0.68rem",
                                    color: "var(--fg-muted)",
                                    maxHeight: "140px",
                                    overflowY: "auto",
                                }}
                            >
                                {b.items.map((it, j) => (
                                    <li
                                        // biome-ignore lint/suspicious/noArrayIndexKey: itemized snapshot inside batch
                                        key={`${it.listing.id}-${j}`}
                                        style={{ display: "flex", justifyContent: "space-between", gap: "0.5rem" }}
                                    >
                                        <span
                                            style={{
                                                overflow: "hidden",
                                                textOverflow: "ellipsis",
                                                whiteSpace: "nowrap",
                                                flex: 1,
                                            }}
                                            title={it.token.name}
                                        >
                                            {it.editions}× {it.token.name} (#{it.token.tokenId})
                                            {isMultiCollection && (
                                                <span style={{ color: "var(--accent)", marginLeft: "0.35rem" }}>
                                                    [{it.token.collectionName ?? shortAddr(it.token.fa2)}]
                                                </span>
                                            )}
                                        </span>
                                        <span style={{ whiteSpace: "nowrap" }}>
                                            {mutezToTez(it.totalMutez)} ꜩ
                                        </span>
                                    </li>
                                ))}
                            </ul>

                            {hash && (
                                <a
                                    href={`${TZKT_OP}/${hash}`}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    style={{
                                        fontSize: "0.68rem",
                                        color: "var(--ok)",
                                        display: "inline-flex",
                                        alignItems: "center",
                                        gap: "0.25rem",
                                        marginTop: "0.4rem",
                                    }}
                                >
                                    View on TzKT <ExternalLink size={11} aria-hidden="true" />
                                </a>
                            )}
                        </li>
                    );
                })}
            </ol>

            {errored && (
                <p
                    role="alert"
                    style={{
                        fontSize: "0.75rem",
                        color: "var(--err)",
                        background: "var(--err-bg)",
                        border: "1px solid var(--err)",
                        padding: "0.55rem 0.7rem",
                        margin: "0 0 0.85rem 0",
                    }}
                >
                    // {state.message}
                </p>
            )}

            <div style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem", justifyContent: "flex-end" }}>
                {errored && currentBatch && currentBatch.ops.length > 20 && (
                    <button
                        type="button"
                        className="batch-buy-control"
                        onClick={() => onRechunk(smallerTarget)}
                        style={{ ...ctrlBtn, borderColor: "var(--warn)", color: "var(--warn)" }}
                    >
                        Re-split remaining ({smallerTarget} ops/sig)
                    </button>
                )}

                {!done && currentBatch && (
                    <button
                        type="button"
                        className="batch-buy-control"
                        disabled={signing}
                        onClick={() => onSign(plan, currentIdx, hashes)}
                        style={{
                            ...ctrlBtn,
                            borderColor: "var(--ok)",
                            color: "var(--ok)",
                            fontWeight: 700,
                            padding: "0.5rem 1.15rem",
                            cursor: signing ? "wait" : "pointer",
                        }}
                    >
                        {signing
                            ? "// awaiting wallet…"
                            : errored
                              ? `Retry batch ${currentIdx + 1} →`
                              : `Sign batch ${currentIdx + 1} · ${mutezToTez(currentBatch.totalMutez)} ꜩ →`}
                    </button>
                )}

                {done && (
                    <button
                        type="button"
                        className="batch-buy-control"
                        onClick={onClose}
                        style={{
                            ...ctrlBtn,
                            borderColor: "var(--ok)",
                            color: "var(--ok)",
                            fontWeight: 700,
                            padding: "0.5rem 1.15rem",
                        }}
                    >
                        Done · refresh collection
                    </button>
                )}
            </div>
        </div>
    );
}
