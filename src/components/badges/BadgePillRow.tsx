import { formatBadgeChipLabel, type BadgeAward } from "../../types/badges";
import { BadgeEmblem } from "./BadgeEmblem";

interface BadgePillRowProps {
    badges: BadgeAward[];
    onBadgeClick?: (slug: string) => void;
    maxVisible?: number;
}

export function BadgePillRow({
    badges,
    onBadgeClick,
    maxVisible = 2,
}: BadgePillRowProps) {
    if (badges.length === 0) return null;

    const visible = badges.slice(0, maxVisible);
    const overflow = badges.length - visible.length;

    return (
        <div
            style={{
                display: "flex",
                flexWrap: "wrap",
                gap: "0.3rem",
                alignItems: "center",
            }}
        >
            {visible.map((badge) => {
                const label = formatBadgeChipLabel(badge);
                const title = [badge.name, badge.eventName, badge.note]
                    .filter(Boolean)
                    .join(" · ");
                const style: React.CSSProperties = {
                    position: "relative",
                    zIndex: 1,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "0.28rem",
                    fontFamily: "var(--font)",
                    fontSize: "0.56rem",
                    letterSpacing: "0.04em",
                    textTransform: "uppercase",
                    padding: "0.18rem 0.42rem",
                    color: badge.accentColor,
                    background: `${badge.accentColor}16`,
                    border: `1px solid ${badge.accentColor}88`,
                    borderRadius: "3px",
                    whiteSpace: "nowrap",
                    maxWidth: "100%",
                    lineHeight: 1.2,
                };

                if (onBadgeClick) {
                    return (
                        <button
                            key={badge.id}
                            type="button"
                            title={`Filter by ${title}`}
                            onClick={() => onBadgeClick(badge.badgeSlug)}
                            style={{ ...style, cursor: "pointer" }}
                        >
                            <BadgeEmblem
                                icon={badge.icon}
                                color={badge.accentColor}
                                artworkUrl={badge.artworkUrl}
                                size={12}
                            />
                            <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                                {label}
                            </span>
                        </button>
                    );
                }

                return (
                    <span key={badge.id} title={title} style={style}>
                        <BadgeEmblem
                            icon={badge.icon}
                            color={badge.accentColor}
                            artworkUrl={badge.artworkUrl}
                            size={12}
                        />
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                            {label}
                        </span>
                    </span>
                );
            })}
            {overflow > 0 && (
                <span
                    title={`${overflow} more badge${overflow === 1 ? "" : "s"}`}
                    style={{
                        fontFamily: "var(--font)",
                        fontSize: "0.56rem",
                        color: "var(--fg-3)",
                        letterSpacing: "0.04em",
                    }}
                >
                    +{overflow}
                </span>
            )}
        </div>
    );
}
