import {
    createContext,
    useContext,
    useState,
    useEffect,
    useCallback,
    useRef,
    type ReactNode,
} from "react";
import { useTezos } from "./TezosContext";
import { useSubdomains } from "../hooks/useSubdomains";
import type { HackProfile } from "../types/profile";

// ── Types ────────────────────────────────────────────────────────────

export type OnboardingStep =
    | "connect"
    | "claim"
    | "profile"
    | "complete"
    | "loading";

/** Numeric label for each actionable step (used in "STEP #" UI badges) */
export const STEP_NUMBER: Record<string, number> = {
    connect: 1,
    claim: 2,
    profile: 3,
};

interface OnboardingState {
    step: OnboardingStep;
    ready: boolean;
    dismiss: (step: OnboardingStep) => void;
    reset: () => void;
}

// ── Helpers ──────────────────────────────────────────────────────────

const isBrowser = typeof window !== "undefined";

function storageKey(address: string | null): string {
    return `hack-tez-onboarding-${address ?? "anon"}`;
}

function loadDismissed(address: string | null): Set<string> {
    if (!isBrowser) return new Set();
    try {
        const raw = localStorage.getItem(storageKey(address));
        if (!raw) return new Set();
        const arr: unknown = JSON.parse(raw);
        if (Array.isArray(arr)) return new Set(arr.filter((x) => typeof x === "string"));
    } catch { /* corrupted — start fresh */ }
    return new Set();
}

function saveDismissed(address: string | null, dismissed: Set<string>): void {
    if (!isBrowser) return;
    try {
        localStorage.setItem(storageKey(address), JSON.stringify([...dismissed]));
    } catch { /* quota or private-mode — ignore */ }
}

function hasProfileData(profile: HackProfile): boolean {
    return !!(
        profile.bio ||
        profile.status ||
        profile.skills?.length ||
        profile.projects?.length ||
        profile.location ||
        profile.github ||
        profile.twitter ||
        profile.website
    );
}

function deriveStep(
    address: string | null,
    subdomainsLoaded: boolean,
    subdomains: Array<{ profile: HackProfile }>,
    primary: { profile: HackProfile } | null,
    dismissed: Set<string>,
): OnboardingStep {
    // Guard: don't show anything until data is ready
    if (address && !subdomainsLoaded) return "loading";

    if (!address) {
        return dismissed.has("connect") ? "complete" : "connect";
    }

    const hasDomain = subdomains.length > 0;
    if (!hasDomain) {
        return dismissed.has("claim") ? "complete" : "claim";
    }

    // Prompt against the domain they actually use, not an arbitrary one.
    if (!hasProfileData((primary ?? subdomains[0]).profile)) {
        return dismissed.has("profile") ? "complete" : "profile";
    }

    return "complete";
}

// ── Context ──────────────────────────────────────────────────────────

const OnboardingContext = createContext<OnboardingState | null>(null);

export function OnboardingProvider({ children }: { children: ReactNode }) {
    const { address } = useTezos();
    const { subdomains, primary, loading: subdomainsLoading } = useSubdomains(address);
    const hasFetched = useRef(false);

    // Track whether initial subdomain fetch has completed
    const subdomainsLoaded = !address || (!subdomainsLoading && hasFetched.current);
    useEffect(() => {
        if (!subdomainsLoading && address) hasFetched.current = true;
    }, [subdomainsLoading, address]);
    // biome-ignore lint/correctness/useExhaustiveDependencies: address is the trigger for resetting the fetch guard when the wallet changes
    useEffect(() => { hasFetched.current = false; }, [address]);

    // Per-wallet dismissed steps
    const [dismissed, setDismissed] = useState<Set<string>>(() => loadDismissed(address));
    useEffect(() => { setDismissed(loadDismissed(address)); }, [address]);

    const step = deriveStep(address, subdomainsLoaded, subdomains, primary, dismissed);
    const ready = step !== "loading";

    const dismiss = useCallback((s: OnboardingStep) => {
        setDismissed((prev) => {
            const next = new Set(prev);
            next.add(s);
            saveDismissed(address, next);
            return next;
        });
    }, [address]);

    const reset = useCallback(() => {
        setDismissed(new Set());
        saveDismissed(address, new Set());
    }, [address]);

    return (
        <OnboardingContext.Provider value={{ step, ready, dismiss, reset }}>
            {children}
        </OnboardingContext.Provider>
    );
}

export function useOnboarding(): OnboardingState {
    const ctx = useContext(OnboardingContext);
    if (!ctx) throw new Error("useOnboarding must be used within OnboardingProvider");
    return ctx;
}
