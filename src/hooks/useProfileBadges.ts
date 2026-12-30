import { useEffect, useRef, useState } from "react";
import type { BadgeAward } from "../types/badges";

interface UseProfileBadgesResult {
    badges: BadgeAward[];
    isPrimary: boolean;
    loading: boolean;
}

/**
 * Fetches admin-assigned badges for a profile domain (primary domain only).
 * Never flashes loading state or wipes existing badges on background refresh.
 */
export function useProfileBadges(
    label: string,
    refreshKey = 0,
): UseProfileBadgesResult {
    const [badges, setBadges] = useState<BadgeAward[]>([]);
    const [isPrimary, setIsPrimary] = useState(false);
    const [loading, setLoading] = useState(true);
    const hasFetched = useRef(false);
    const prevLabel = useRef(label);

    if (prevLabel.current !== label) {
        prevLabel.current = label;
        hasFetched.current = false;
    }

    // biome-ignore lint/correctness/useExhaustiveDependencies: refreshKey is an intentional refetch trigger
    useEffect(() => {
        if (!label) {
            setBadges([]);
            setIsPrimary(false);
            setLoading(false);
            return;
        }
        let cancelled = false;
        if (!hasFetched.current) setLoading(true);

        fetch(`/api/v1/badges/domain/${encodeURIComponent(label)}`)
            .then((res) => (res.ok ? res.json() : null))
            .then((body: { data?: { badges?: BadgeAward[]; isPrimary?: boolean } } | null) => {
                if (cancelled) return;
                if (body?.data) {
                    setBadges(Array.isArray(body.data.badges) ? body.data.badges : []);
                    setIsPrimary(Boolean(body.data.isPrimary));
                }
                hasFetched.current = true;
                setLoading(false);
            })
            .catch(() => {
                if (!cancelled) {
                    hasFetched.current = true;
                    setLoading(false);
                }
            });

        return () => {
            cancelled = true;
        };
    }, [label, refreshKey]);

    return { badges, isPrimary, loading };
}
