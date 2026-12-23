/** biome-ignore-all lint/suspicious/noCommentText: <intentional inline tone> */
import {
    AlertTriangle,
    ArrowLeft,
    Check,
    ExternalLink,
    Grid3x3,
    Link2,
    List,
    Lock,
    Minus,
    Plus,
    RefreshCw,
    SlidersHorizontal,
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
    AUTO_LOAD_ITEM_LIMIT,
    allocateTokenPurchase,
    type BatchBuyPlan,
    type CollectionPreflight,
    type CollectionToken,
    DEFAULT_MAX_OPS_PER_BATCH,
    DEFAULT_PAGE_SIZE,
    estimateSignatureCount,
    fetchCollectionPreflight,
    fetchCollectionTokensPage,
    fetchTezBalanceMutez,
    gatewayUri,
    HEAVY_CONTRACT_THRESHOLD,
    isValidTezosAddress,
    MAX_LOAD_ALL_LIMIT,
    mutezToTez,
    parseCollectionInput,
    planBatchBuy,
    rechunkRemainingBatches,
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

interface ShareUrlOpts {
    ref?: string | null;
    creator?: string;
    seller?: string;
    name?: string;
    maxPrice?: string;
}

function buildSharePath(contract: string, opts: ShareUrlOpts = {}): string {
    const params = new URLSearchParams();
    const ref = opts.ref?.trim() ?? "";
    if (ref && isValidTezosAddress(ref)) params.set("ref", ref);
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
    value,
    disabled,
    onChange,
}: {
    token: CollectionToken;
    value: number;
    disabled: boolean;
    onChange: (next: number) => void;
}) {
    const max = token.maxBuyable;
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

function tokenStatusLabel(token: CollectionToken): string {
    if (token.maxBuyable > 0) return "";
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

    const [preflight, setPreflight] = useState<CollectionPreflight | null>(null);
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

    // Per-token cart state
    const [quantities, setQuantities] = useState<Record<string, number>>({});
    const [excluded, setExcluded] = useState<Set<string>>(new Set());

    // Local filter / sort / view state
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

    usePageMeta({
        title: preflight
            ? `${preflight.name} — Batch Buyer — Labs — hack.tez`
            : "Batch Buyer — sweep objkt collections — Labs — hack.tez",
        description: "Load any objkt collection, set quantities across tokens, and buy in one signature.",
        path: preflight
            ? `/labs/batch-buyer/${encodeURIComponent(preflight.contract)}`
            : "/labs/batch-buyer",
    });

    const isMainnet = config.name === "mainnet";
    const showTool = !restoring && !!domain && isMainnet && !!address;

    const refTrimmed = referrerInput.trim();
    const refInvalid = refTrimmed !== "" && !isValidTezosAddress(refTrimmed);
    const activeReferrer = refTrimmed !== "" && !refInvalid ? refTrimmed : null;

    const shareUrl = useMemo(() => {
        if (!preflight) return "";
        return `${siteUrl}${buildSharePath(preflight.contract, {
            ref: activeReferrer,
            creator: serverCreator,
            seller: serverSeller,
            name: serverName,
            maxPrice: serverMaxPrice,
        })}`;
    }, [preflight, activeReferrer, serverCreator, serverSeller, serverName, serverMaxPrice]);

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

    // Helper: cancel any in-flight paginated fetch
    const cancelInFlight = useCallback(() => {
        abortRef.current?.abort();
        abortRef.current = null;
    }, []);

    useEffect(() => cancelInFlight, [cancelInFlight]);

    // Merge incoming tokens into existing list while preserving cart & clamping qty
    const clampQuantitiesToTokens = useCallback((list: CollectionToken[]) => {
        const byKey = new Map<string, CollectionToken>();
        for (const t of list) byKey.set(tokenKey(t), t);
        setQuantities((prev) => {
            let changed = false;
            const next: Record<string, number> = { ...prev };
            for (const [k, q] of Object.entries(prev)) {
                const tok = byKey.get(k);
                if (!tok) continue;
                if (q > tok.maxBuyable) {
                    next[k] = tok.maxBuyable;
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
            signal,
        }),
        [address, listedOnly, serverCreator, serverSeller, serverName, serverMaxPrice, serverSort],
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

                clampQuantitiesToTokens(collected);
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
            clampQuantitiesToTokens,
            listedOnly,
            pageSize,
            serverCreator,
            serverMaxPrice,
            serverName,
            serverSeller,
            serverSort,
        ],
    );

    const loadNextPage = useCallback(async () => {
        if (!preflight || !hasMore || loadingMore) return;
        cancelInFlight();
        const controller = new AbortController();
        abortRef.current = controller;

        setLoadingMore(true);
        setLoadError(null);
        try {
            const page = await fetchCollectionTokensPage(
                buildServerOpts(preflight.contract, nextOffset, pageSize, controller.signal),
            );
            setTokens((prev) => {
                const seen = new Set(prev.map(tokenKey));
                const merged = [...prev];
                for (const t of page.tokens) {
                    if (!seen.has(tokenKey(t))) merged.push(t);
                }
                clampQuantitiesToTokens(merged);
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
    }, [preflight, hasMore, loadingMore, cancelInFlight, buildServerOpts, nextOffset, pageSize, clampQuantitiesToTokens]);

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
            clampQuantitiesToTokens(acc);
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
    }, [preflight, hasMore, loadingMore, cancelInFlight, nextOffset, tokens, buildServerOpts, clampQuantitiesToTokens]);

    // Silent in-place refresh — NEVER wipes the DOM or user's cart
    const refreshLoaded = useCallback(async () => {
        if (!preflight || !hasLoadedRef.current || refreshing) return;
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
                const page = await fetchCollectionTokensPage(
                    buildServerOpts(preflight.contract, offset, limit, controller.signal),
                );
                collected.push(...page.tokens);
                offset = page.nextOffset;
                more = page.hasMore;
                if (page.tokens.length === 0) break;
            }

            setTokens(collected);
            setNextOffset(offset);
            setHasMore(more);
            clampQuantitiesToTokens(collected);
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
    }, [preflight, refreshing, cancelInFlight, tokens.length, pageSize, buildServerOpts, clampQuantitiesToTokens, address, refreshBalance]);

    const lastSyncedContractRef = useRef<string | null>(null);

    const runPreflight = useCallback(
        async (
            rawInput: string,
            opts?: {
                syncUrl?: boolean;
                refOverride?: string | null;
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
            setStatusMessage("Checking collection size…");

            const effectiveRef =
                parsed.ref ??
                (opts?.refOverride !== undefined ? opts.refOverride : activeReferrer);
            if (parsed.ref) {
                setReferrerInput(parsed.ref);
            }

            const hasFilterOverrides = !!(
                opts?.filterOverrides?.creator ||
                opts?.filterOverrides?.seller ||
                opts?.filterOverrides?.name ||
                opts?.filterOverrides?.maxPrice
            );

            try {
                const meta = await fetchCollectionPreflight(parsed);
                lastSyncedContractRef.current = meta.contract;
                setPreflight(meta);
                setTokens([]);
                setQuantities({});
                setExcluded(new Set());
                setNextOffset(0);
                setHasMore(false);
                hasLoadedRef.current = false;

                if (opts?.syncUrl !== false) {
                    const targetPath = buildSharePath(meta.contract, { ref: effectiveRef });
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
            } catch (err) {
                setPreflight(null);
                setLoadError(err instanceof Error ? err.message : "Preflight check failed");
                setStatusMessage("");
            } finally {
                setPreflightLoading(false);
            }
        },
        [cancelInFlight, loadFirstPage, activeReferrer, location.pathname, location.search, navigate],
    );

    // URL preload: /labs/batch-buyer/:contract or ?collection= / ?contract= / ?c=
    useEffect(() => {
        if (!showTool) return;
        const routeTarget = (
            routeContract ??
            searchParams.get("collection") ??
            searchParams.get("contract") ??
            searchParams.get("c") ??
            ""
        ).trim();
        if (!routeTarget || routeTarget === lastSyncedContractRef.current) return;

        const rawRef = searchParams.get("ref")?.trim() ?? "";
        const validRef = rawRef && isValidTezosAddress(rawRef) ? rawRef : null;
        if (validRef) setReferrerInput(validRef);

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

        lastSyncedContractRef.current = routeTarget;
        setCollectionInput(routeTarget);
        void runPreflight(routeTarget, {
            syncUrl: false,
            refOverride: validRef,
            filterOverrides: {
                creator: validCreator,
                seller: validSeller,
                name: rawQ || undefined,
                maxPrice: validMaxPrice,
            },
        });
    }, [showTool, routeContract, searchParams, runPreflight]);

    // Keep URL bar in sync when referrer changes on an already-loaded collection
    const prevActiveRefForUrl = useRef<string | null | undefined>(undefined);
    useEffect(() => {
        if (!preflight) {
            prevActiveRefForUrl.current = undefined;
            return;
        }
        if (prevActiveRefForUrl.current === undefined) {
            prevActiveRefForUrl.current = activeReferrer;
            return;
        }
        if (prevActiveRefForUrl.current === activeReferrer) return;
        prevActiveRefForUrl.current = activeReferrer;

        const targetPath = buildSharePath(preflight.contract, {
            ref: activeReferrer,
            creator: serverCreator,
            seller: serverSeller,
            name: serverName,
            maxPrice: serverMaxPrice,
        });
        if (`${location.pathname}${location.search}` !== targetPath) {
            navigate(targetPath, { replace: true });
        }
    }, [
        preflight,
        activeReferrer,
        serverCreator,
        serverSeller,
        serverName,
        serverMaxPrice,
        location.pathname,
        location.search,
        navigate,
    ]);

    const handleLoadSubmit = (e: FormEvent) => {
        e.preventDefault();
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

    const visibleTokens = useMemo(() => {
        const q = search.trim().toLowerCase();
        const cap = maxPriceMutezLocal ? BigInt(maxPriceMutezLocal) : null;

        const rows = tokens.filter((t) => {
            const k = tokenKey(t);
            const isExcl = excluded.has(k);
            const qty = quantities[k] ?? 0;

            if (localFilter === "buyable" && (t.maxBuyable === 0 || isExcl)) return false;
            if (localFilter === "in-cart" && qty <= 0) return false;
            if (localFilter === "unowned" && t.ownedQty > 0) return false;
            if (localFilter === "excluded" && !isExcl) return false;
            if (localFilter === "unlisted" && t.maxBuyable > 0) return false;

            if (cap !== null) {
                if (!t.floorMutez) return false;
                if (BigInt(t.floorMutez) > cap) return false;
            }

            if (q) {
                const hay = `${t.name} #${t.tokenId} ${t.tokenId}`.toLowerCase();
                if (!hay.includes(q)) return false;
            }
            return true;
        });

        rows.sort((a, b) => {
            switch (localSort) {
                case "token-desc":
                    return compareTokenId(b.tokenId, a.tokenId);
                case "price-asc": {
                    if (!a.floorMutez && !b.floorMutez) return compareTokenId(a.tokenId, b.tokenId);
                    if (!a.floorMutez) return 1;
                    if (!b.floorMutez) return -1;
                    const pa = BigInt(a.floorMutez);
                    const pb = BigInt(b.floorMutez);
                    return pa < pb ? -1 : pa > pb ? 1 : compareTokenId(a.tokenId, b.tokenId);
                }
                case "price-desc": {
                    if (!a.floorMutez && !b.floorMutez) return compareTokenId(a.tokenId, b.tokenId);
                    if (!a.floorMutez) return 1;
                    if (!b.floorMutez) return -1;
                    const pa = BigInt(a.floorMutez);
                    const pb = BigInt(b.floorMutez);
                    return pb < pa ? -1 : pb > pa ? 1 : compareTokenId(a.tokenId, b.tokenId);
                }
                case "cart-first": {
                    const qa = quantities[tokenKey(a)] ?? 0;
                    const qb = quantities[tokenKey(b)] ?? 0;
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
    }, [tokens, excluded, quantities, localFilter, maxPriceMutezLocal, search, localSort]);

    const allocationMap = useMemo(() => {
        const map = new Map<string, TokenAllocation>();
        for (const t of tokens) {
            const k = tokenKey(t);
            if (excluded.has(k)) continue;
            const qty = quantities[k] ?? 0;
            if (qty <= 0 || t.maxBuyable <= 0) continue;
            const alloc = allocateTokenPurchase(t, qty);
            if (alloc.filledQty > 0) map.set(k, alloc);
        }
        return map;
    }, [tokens, excluded, quantities]);

    const cartAllocations = useMemo(() => Array.from(allocationMap.values()), [allocationMap]);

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
            totalEditions,
            totalMutez,
            estOps,
            estSigs,
        };
    }, [cartAllocations, activeReferrer]);

    const ownedLoadedCount = useMemo(
        () => tokens.filter((t) => t.ownedQty > 0).length,
        [tokens],
    );

    const batchTargetTokens = useMemo(
        () => visibleTokens.filter((t) => t.maxBuyable > 0 && !excluded.has(tokenKey(t))),
        [visibleTokens, excluded],
    );

    const insufficientBalance =
        balanceMutez !== null && cartSummary.totalMutez > BigInt(balanceMutez);

    // ---------------------------------------------------------------------------
    // Quantity & exclusion operations
    // ---------------------------------------------------------------------------

    const setTokenQty = useCallback((token: CollectionToken, next: number) => {
        const k = tokenKey(token);
        const clamped = Math.max(0, Math.min(token.maxBuyable, Math.floor(next)));
        setQuantities((prev) => ({ ...prev, [k]: clamped }));
    }, []);

    const toggleExclude = useCallback((token: CollectionToken) => {
        const k = tokenKey(token);
        setExcluded((prev) => {
            const next = new Set(prev);
            if (next.has(k)) {
                next.delete(k);
            } else {
                next.add(k);
                setQuantities((q) => ({ ...q, [k]: 0 }));
            }
            return next;
        });
    }, []);

    const applyBatchQty = useCallback(
        (targetQty: number, onlyUnowned = false) => {
            let clampedCount = 0;
            let touched = 0;
            setQuantities((prev) => {
                const next = { ...prev };
                for (const t of batchTargetTokens) {
                    const k = tokenKey(t);
                    if (onlyUnowned && t.ownedQty > 0) {
                        next[k] = 0;
                        continue;
                    }
                    const clamped = Math.max(0, Math.min(t.maxBuyable, targetQty));
                    if (clamped < targetQty) clampedCount++;
                    next[k] = clamped;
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
        [batchTargetTokens],
    );

    const deltaBatchQty = useCallback(
        (delta: number) => {
            let clampedCount = 0;
            setQuantities((prev) => {
                const next = { ...prev };
                for (const t of batchTargetTokens) {
                    const k = tokenKey(t);
                    const raw = (next[k] ?? 0) + delta;
                    const clamped = Math.max(0, Math.min(t.maxBuyable, raw));
                    if (delta > 0 && raw > t.maxBuyable) clampedCount++;
                    next[k] = clamped;
                }
                return next;
            });
            if (clampedCount > 0) {
                setStatusMessage(`Clamped ${clampedCount} token${clampedCount === 1 ? "" : "s"} to available supply.`);
            }
        },
        [batchTargetTokens],
    );

    const clearBatchQty = useCallback(() => {
        setQuantities((prev) => {
            const next = { ...prev };
            for (const t of batchTargetTokens) {
                next[tokenKey(t)] = 0;
            }
            return next;
        });
        setStatusMessage("Cleared quantities for visible tokens.");
    }, [batchTargetTokens]);

    const excludeOwned = useCallback(() => {
        const ownedKeys = tokens.filter((t) => t.ownedQty > 0).map(tokenKey);
        if (ownedKeys.length === 0) return;
        setExcluded((prev) => {
            const next = new Set(prev);
            for (const k of ownedKeys) next.add(k);
            return next;
        });
        setQuantities((prev) => {
            const next = { ...prev };
            for (const k of ownedKeys) next[k] = 0;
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
        setQuantities((prev) => {
            const next = { ...prev };
            for (const k of keys) next[k] = 0;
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
                    setQuantities((prev) => {
                        const next = { ...prev };
                        for (const k of purchasedKeys) next[k] = 0;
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
        <div className="container" style={{ paddingBlock: "2.5rem 5rem", maxWidth: "1120px" }}>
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
                    {/* Section A: Collection Loader */}
                    <form
                        onSubmit={handleLoadSubmit}
                        style={{
                            marginTop: "1.5rem",
                            border: "1px solid var(--border)",
                            background: "var(--bg-2)",
                            padding: "1rem",
                            display: "flex",
                            flexDirection: "column",
                            gap: "0.85rem",
                        }}
                    >
                        <div style={{ display: "flex", flexDirection: "column", gap: "0.3rem" }}>
                            <label htmlFor={collectionInputId} style={labelStyle}>
                                Objkt collection URL, KT1 contract, or slug
                            </label>
                            <div style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem" }}>
                                <input
                                    id={collectionInputId}
                                    name="collection"
                                    type="text"
                                    className="batch-buy-control"
                                    autoCorrect="off"
                                    autoCapitalize="none"
                                    spellCheck={false}
                                    enterKeyHint="go"
                                    placeholder="https://objkt.com/collections/KT1... or KT1..."
                                    value={collectionInput}
                                    onChange={(e) => setCollectionInput(e.target.value)}
                                    style={{ ...inputStyle, flex: "1 1 320px", minWidth: 0, background: "var(--bg)" }}
                                />
                                <button
                                    type="submit"
                                    className="batch-buy-control"
                                    disabled={preflightLoading}
                                    style={{
                                        ...ctrlBtn,
                                        borderColor: "var(--ok)",
                                        color: "var(--ok)",
                                        padding: "0.45rem 1rem",
                                        fontWeight: 700,
                                        cursor: preflightLoading ? "wait" : "pointer",
                                    }}
                                >
                                    {preflightLoading ? "Checking…" : "Load collection"}
                                </button>
                            </div>
                        </div>

                        <div style={{ display: "flex", flexDirection: "column", gap: "0.3rem" }}>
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
                                    fontSize: "0.68rem",
                                    color: referrerTouched && refInvalid ? "var(--err)" : "var(--fg-muted)",
                                }}
                            >
                                {referrerTouched && refInvalid
                                    ? "Enter a valid Tezos address (tz1/tz2/tz3/tz4/KT1)."
                                    : "Applied only on objkt v6+ listings that offer a referral bonus — 0 extra cost to you."}
                            </span>
                        </div>
                    </form>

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

                    {/* Section B: Collection header + Preflight warning gate */}
                    {preflight && (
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

                    {/* Section C: Batch-level operations */}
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
                                    gap: "0.5rem",
                                    fontFamily: "var(--font-mono)",
                                    fontSize: "0.72rem",
                                    color: "var(--fg-muted)",
                                }}
                            >
                                <span>
                                    Batch ops apply to{" "}
                                    <strong style={{ color: "var(--fg)" }}>{batchTargetTokens.length}</strong> visible
                                    buyable token{batchTargetTokens.length === 1 ? "" : "s"} (excluded skipped)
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
                                    Clear (0)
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
                                const qty = quantities[k] ?? 0;
                                const alloc = allocationMap.get(k);
                                const status = tokenStatusLabel(t);
                                const disabled = isExcl || t.maxBuyable === 0;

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
                                            {t.floorMutez ? (
                                                <span style={{ color: "var(--ok)" }}>
                                                    {mutezToTez(t.floorMutez)} ꜩ
                                                </span>
                                            ) : (
                                                <span style={{ color: "var(--fg-muted)", fontSize: "0.66rem" }}>
                                                    {status}
                                                </span>
                                            )}
                                            {t.maxBuyable > 0 && (
                                                <span style={{ color: "var(--fg-muted)", fontSize: "0.66rem" }}>
                                                    avail:{t.maxBuyable}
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
                                                value={qty}
                                                disabled={disabled}
                                                onChange={(next) => setTokenQty(t, next)}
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
                                        const qty = quantities[k] ?? 0;
                                        const alloc = allocationMap.get(k);
                                        const status = tokenStatusLabel(t);
                                        const disabled = isExcl || t.maxBuyable === 0;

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
                                                    {t.floorMutez ? (
                                                        <span style={{ color: "var(--ok)" }}>
                                                            {mutezToTez(t.floorMutez)} ꜩ
                                                        </span>
                                                    ) : (
                                                        <span style={{ color: "var(--fg-muted)" }}>{status}</span>
                                                    )}
                                                </td>
                                                <td data-label="Avail">{t.maxBuyable}</td>
                                                <td data-label="Owned" style={{ color: t.ownedQty > 0 ? "var(--info)" : "var(--fg-muted)" }}>
                                                    {t.ownedQty}
                                                </td>
                                                <td data-label="Qty">
                                                    <QtyStepper
                                                        token={t}
                                                        value={qty}
                                                        disabled={disabled}
                                                        onChange={(next) => setTokenQty(t, next)}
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
                    {preflight && tokens.length > 0 && hasMore && (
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
                                Loaded <strong style={{ color: "var(--fg)" }}>{tokens.length}</strong> of{" "}
                                {preflight.items.toLocaleString()} total tokens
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
                                {preflight.items <= MAX_LOAD_ALL_LIMIT && (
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

                    {/* Section F: Sticky checkout summary bar */}
                    {tokens.length > 0 && (
                        <div
                            style={{
                                position: "sticky",
                                bottom: "0.75rem",
                                marginTop: "1.5rem",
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
                                zIndex: 10,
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
                                    <strong>{cartSummary.totalEditions}</strong> edition{cartSummary.totalEditions === 1 ? "" : "s"} ·{" "}
                                    <strong style={{ color: "var(--ok)" }}>
                                        {mutezToTez(cartSummary.totalMutez.toString())} ꜩ
                                    </strong>
                                </span>
                                {cartSummary.estOps > 0 && (
                                    <span style={{ color: "var(--fg-muted)", fontSize: "0.7rem" }}>
                                        est. {cartSummary.estSigs} sig{cartSummary.estSigs === 1 ? "" : "s"} ({cartSummary.estOps} ops)
                                    </span>
                                )}
                                {balanceMutez !== null && (
                                    <span
                                        style={{
                                            fontSize: "0.7rem",
                                            color: insufficientBalance ? "var(--err)" : "var(--fg-muted)",
                                        }}
                                    >
                                        bal: {mutezToTez(balanceMutez)} ꜩ
                                        {insufficientBalance ? " (insufficient)" : ""}
                                    </span>
                                )}
                                {activeReferrer && (
                                    <span style={{ fontSize: "0.7rem", color: "var(--info)" }}>
                                        ref: {shortAddr(activeReferrer)}
                                    </span>
                                )}
                            </div>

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
                                    padding: "0.5rem 1.15rem",
                                    fontSize: "0.8rem",
                                    cursor: cartSummary.totalEditions > 0 ? "pointer" : "not-allowed",
                                }}
                            >
                                {cartSummary.totalEditions > 0
                                    ? `Review & Buy · ${mutezToTez(cartSummary.totalMutez.toString())} ꜩ →`
                                    : "Select tokens to buy"}
                            </button>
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
