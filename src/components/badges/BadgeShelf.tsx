import { ExternalLink, X } from "lucide-react";
import { useEffect, useState } from "react";
import { sanitizeSafeHttpUrl, type BadgeAward } from "../../types/badges";
import { BadgeEmblem } from "./BadgeEmblem";

function formatBadgeDate(iso: string): string {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
    return d.toISOString().slice(0, 10);
}

interface BadgeShelfProps {
    badges: BadgeAward[];
}

export function BadgeShelf({ badges }: BadgeShelfProps) {
    const [selected, setSelected] = useState<BadgeAward | null>(null);

    useEffect(() => {
        if (!selected) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "Escape") setSelected(null);
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [selected]);

    if (badges.length === 0) return null;

    return (
        <section style={{ marginBottom: "1.75rem" }} aria-label="Badges">
            <h2
                style={{
                    fontFamily: "var(--font-mono)",
                    fontSize: "0.75rem",
                    color: "var(--fg-3)",
                    letterSpacing: "0.1em",
                    textTransform: "uppercase",
                    marginBottom: "0.6rem",
                }}
            >
                {"// BADGES"}
            </h2>
            <div
                style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))",
                    gap: "0.65rem",
                }}
            >
                {badges.map((badge) => {
                    const workHref = sanitizeSafeHttpUrl(badge.workUrl);
                    const metaLine = [
                        badge.eventName?.toUpperCase() || null,
                        badge.note?.toUpperCase() || null,
                    ]
                        .filter(Boolean)
                        .join(" · ");

                    return (
                        <div
                            key={badge.id}
                            style={{
                                background: "var(--bg-2)",
                                border: "1px solid var(--border)",
                                borderLeft: `3px solid ${badge.accentColor}`,
                                borderRadius: "4px",
                                padding: "0.7rem 0.8rem",
                                display: "flex",
                                flexDirection: "column",
                                gap: "0.4rem",
                            }}
                        >
                            <button
                                type="button"
                                onClick={() => setSelected(badge)}
                                style={{
                                    background: "none",
                                    border: "none",
                                    padding: 0,
                                    textAlign: "left",
                                    cursor: "pointer",
                                    display: "flex",
                                    alignItems: "flex-start",
                                    gap: "0.65rem",
                                    width: "100%",
                                    color: "var(--fg)",
                                    fontFamily: "var(--font)",
                                }}
                            >
                                <div style={{ paddingTop: "0.1rem" }}>
                                    <BadgeEmblem
                                        icon={badge.icon}
                                        color={badge.accentColor}
                                        artworkUrl={badge.artworkUrl}
                                        size={30}
                                    />
                                </div>
                                <div style={{ minWidth: 0, flex: 1 }}>
                                    <div
                                        style={{
                                            fontSize: "0.78rem",
                                            fontWeight: 700,
                                            lineHeight: 1.3,
                                            color: "var(--fg)",
                                        }}
                                    >
                                        {badge.name}
                                    </div>
                                    <div
                                        style={{
                                            fontSize: "0.62rem",
                                            color: badge.accentColor,
                                            letterSpacing: "0.06em",
                                            marginTop: "0.2rem",
                                            display: "flex",
                                            flexWrap: "wrap",
                                            gap: "0.35rem",
                                            alignItems: "center",
                                        }}
                                    >
                                        {metaLine && <span>{metaLine}</span>}
                                        <span style={{ color: "var(--fg-3)" }}>
                                            {metaLine ? "· " : ""}
                                            {formatBadgeDate(badge.awardedAt)}
                                        </span>
                                    </div>
                                </div>
                            </button>

                            {workHref && (
                                <a
                                    href={workHref}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    style={{
                                        display: "inline-flex",
                                        alignItems: "center",
                                        gap: "0.3rem",
                                        fontSize: "0.65rem",
                                        color: "var(--fg-2)",
                                        textDecoration: "underline",
                                        textUnderlineOffset: "2px",
                                        alignSelf: "flex-start",
                                        marginLeft: "calc(30px + 0.65rem)",
                                    }}
                                >
                                    {badge.workTitle || "View piece"}
                                    <ExternalLink size={11} aria-hidden="true" />
                                </a>
                            )}
                        </div>
                    );
                })}
            </div>

            {selected && (
                <div
                    role="dialog"
                    aria-modal="true"
                    aria-labelledby="badge-detail-title"
                    onClick={() => setSelected(null)}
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
                    <div
                        onClick={(e) => e.stopPropagation()}
                        onKeyDown={(e) => e.stopPropagation()}
                        style={{
                            width: "100%",
                            maxWidth: "420px",
                            background: "var(--bg-2)",
                            border: "1px solid var(--border-2)",
                            borderTop: `3px solid ${selected.accentColor}`,
                            borderRadius: "6px",
                            padding: "1.25rem",
                            display: "flex",
                            flexDirection: "column",
                            gap: "0.85rem",
                        }}
                    >
                        <div style={{ display: "flex", alignItems: "flex-start", gap: "0.8rem" }}>
                            <BadgeEmblem
                                icon={selected.icon}
                                color={selected.accentColor}
                                artworkUrl={selected.artworkUrl}
                                size={44}
                            />
                            <div style={{ minWidth: 0, flex: 1 }}>
                                <h3
                                    id="badge-detail-title"
                                    style={{ fontSize: "0.95rem", margin: 0, color: "var(--fg)" }}
                                >
                                    {selected.name}
                                </h3>
                                <div
                                    style={{
                                        fontSize: "0.65rem",
                                        color: selected.accentColor,
                                        letterSpacing: "0.06em",
                                        textTransform: "uppercase",
                                        marginTop: "0.25rem",
                                    }}
                                >
                                    {[selected.eventName, selected.note].filter(Boolean).join(" · ") || "BADGE"}
                                </div>
                            </div>
                            <button
                                type="button"
                                onClick={() => setSelected(null)}
                                aria-label="Close badge details"
                                style={{
                                    background: "none",
                                    border: "1px solid var(--border)",
                                    borderRadius: "4px",
                                    color: "var(--fg-3)",
                                    cursor: "pointer",
                                    padding: "0.25rem",
                                    display: "inline-flex",
                                }}
                            >
                                <X size={14} />
                            </button>
                        </div>

                        {selected.description && (
                            <p style={{ fontSize: "0.78rem", color: "var(--fg-2)", lineHeight: 1.55, margin: 0 }}>
                                {selected.description}
                            </p>
                        )}

                        <div
                            style={{
                                borderTop: "1px solid var(--border)",
                                paddingTop: "0.7rem",
                                display: "grid",
                                gap: "0.35rem",
                                fontSize: "0.7rem",
                                color: "var(--fg-3)",
                            }}
                        >
                            <div>
                                Awarded:{" "}
                                <span style={{ color: "var(--fg)" }}>
                                    {formatBadgeDate(selected.awardedAt)}
                                </span>
                            </div>
                            <div>
                                Issuer:{" "}
                                {sanitizeSafeHttpUrl(selected.issuerUrl) ? (
                                    <a
                                        href={sanitizeSafeHttpUrl(selected.issuerUrl) ?? undefined}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        style={{ color: "var(--accent)", textDecoration: "underline" }}
                                    >
                                        {selected.issuer}
                                    </a>
                                ) : (
                                    <span style={{ color: "var(--fg)" }}>{selected.issuer}</span>
                                )}
                            </div>
                        </div>

                        {sanitizeSafeHttpUrl(selected.workUrl) && (
                            <a
                                href={sanitizeSafeHttpUrl(selected.workUrl) ?? undefined}
                                target="_blank"
                                rel="noopener noreferrer"
                                style={{
                                    display: "inline-flex",
                                    alignItems: "center",
                                    justifyContent: "center",
                                    gap: "0.4rem",
                                    border: `1px solid ${selected.accentColor}`,
                                    background: `${selected.accentColor}1a`,
                                    color: selected.accentColor,
                                    borderRadius: "4px",
                                    padding: "0.55rem 0.85rem",
                                    fontSize: "0.72rem",
                                    letterSpacing: "0.06em",
                                    textTransform: "uppercase",
                                    textDecoration: "none",
                                }}
                            >
                                {selected.workTitle || "View winning piece"}
                                <ExternalLink size={13} aria-hidden="true" />
                            </a>
                        )}
                    </div>
                </div>
            )}
        </section>
    );
}
