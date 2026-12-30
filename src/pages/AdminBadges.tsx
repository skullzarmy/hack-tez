import { ExternalLink, Trash2, Upload } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { BadgeEmblem } from "../components/badges/BadgeEmblem";
import config from "../config/tezos";
import { useTezos } from "../context/TezosContext";
import { usePageMeta } from "../hooks/usePageMeta";
import { authedFetch } from "../lib/authedFetch";
import {
    BADGE_ICONS,
    sanitizeSafeHttpUrl,
    type AdminBadgeAward,
    type BadgeAuditEntry,
    type BadgeDefinition,
    type BadgeIconId,
} from "../types/badges";

type Tab = "awards" | "definitions" | "audit";

interface OverviewData {
    definitions: BadgeDefinition[];
    awards: AdminBadgeAward[];
    audit: BadgeAuditEntry[];
}

interface ResolvePreview {
    address: string;
    primaryDomain: string | null;
    domains: string[];
}

const INPUT_STYLE: React.CSSProperties = {
    width: "100%",
    background: "var(--bg)",
    border: "1px solid var(--border)",
    borderRadius: "4px",
    color: "var(--fg)",
    padding: "0.48rem 0.65rem",
    fontFamily: "var(--font)",
    fontSize: "0.75rem",
    boxSizing: "border-box",
};

const LABEL_STYLE: React.CSSProperties = {
    display: "block",
    fontSize: "0.6rem",
    letterSpacing: "0.1em",
    textTransform: "uppercase",
    color: "var(--fg-3)",
    marginBottom: "0.3rem",
};

const BTN_STYLE: React.CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    gap: "0.35rem",
    background: "var(--bg-3)",
    border: "1px solid var(--border-2)",
    borderRadius: "4px",
    color: "var(--fg)",
    padding: "0.42rem 0.72rem",
    fontFamily: "var(--font)",
    fontSize: "0.68rem",
    letterSpacing: "0.06em",
    textTransform: "uppercase",
    cursor: "pointer",
};

function shortAddr(addr: string): string {
    return addr.length > 14 ? `${addr.slice(0, 8)}…${addr.slice(-5)}` : addr;
}

function todayIsoDate(): string {
    return new Date().toISOString().slice(0, 10);
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
    const res = await authedFetch(url, init);
    const body = (await res.json().catch(() => ({}))) as { data?: T; error?: string };
    if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
    return body.data as T;
}

