import { useState } from "react";
import {
    getBadgeEmblemInnerSvg,
    type BadgeIconId,
} from "../../types/badges";

interface BadgeEmblemProps {
    icon: BadgeIconId;
    color?: string;
    artworkUrl?: string | null;
    size?: number;
    label?: string;
}

/**
 * Renders custom uploaded badge artwork (when present and non-default .svg)
 * with automatic fallback to the crisp inline geometric SVG emblem.
 */
export function BadgeEmblem({
    icon,
    color = "#00ffc8",
    artworkUrl,
    size = 24,
    label,
}: BadgeEmblemProps) {
    const [imgFailed, setImgFailed] = useState(false);
    const useCustomImage = Boolean(
        artworkUrl && !artworkUrl.endsWith(".svg") && !imgFailed,
    );

    if (useCustomImage && artworkUrl) {
        return (
            <img
                src={artworkUrl}
                alt={label ?? ""}
                width={size}
                height={size}
                onError={() => setImgFailed(true)}
                style={{
                    width: size,
                    height: size,
                    objectFit: "contain",
                    flexShrink: 0,
                    display: "block",
                }}
            />
        );
    }

    return (
        <svg
            width={size}
            height={size}
            viewBox="0 0 24 24"
            fill="none"
            role={label ? "img" : undefined}
            aria-label={label || undefined}
            aria-hidden={label ? undefined : true}
            style={{ flexShrink: 0, display: "block" }}
            // biome-ignore lint/security/noDangerouslySetInnerHtml: static internal SVG shapes with validated hex color
            dangerouslySetInnerHTML={{
                __html: getBadgeEmblemInnerSvg(icon, color),
            }}
        />
    );
}