export default function AdminBadges() {
    usePageMeta({
        title: "Badges Admin — hack.tez",
        description: "Manage badge definitions and wallet awards on hack.tez.",
        path: "/admin/badges",
    });

    const { isAdmin, activeDomain, token } = useTezos();
    const [searchParams] = useSearchParams();
    const [tab, setTab] = useState<Tab>("awards");
    const [data, setData] = useState<OverviewData>({
        definitions: [],
        awards: [],
        audit: [],
    });
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const hasFetched = useRef(false);

    // Grant form
    const [grantSlug, setGrantSlug] = useState("");
    const [grantRecipient, setGrantRecipient] = useState(() => searchParams.get("wallet") ?? "");
    const [grantNote, setGrantNote] = useState("");
    const [grantDate, setGrantDate] = useState(todayIsoDate);
    const [grantWorkTitle, setGrantWorkTitle] = useState("");
    const [grantWorkUrl, setGrantWorkUrl] = useState("");
    const [resolveInfo, setResolveInfo] = useState<ResolvePreview | null>(null);
    const [resolveError, setResolveError] = useState<string | null>(null);

    // Awards filter & inline edit
    const [awardQuery, setAwardQuery] = useState("");
    const [showRevoked, setShowRevoked] = useState(true);
    const [editingAward, setEditingAward] = useState<AdminBadgeAward | null>(null);
    const [editAwardForm, setEditAwardForm] = useState({
        badgeSlug: "",
        walletAddress: "",
        awardedAt: "",
        note: "",
        workTitle: "",
        workUrl: "",
    });
    const [revokingId, setRevokingId] = useState<string | null>(null);
    const [revokeReason, setRevokeReason] = useState("");

    // Definition form (create or edit)
    const [editingDefSlug, setEditingDefSlug] = useState<string | null>(null);
    const [defForm, setDefForm] = useState<{
        slug: string;
        name: string;
        shortName: string;
        eventSlug: string;
        eventName: string;
        issuer: string;
        issuerUrl: string;
        description: string;
        icon: BadgeIconId;
        accentColor: string;
        sortOrder: string;
    }>({
        slug: "",
        name: "",
        shortName: "",
        eventSlug: "",
        eventName: "",
        issuer: "Aleatory",
        issuerUrl: "",
        description: "",
        icon: "star",
        accentColor: "#00ffc8",
        sortOrder: "100",
    });

    const loadOverview = useCallback(async () => {
        if (!isAdmin || !token) return;
        if (!hasFetched.current) setLoading(true);
        try {
            const overview = await apiJson<OverviewData>("/api/v1/badges/admin/overview");
            setData(overview);
            setGrantSlug((prev) => prev || overview.definitions[0]?.slug || "");
            hasFetched.current = true;
            setError(null);
        } catch (e) {
            setError(e instanceof Error ? e.message : "Failed to load badges");
        } finally {
            setLoading(false);
        }
    }, [isAdmin, token]);

    useEffect(() => {
        void loadOverview();
    }, [loadOverview]);

    const flashNotice = (msg: string) => {
        setNotice(msg);
        window.setTimeout(() => setNotice(null), 3500);
    };

    const handleResolve = async () => {
        const input = grantRecipient.trim();
        if (!input) return;
        setResolveError(null);
        setResolveInfo(null);
        try {
            const info = await apiJson<ResolvePreview>(
                `/api/v1/badges/admin/resolve?input=${encodeURIComponent(input)}`,
            );
            setResolveInfo(info);
        } catch (e) {
            setResolveError(e instanceof Error ? e.message : "Lookup failed");
        }
    };

    const handleGrant = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!grantSlug || !grantRecipient.trim()) return;
        setBusy(true);
        setError(null);
        try {
            const input = grantRecipient.trim();
            const isAddr = /^(tz[123]|KT1)/i.test(input);
            await apiJson("/api/v1/badges/admin/awards", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    badgeSlug: grantSlug,
                    ...(isAddr ? { walletAddress: input } : { domain: input }),
                    note: grantNote || null,
                    awardedAt: grantDate || undefined,
                    workTitle: grantWorkTitle || null,
                    workUrl: grantWorkUrl || null,
                }),
            });
            setGrantRecipient("");
            setGrantNote("");
            setGrantWorkTitle("");
            setGrantWorkUrl("");
            setResolveInfo(null);
            setResolveError(null);
            flashNotice("Badge granted.");
            await loadOverview();
        } catch (err) {
            setError(err instanceof Error ? err.message : "Failed to grant badge");
        } finally {
            setBusy(false);
        }
    };

    const startEditAward = (a: AdminBadgeAward) => {
        setEditingAward(a);
        setEditAwardForm({
            badgeSlug: a.badgeSlug,
            walletAddress: a.walletAddress,
            awardedAt: a.awardedAt.slice(0, 10),
            note: a.note ?? "",
            workTitle: a.workTitle ?? "",
            workUrl: a.workUrl ?? "",
        });
    };

    const saveEditAward = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!editingAward) return;
        setBusy(true);
        setError(null);
        try {
            await apiJson(`/api/v1/badges/admin/awards/${encodeURIComponent(editingAward.id)}`, {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    badgeSlug: editAwardForm.badgeSlug,
                    walletAddress: editAwardForm.walletAddress.trim(),
                    awardedAt: editAwardForm.awardedAt || undefined,
                    note: editAwardForm.note,
                    workTitle: editAwardForm.workTitle,
                    workUrl: editAwardForm.workUrl,
                }),
            });
            setEditingAward(null);
            flashNotice("Award updated.");
            await loadOverview();
        } catch (err) {
            setError(err instanceof Error ? err.message : "Failed to update award");
        } finally {
            setBusy(false);
        }
    };

    const handleRevoke = async (id: string) => {
        setBusy(true);
        setError(null);
        try {
            await apiJson(`/api/v1/badges/admin/awards/${encodeURIComponent(id)}/revoke`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ reason: revokeReason.trim() || undefined }),
            });
            setRevokingId(null);
            setRevokeReason("");
            flashNotice("Badge revoked.");
            await loadOverview();
        } catch (err) {
            setError(err instanceof Error ? err.message : "Failed to revoke badge");
        } finally {
            setBusy(false);
        }
    };

    const handleRestore = async (id: string) => {
        setBusy(true);
        setError(null);
        try {
            await apiJson(`/api/v1/badges/admin/awards/${encodeURIComponent(id)}/restore`, {
                method: "POST",
            });
            flashNotice("Badge restored.");
            await loadOverview();
        } catch (err) {
            setError(err instanceof Error ? err.message : "Failed to restore badge");
        } finally {
            setBusy(false);
        }
    };

    const handleDeleteAward = async (id: string) => {
        if (!window.confirm("Permanently delete this award record? (Logged to audit.)")) return;
        setBusy(true);
        setError(null);
        try {
            await apiJson(`/api/v1/badges/admin/awards/${encodeURIComponent(id)}`, {
                method: "DELETE",
            });
            flashNotice("Award deleted.");
            await loadOverview();
        } catch (err) {
            setError(err instanceof Error ? err.message : "Failed to delete award");
        } finally {
            setBusy(false);
        }
    };

    const resetDefForm = () => {
        setEditingDefSlug(null);
        setDefForm({
            slug: "",
            name: "",
            shortName: "",
            eventSlug: "",
            eventName: "",
            issuer: "hack.tez",
            issuerUrl: "",
            description: "",
            icon: "star",
            accentColor: "#00ffc8",
            sortOrder: "100",
        });
    };

    const startEditDef = (d: BadgeDefinition) => {
        setEditingDefSlug(d.slug);
        setDefForm({
            slug: d.slug,
            name: d.name,
            shortName: d.shortName,
            eventSlug: d.eventSlug ?? "",
            eventName: d.eventName ?? "",
            issuer: d.issuer,
            issuerUrl: d.issuerUrl ?? "",
            description: d.description,
            icon: d.icon,
            accentColor: d.accentColor,
            sortOrder: String(d.sortOrder),
        });
    };

    const handleSaveDef = async (e: React.FormEvent) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try {
            const payload = {
                slug: defForm.slug.trim().toLowerCase(),
                name: defForm.name.trim(),
                shortName: defForm.shortName.trim(),
                eventSlug: defForm.eventSlug.trim() || null,
                eventName: defForm.eventName.trim() || null,
                issuer: defForm.issuer.trim() || "hack.tez",
                issuerUrl: defForm.issuerUrl.trim() || null,
                description: defForm.description.trim(),
                icon: defForm.icon,
                accentColor: defForm.accentColor.trim(),
                sortOrder: Number(defForm.sortOrder) || 100,
            };
            if (editingDefSlug) {
                await apiJson(`/api/v1/badges/admin/definitions/${encodeURIComponent(editingDefSlug)}`, {
                    method: "PATCH",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(payload),
                });
                flashNotice("Badge type updated.");
            } else {
                await apiJson("/api/v1/badges/admin/definitions", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(payload),
                });
                flashNotice("Badge type created.");
            }
            resetDefForm();
            await loadOverview();
        } catch (err) {
            setError(err instanceof Error ? err.message : "Failed to save badge type");
        } finally {
            setBusy(false);
        }
    };

    const handleUploadArtwork = async (slug: string, file: File) => {
        setBusy(true);
        setError(null);
        try {
            const form = new FormData();
            form.append("file", file);
            await apiJson(`/api/v1/badges/admin/definitions/${encodeURIComponent(slug)}/artwork`, {
                method: "POST",
                body: form,
            });
            flashNotice("Artwork uploaded.");
            await loadOverview();
        } catch (err) {
            setError(err instanceof Error ? err.message : "Artwork upload failed");
        } finally {
            setBusy(false);
        }
    };

    const handleClearArtwork = async (slug: string) => {
        setBusy(true);
        setError(null);
        try {
            await apiJson(`/api/v1/badges/admin/definitions/${encodeURIComponent(slug)}/artwork`, {
                method: "DELETE",
            });
            flashNotice("Reverted to built-in SVG emblem.");
            await loadOverview();
        } catch (err) {
            setError(err instanceof Error ? err.message : "Failed to clear artwork");
        } finally {
            setBusy(false);
        }
    };

    const handleDeleteDef = async (slug: string) => {
        if (!window.confirm(`Delete badge type "${slug}"?`)) return;
        setBusy(true);
        setError(null);
        try {
            await apiJson(`/api/v1/badges/admin/definitions/${encodeURIComponent(slug)}`, {
                method: "DELETE",
            });
            flashNotice("Badge type deleted.");
            await loadOverview();
        } catch (err) {
            setError(err instanceof Error ? err.message : "Failed to delete badge type");
        } finally {
            setBusy(false);
        }
    };

    const filteredAwards = useMemo(() => {
        const q = awardQuery.trim().toLowerCase();
        return data.awards.filter((a) => {
            if (!showRevoked && a.revokedAt) return false;
            if (!q) return true;
            return [a.walletAddress, a.name, a.badgeSlug, a.eventName, a.note, a.workTitle]
                .some((v) => v?.toLowerCase().includes(q));
        });
    }, [data.awards, awardQuery, showRevoked]);

    const awardCounts = useMemo(() => {
        const map = new Map<string, number>();
        for (const a of data.awards) {
            map.set(a.badgeSlug, (map.get(a.badgeSlug) ?? 0) + 1);
        }
        return map;
    }, [data.awards]);

    if (!isAdmin) {
        return (
            <div className="container" style={{ paddingBlock: "4rem", maxWidth: "600px" }}>
                <h1 style={{ fontFamily: "var(--font-mono)", fontSize: "1.4rem", marginBottom: "0.75rem" }}>
                    {"// ADMIN ONLY"}
                </h1>
                <p style={{ color: "var(--fg-3)", fontSize: "0.82rem", lineHeight: 1.6 }}>
                    Switch your active domain to{" "}
                    <span style={{ color: "var(--info)" }}>admin.hack.{config.tld}</span>{" "}
                    in the wallet menu to manage badges.
                </p>
            </div>
        );
    }

    return (
        <div className="container" style={{ paddingBlock: "2.5rem 5rem", maxWidth: "960px" }}>
            <header style={{ marginBottom: "1.75rem" }}>
                <h1
                    style={{
                        fontFamily: "var(--font-mono)",
                        fontSize: "clamp(1.4rem, 4vw, 2rem)",
                        letterSpacing: "-0.02em",
                        marginBottom: "0.35rem",
                    }}
                >
                    {"// BADGES ADMIN"}
                </h1>
                <p style={{ color: "var(--fg-3)", fontSize: "0.75rem", margin: 0 }}>
                    Signed in as <span style={{ color: "var(--ok)" }}>{activeDomain}</span>.
                    Awards are keyed by wallet address, appear on each wallet's primary domain, and are fully mutable.
                </p>
            </header>

            {error && (
                <div
                    role="alert"
                    style={{
                        padding: "0.6rem 0.85rem",
                        background: "var(--err-bg)",
                        border: "1px solid var(--err)",
                        color: "var(--err)",
                        fontSize: "0.75rem",
                        marginBottom: "1rem",
                        borderRadius: "4px",
                    }}
                >
                    {error}
                </div>
            )}

            {notice && (
                <div
                    role="status"
                    style={{
                        padding: "0.55rem 0.85rem",
                        background: "var(--ok-bg)",
                        border: "1px solid var(--ok)",
                        color: "var(--ok)",
                        fontSize: "0.75rem",
                        marginBottom: "1rem",
                        borderRadius: "4px",
                    }}
                >
                    {notice}
                </div>
            )}

            {/* Tabs */}
            <div
                style={{
                    display: "flex",
                    gap: "0.4rem",
                    borderBottom: "1px solid var(--border)",
                    marginBottom: "1.5rem",
                }}
            >
                {(
                    [
                        { id: "awards", label: `Awards (${data.awards.length})` },
                        { id: "definitions", label: `Badge Types (${data.definitions.length})` },
                        { id: "audit", label: `Audit Log (${data.audit.length})` },
                    ] as const
                ).map((t) => {
                    const active = tab === t.id;
                    return (
                        <button
                            key={t.id}
                            type="button"
                            onClick={() => setTab(t.id)}
                            style={{
                                background: active ? "var(--bg-2)" : "transparent",
                                border: "1px solid",
                                borderColor: active ? "var(--border-2)" : "transparent",
                                borderBottom: active ? "2px solid var(--accent)" : "2px solid transparent",
                                color: active ? "var(--fg)" : "var(--fg-3)",
                                padding: "0.55rem 0.9rem",
                                fontFamily: "var(--font)",
                                fontSize: "0.72rem",
                                letterSpacing: "0.06em",
                                textTransform: "uppercase",
                                cursor: "pointer",
                            }}
                        >
                            {t.label}
                        </button>
                    );
                })}
            </div>

            {loading && !hasFetched.current && (
                <p style={{ color: "var(--fg-3)", fontSize: "0.8rem" }}>Loading…</p>
            )}

            {/* ── AWARDS TAB ─────────────────────────────────────────── */}
            {tab === "awards" && (
                <div style={{ display: "flex", flexDirection: "column", gap: "1.75rem" }}>
                    <form
                        onSubmit={handleGrant}
                        style={{
                            background: "var(--bg-2)",
                            border: "1px solid var(--border)",
                            borderRadius: "4px",
                            padding: "1.1rem",
                            display: "grid",
                            gap: "0.85rem",
                        }}
                    >
                        <h2 style={{ fontSize: "0.78rem", color: "var(--accent)", margin: 0, letterSpacing: "0.08em" }}>
                            {"// GRANT BADGE"}
                        </h2>
                        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "0.75rem" }}>
                            <div>
                                <label htmlFor="grant-badge" style={LABEL_STYLE}>Badge</label>
                                <select
                                    id="grant-badge"
                                    value={grantSlug}
                                    onChange={(e) => setGrantSlug(e.target.value)}
                                    style={INPUT_STYLE}
                                    required
                                >
                                    {data.definitions.map((d) => (
                                        <option key={d.slug} value={d.slug}>
                                            {d.name}
                                        </option>
                                    ))}
                                </select>
                            </div>
                            <div>
                                <label htmlFor="grant-recipient" style={LABEL_STYLE}>
                                    Wallet address or hack.{config.tld} name
                                </label>
                                <div style={{ display: "flex", gap: "0.4rem" }}>
                                    <input
                                        id="grant-recipient"
                                        type="text"
                                        value={grantRecipient}
                                        onChange={(e) => {
                                            setGrantRecipient(e.target.value);
                                            setResolveInfo(null);
                                            setResolveError(null);
                                        }}
                                        placeholder={`tz1… or alice.hack.${config.tld}`}
                                        style={INPUT_STYLE}
                                        required
                                    />
                                    <button type="button" onClick={handleResolve} style={BTN_STYLE}>
                                        Check
                                    </button>
                                </div>
                                {resolveInfo && (
                                    <div style={{ fontSize: "0.64rem", color: "var(--ok)", marginTop: "0.3rem" }}>
                                        {shortAddr(resolveInfo.address)} ·{" "}
                                        {resolveInfo.primaryDomain
                                            ? `primary: ${resolveInfo.primaryDomain}`
                                            : `no hack.${config.tld} name yet (will show once claimed)`}
                                    </div>
                                )}
                                {resolveError && (
                                    <div style={{ fontSize: "0.64rem", color: "var(--err)", marginTop: "0.3rem" }}>
                                        {resolveError}
                                    </div>
                                )}
                            </div>
                            <div>
                                <label htmlFor="grant-note" style={LABEL_STYLE}>Note / Qualifier (optional)</label>
                                <input
                                    id="grant-note"
                                    type="text"
                                    value={grantNote}
                                    onChange={(e) => setGrantNote(e.target.value)}
                                    placeholder="Week 1, Tied, Staker…"
                                    style={INPUT_STYLE}
                                />
                            </div>
                            <div>
                                <label htmlFor="grant-date" style={LABEL_STYLE}>Award date</label>
                                <input
                                    id="grant-date"
                                    type="date"
                                    value={grantDate}
                                    onChange={(e) => setGrantDate(e.target.value)}
                                    style={INPUT_STYLE}
                                />
                            </div>
                            <div>
                                <label htmlFor="grant-work-title" style={LABEL_STYLE}>Winning piece title (optional)</label>
                                <input
                                    id="grant-work-title"
                                    type="text"
                                    value={grantWorkTitle}
                                    onChange={(e) => setGrantWorkTitle(e.target.value)}
                                    placeholder="Untitled #42"
                                    style={INPUT_STYLE}
                                />
                            </div>
                            <div>
                                <label htmlFor="grant-work-url" style={LABEL_STYLE}>Winning piece URL (optional)</label>
                                <input
                                    id="grant-work-url"
                                    type="url"
                                    value={grantWorkUrl}
                                    onChange={(e) => setGrantWorkUrl(e.target.value)}
                                    placeholder="https://aleatory.art/..."
                                    style={INPUT_STYLE}
                                />
                            </div>
                        </div>
                        <div>
                            <button
                                type="submit"
                                disabled={busy || !grantSlug || !grantRecipient.trim()}
                                style={{
                                    ...BTN_STYLE,
                                    background: "var(--accent)",
                                    color: "var(--accent-fg)",
                                    borderColor: "var(--accent)",
                                }}
                            >
                                Grant badge
                            </button>
                        </div>
                    </form>

                    {/* Awards list */}
                    <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>
                        <div style={{ display: "flex", gap: "0.75rem", flexWrap: "wrap", alignItems: "center" }}>
                            <input
                                type="search"
                                value={awardQuery}
                                onChange={(e) => setAwardQuery(e.target.value)}
                                placeholder="Filter awards by wallet, badge, note…"
                                style={{ ...INPUT_STYLE, maxWidth: "22rem" }}
                            />
                            <label style={{ display: "inline-flex", alignItems: "center", gap: "0.4rem", fontSize: "0.72rem", color: "var(--fg-3)", cursor: "pointer" }}>
                                <input
                                    type="checkbox"
                                    checked={showRevoked}
                                    onChange={(e) => setShowRevoked(e.target.checked)}
                                />
                                Show revoked
                            </label>
                        </div>

                        {filteredAwards.length === 0 ? (
                            <p style={{ color: "var(--fg-3)", fontSize: "0.78rem" }}>No matching awards.</p>
                        ) : (
                            filteredAwards.map((a) => {
                                const isRevoked = Boolean(a.revokedAt);
                                const workHref = sanitizeSafeHttpUrl(a.workUrl);
                                return (
                                    <div
                                        key={a.id}
                                        style={{
                                            background: "var(--bg-2)",
                                            border: "1px solid var(--border)",
                                            borderLeft: `3px solid ${isRevoked ? "var(--err)" : a.accentColor}`,
                                            borderRadius: "4px",
                                            padding: "0.85rem",
                                            opacity: isRevoked ? 0.72 : 1,
                                            display: "flex",
                                            flexDirection: "column",
                                            gap: "0.55rem",
                                        }}
                                    >
                                        <div style={{ display: "flex", alignItems: "flex-start", gap: "0.7rem", flexWrap: "wrap" }}>
                                            <BadgeEmblem icon={a.icon} color={a.accentColor} artworkUrl={a.artworkUrl} size={28} />
                                            <div style={{ flex: "1 1 240px", minWidth: 0 }}>
                                                <div style={{ fontSize: "0.8rem", fontWeight: 700, display: "flex", alignItems: "center", gap: "0.45rem", flexWrap: "wrap" }}>
                                                    <span>{a.name}</span>
                                                    {a.note && (
                                                        <span style={{ fontSize: "0.62rem", color: a.accentColor }}>
                                                            [{a.note}]
                                                        </span>
                                                    )}
                                                    <span
                                                        style={{
                                                            fontSize: "0.58rem",
                                                            padding: "0.1rem 0.4rem",
                                                            border: `1px solid ${isRevoked ? "var(--err)" : "var(--ok)"}`,
                                                            color: isRevoked ? "var(--err)" : "var(--ok)",
                                                            borderRadius: "3px",
                                                        }}
                                                    >
                                                        {isRevoked ? "REVOKED" : "ACTIVE"}
                                                    </span>
                                                </div>
                                                <div style={{ fontSize: "0.68rem", color: "var(--fg-3)", marginTop: "0.2rem", wordBreak: "break-all" }}>
                                                    {a.walletAddress} · {a.awardedAt.slice(0, 10)}
                                                    {a.revokeReason ? ` · reason: ${a.revokeReason}` : ""}
                                                </div>
                                                {workHref && (
                                                    <a
                                                        href={workHref}
                                                        target="_blank"
                                                        rel="noopener noreferrer"
                                                        style={{
                                                            display: "inline-flex",
                                                            alignItems: "center",
                                                            gap: "0.25rem",
                                                            fontSize: "0.65rem",
                                                            color: "var(--info)",
                                                            marginTop: "0.2rem",
                                                        }}
                                                    >
                                                        {a.workTitle || workHref}
                                                        <ExternalLink size={11} />
                                                    </a>
                                                )}
                                            </div>
                                            <div style={{ display: "flex", gap: "0.4rem", flexWrap: "wrap" }}>
                                                <button type="button" style={BTN_STYLE} onClick={() => startEditAward(a)}>
                                                    Edit
                                                </button>
                                                {isRevoked ? (
                                                    <button
                                                        type="button"
                                                        style={{ ...BTN_STYLE, borderColor: "var(--ok)", color: "var(--ok)" }}
                                                        disabled={busy}
                                                        onClick={() => handleRestore(a.id)}
                                                    >
                                                        Restore
                                                    </button>
                                                ) : (
                                                    <button
                                                        type="button"
                                                        style={{ ...BTN_STYLE, borderColor: "var(--warn)", color: "var(--warn)" }}
                                                        onClick={() => {
                                                            setRevokingId(revokingId === a.id ? null : a.id);
                                                            setRevokeReason("");
                                                        }}
                                                    >
                                                        Revoke
                                                    </button>
                                                )}
                                                <button
                                                    type="button"
                                                    style={{ ...BTN_STYLE, borderColor: "var(--err)", color: "var(--err)" }}
                                                    disabled={busy}
                                                    onClick={() => handleDeleteAward(a.id)}
                                                    title="Delete award permanently"
                                                >
                                                    <Trash2 size={12} />
                                                </button>
                                            </div>
                                        </div>

                                        {revokingId === a.id && (
                                            <div style={{ display: "flex", gap: "0.45rem", flexWrap: "wrap", paddingTop: "0.4rem", borderTop: "1px solid var(--border)" }}>
                                                <input
                                                    type="text"
                                                    value={revokeReason}
                                                    onChange={(e) => setRevokeReason(e.target.value)}
                                                    placeholder="Reason (optional — e.g. left bakery, duplicate entry)"
                                                    style={{ ...INPUT_STYLE, flex: "1 1 220px" }}
                                                />
                                                <button
                                                    type="button"
                                                    disabled={busy}
                                                    onClick={() => handleRevoke(a.id)}
                                                    style={{ ...BTN_STYLE, borderColor: "var(--err)", color: "var(--err)" }}
                                                >
                                                    Confirm revoke
                                                </button>
                                                <button type="button" style={BTN_STYLE} onClick={() => setRevokingId(null)}>
                                                    Cancel
                                                </button>
                                            </div>
                                        )}
                                    </div>
                                );
                            })
                        )}
                    </div>
                </div>
            )}

            {/* ── EDIT AWARD MODAL ───────────────────────────────────── */}
            {editingAward && (
                <div
                    role="dialog"
                    aria-modal="true"
                    onClick={() => setEditingAward(null)}
                    style={{
                        position: "fixed",
                        inset: 0,
                        zIndex: 200,
                        background: "rgba(0,0,0,0.72)",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        padding: "1rem",
                    }}
                >
                    <form
                        onSubmit={saveEditAward}
                        onClick={(e) => e.stopPropagation()}
                        onKeyDown={(e) => e.stopPropagation()}
                        style={{
                            width: "100%",
                            maxWidth: "480px",
                            background: "var(--bg-2)",
                            border: "1px solid var(--border-2)",
                            borderRadius: "6px",
                            padding: "1.2rem",
                            display: "grid",
                            gap: "0.75rem",
                        }}
                    >
                        <h3 style={{ margin: 0, fontSize: "0.88rem" }}>Edit Award</h3>
                        <div>
                            <label htmlFor="edit-award-slug" style={LABEL_STYLE}>Badge</label>
                            <select
                                id="edit-award-slug"
                                value={editAwardForm.badgeSlug}
                                onChange={(e) => setEditAwardForm((f) => ({ ...f, badgeSlug: e.target.value }))}
                                style={INPUT_STYLE}
                            >
                                {data.definitions.map((d) => (
                                    <option key={d.slug} value={d.slug}>{d.name}</option>
                                ))}
                            </select>
                        </div>
                        <div>
                            <label htmlFor="edit-award-wallet" style={LABEL_STYLE}>Wallet address</label>
                            <input
                                id="edit-award-wallet"
                                type="text"
                                value={editAwardForm.walletAddress}
                                onChange={(e) => setEditAwardForm((f) => ({ ...f, walletAddress: e.target.value }))}
                                style={INPUT_STYLE}
                                required
                            />
                        </div>
                        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0.6rem" }}>
                            <div>
                                <label htmlFor="edit-award-date" style={LABEL_STYLE}>Award date</label>
                                <input
                                    id="edit-award-date"
                                    type="date"
                                    value={editAwardForm.awardedAt}
                                    onChange={(e) => setEditAwardForm((f) => ({ ...f, awardedAt: e.target.value }))}
                                    style={INPUT_STYLE}
                                />
                            </div>
                            <div>
                                <label htmlFor="edit-award-note" style={LABEL_STYLE}>Note</label>
                                <input
                                    id="edit-award-note"
                                    type="text"
                                    value={editAwardForm.note}
                                    onChange={(e) => setEditAwardForm((f) => ({ ...f, note: e.target.value }))}
                                    style={INPUT_STYLE}
                                />
                            </div>
                        </div>
                        <div>
                            <label htmlFor="edit-award-work-title" style={LABEL_STYLE}>Winning piece title</label>
                            <input
                                id="edit-award-work-title"
                                type="text"
                                value={editAwardForm.workTitle}
                                onChange={(e) => setEditAwardForm((f) => ({ ...f, workTitle: e.target.value }))}
                                style={INPUT_STYLE}
                            />
                        </div>
                        <div>
                            <label htmlFor="edit-award-work-url" style={LABEL_STYLE}>Winning piece URL</label>
                            <input
                                id="edit-award-work-url"
                                type="url"
                                value={editAwardForm.workUrl}
                                onChange={(e) => setEditAwardForm((f) => ({ ...f, workUrl: e.target.value }))}
                                style={INPUT_STYLE}
                            />
                        </div>
                        <div style={{ display: "flex", gap: "0.5rem", justifyContent: "flex-end" }}>
                            <button type="button" style={BTN_STYLE} onClick={() => setEditingAward(null)}>Cancel</button>
                            <button
                                type="submit"
                                disabled={busy}
                                style={{ ...BTN_STYLE, background: "var(--accent)", color: "var(--accent-fg)", borderColor: "var(--accent)" }}
                            >
                                Save
                            </button>
                        </div>
                    </form>
                </div>
            )}

            {/* ── BADGE TYPES TAB ────────────────────────────────────── */}
            {tab === "definitions" && (
                <div style={{ display: "flex", flexDirection: "column", gap: "1.75rem" }}>
                    <form
                        onSubmit={handleSaveDef}
                        style={{
                            background: "var(--bg-2)",
                            border: "1px solid var(--border)",
                            borderRadius: "4px",
                            padding: "1.1rem",
                            display: "grid",
                            gap: "0.85rem",
                        }}
                    >
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "0.5rem" }}>
                            <h2 style={{ fontSize: "0.78rem", color: "var(--accent)", margin: 0, letterSpacing: "0.08em" }}>
                                {editingDefSlug ? `// EDIT ${editingDefSlug}` : "// NEW BADGE TYPE"}
                            </h2>
                            <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
                                <BadgeEmblem icon={defForm.icon} color={defForm.accentColor} size={28} />
                                {editingDefSlug && (
                                    <button type="button" style={BTN_STYLE} onClick={resetDefForm}>Cancel edit</button>
                                )}
                            </div>
                        </div>
                        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "0.75rem" }}>
                            <div>
                                <label htmlFor="def-slug" style={LABEL_STYLE}>Slug</label>
                                <input
                                    id="def-slug"
                                    type="text"
                                    value={defForm.slug}
                                    disabled={Boolean(editingDefSlug)}
                                    onChange={(e) => setDefForm((f) => ({ ...f, slug: e.target.value }))}
                                    placeholder="bakery-staker"
                                    style={INPUT_STYLE}
                                    required
                                />
                            </div>
                            <div>
                                <label htmlFor="def-name" style={LABEL_STYLE}>Full name</label>
                                <input
                                    id="def-name"
                                    type="text"
                                    value={defForm.name}
                                    onChange={(e) => setDefForm((f) => ({ ...f, name: e.target.value }))}
                                    placeholder="hack.tez Bakery Staker"
                                    style={INPUT_STYLE}
                                    required
                                />
                            </div>
                            <div>
                                <label htmlFor="def-short" style={LABEL_STYLE}>Short pill label</label>
                                <input
                                    id="def-short"
                                    type="text"
                                    value={defForm.shortName}
                                    onChange={(e) => setDefForm((f) => ({ ...f, shortName: e.target.value }))}
                                    placeholder="Staker"
                                    style={INPUT_STYLE}
                                    required
                                />
                            </div>
                            <div>
                                <label htmlFor="def-event-name" style={LABEL_STYLE}>Event / group (optional)</label>
                                <input
                                    id="def-event-name"
                                    type="text"
                                    value={defForm.eventName}
                                    onChange={(e) => setDefForm((f) => ({ ...f, eventName: e.target.value }))}
                                    placeholder="Genuary 2027"
                                    style={INPUT_STYLE}
                                />
                            </div>
                            <div>
                                <label htmlFor="def-event-slug" style={LABEL_STYLE}>Event slug (optional)</label>
                                <input
                                    id="def-event-slug"
                                    type="text"
                                    value={defForm.eventSlug}
                                    onChange={(e) => setDefForm((f) => ({ ...f, eventSlug: e.target.value }))}
                                    placeholder="genuary-2027"
                                    style={INPUT_STYLE}
                                />
                            </div>
                            <div>
                                <label htmlFor="def-issuer" style={LABEL_STYLE}>Issuer</label>
                                <input
                                    id="def-issuer"
                                    type="text"
                                    value={defForm.issuer}
                                    onChange={(e) => setDefForm((f) => ({ ...f, issuer: e.target.value }))}
                                    style={INPUT_STYLE}
                                />
                            </div>
                            <div>
                                <label htmlFor="def-issuer-url" style={LABEL_STYLE}>Issuer URL (optional)</label>
                                <input
                                    id="def-issuer-url"
                                    type="url"
                                    value={defForm.issuerUrl}
                                    onChange={(e) => setDefForm((f) => ({ ...f, issuerUrl: e.target.value }))}
                                    placeholder="https://aleatory.art"
                                    style={INPUT_STYLE}
                                />
                            </div>
                            <div>
                                <label htmlFor="def-icon" style={LABEL_STYLE}>Built-in emblem</label>
                                <select
                                    id="def-icon"
                                    value={defForm.icon}
                                    onChange={(e) => setDefForm((f) => ({ ...f, icon: e.target.value as BadgeIconId }))}
                                    style={INPUT_STYLE}
                                >
                                    {BADGE_ICONS.map((icon) => (
                                        <option key={icon} value={icon}>{icon}</option>
                                    ))}
                                </select>
                            </div>
                            <div>
                                <label htmlFor="def-color" style={LABEL_STYLE}>Accent color</label>
                                <div style={{ display: "flex", gap: "0.4rem" }}>
                                    <input
                                        type="color"
                                        aria-label="Pick accent color"
                                        value={/^#[0-9a-fA-F]{6}$/.test(defForm.accentColor) ? defForm.accentColor : "#00ffc8"}
                                        onChange={(e) => setDefForm((f) => ({ ...f, accentColor: e.target.value }))}
                                        style={{ width: "2.4rem", height: "2rem", border: "1px solid var(--border)", background: "var(--bg)", cursor: "pointer" }}
                                    />
                                    <input
                                        id="def-color"
                                        type="text"
                                        value={defForm.accentColor}
                                        onChange={(e) => setDefForm((f) => ({ ...f, accentColor: e.target.value }))}
                                        style={INPUT_STYLE}
                                    />
                                </div>
                            </div>
                            <div>
                                <label htmlFor="def-sort" style={LABEL_STYLE}>Sort order</label>
                                <input
                                    id="def-sort"
                                    type="number"
                                    value={defForm.sortOrder}
                                    onChange={(e) => setDefForm((f) => ({ ...f, sortOrder: e.target.value }))}
                                    style={INPUT_STYLE}
                                />
                            </div>
                        </div>
                        <div>
                            <label htmlFor="def-desc" style={LABEL_STYLE}>Description</label>
                            <textarea
                                id="def-desc"
                                rows={2}
                                value={defForm.description}
                                onChange={(e) => setDefForm((f) => ({ ...f, description: e.target.value }))}
                                style={INPUT_STYLE}
                            />
                        </div>
                        <div>
                            <button
                                type="submit"
                                disabled={busy}
                                style={{ ...BTN_STYLE, background: "var(--accent)", color: "var(--accent-fg)", borderColor: "var(--accent)" }}
                            >
                                {editingDefSlug ? "Save changes" : "Create badge type"}
                            </button>
                        </div>
                    </form>

                    <div style={{ display: "grid", gap: "0.65rem" }}>
                        {data.definitions.map((d) => {
                            const count = awardCounts.get(d.slug) ?? 0;
                            return (
                                <div
                                    key={d.slug}
                                    style={{
                                        background: "var(--bg-2)",
                                        border: "1px solid var(--border)",
                                        borderLeft: `3px solid ${d.accentColor}`,
                                        borderRadius: "4px",
                                        padding: "0.85rem",
                                        display: "flex",
                                        alignItems: "center",
                                        gap: "0.75rem",
                                        flexWrap: "wrap",
                                    }}
                                >
                                    <BadgeEmblem icon={d.icon} color={d.accentColor} artworkUrl={d.artworkUrl} size={36} />
                                    <div style={{ flex: "1 1 240px", minWidth: 0 }}>
                                        <div style={{ fontSize: "0.82rem", fontWeight: 700 }}>{d.name}</div>
                                        <div style={{ fontSize: "0.65rem", color: "var(--fg-3)", marginTop: "0.15rem" }}>
                                            {d.slug} · pill: "{d.shortName}"
                                            {d.eventName ? ` · ${d.eventName}` : ""} · {count} award{count === 1 ? "" : "s"}
                                        </div>
                                    </div>
                                    <div style={{ display: "flex", gap: "0.4rem", flexWrap: "wrap", alignItems: "center" }}>
                                        <button type="button" style={BTN_STYLE} onClick={() => startEditDef(d)}>Edit</button>
                                        <label style={{ ...BTN_STYLE, cursor: "pointer" }}>
                                            <Upload size={12} /> Art
                                            <input
                                                type="file"
                                                accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
                                                style={{ display: "none" }}
                                                onChange={(e) => {
                                                    const f = e.target.files?.[0];
                                                    if (f) void handleUploadArtwork(d.slug, f);
                                                    e.target.value = "";
                                                }}
                                            />
                                        </label>
                                        {d.artworkKey && (
                                            <button type="button" style={BTN_STYLE} onClick={() => handleClearArtwork(d.slug)}>
                                                Reset art
                                            </button>
                                        )}
                                        <button
                                            type="button"
                                            style={{
                                                ...BTN_STYLE,
                                                borderColor: count > 0 ? "var(--border)" : "var(--err)",
                                                color: count > 0 ? "var(--fg-3)" : "var(--err)",
                                                opacity: count > 0 ? 0.5 : 1,
                                            }}
                                            disabled={busy || count > 0}
                                            title={count > 0 ? "Delete all awards first" : "Delete badge type"}
                                            onClick={() => handleDeleteDef(d.slug)}
                                        >
                                            <Trash2 size={12} />
                                        </button>
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                </div>
            )}

            {/* ── AUDIT TAB ──────────────────────────────────────────── */}
            {tab === "audit" && (
                <div style={{ display: "grid", gap: "0.5rem" }}>
                    {data.audit.length === 0 ? (
                        <p style={{ color: "var(--fg-3)", fontSize: "0.78rem" }}>No audit events yet.</p>
                    ) : (
                        data.audit.map((entry) => (
                            <div
                                key={entry.id}
                                style={{
                                    background: "var(--bg-2)",
                                    border: "1px solid var(--border)",
                                    borderRadius: "4px",
                                    padding: "0.6rem 0.75rem",
                                    fontSize: "0.68rem",
                                    display: "grid",
                                    gap: "0.25rem",
                                }}
                            >
                                <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap", alignItems: "center" }}>
                                    <span style={{ color: "var(--accent)", fontWeight: 700 }}>{entry.action}</span>
                                    <span style={{ color: "var(--fg-2)" }}>{entry.target}</span>
                                    <span style={{ color: "var(--fg-3)" }}>by {entry.actor}</span>
                                    <span style={{ color: "var(--fg-3)", marginLeft: "auto" }}>
                                        {entry.createdAt.replace("T", " ").slice(0, 19)}Z
                                    </span>
                                </div>
                                {entry.details != null && (
                                    <pre
                                        style={{
                                            margin: 0,
                                            color: "var(--fg-3)",
                                            fontSize: "0.62rem",
                                            whiteSpace: "pre-wrap",
                                            wordBreak: "break-word",
                                        }}
                                    >
                                        {JSON.stringify(entry.details)}
                                    </pre>
                                )}
                            </div>
                        ))
                    )}
                </div>
            )}

            <div style={{ marginTop: "2rem", fontSize: "0.68rem", color: "var(--fg-3)" }}>
                <Link to="/hackers" style={{ color: "var(--fg-3)" }}>← Back to Hackers</Link>
            </div>
        </div>
    );
}
