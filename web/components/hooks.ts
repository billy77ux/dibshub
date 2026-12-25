"use client";

import { useEffect, useRef, useState } from "react";
import type { Offer, OfferPage } from "../lib/api.ts";
import { usdcAbi } from "../lib/abi.ts";
import { useApp } from "./provider.tsx";

interface Query<T> { data: T | null; error: (Error & { code?: string }) | null; loading: boolean }

/** Runs `load` now, after every action and every 20 seconds while the page is visible. Pass a null key to wait. */
export function usePolling<T>(key: string | null, load: () => Promise<T>): Query<T> {
  const { version } = useApp();
  const [state, setState] = useState<Query<T> & { key: string | null }>({ key: null, data: null, error: null, loading: true });
  const latest = useRef(load);
  latest.current = load;
  useEffect(() => {
    if (key === null) return;
    let live = true;
    const refresh = () => latest.current().then(
      (data) => { if (live) setState({ key, data, error: null, loading: false }); },
      (error) => { if (live) setState((s) => ({ key, data: s.key === key ? s.data : null, error, loading: false })); },
    );
    void refresh();
    const timer = setInterval(() => { if (!document.hidden) void refresh(); }, 20_000);
    return () => { live = false; clearInterval(timer); };
  }, [key, version]);
  // Never shows one wallet's data under another.
  return key !== null && state.key === key ? state : { data: null, error: null, loading: true };
}

export function useApi<T>(path: string | null, signedIn = false): Query<T> {
  const { api, session } = useApp();
  const token = signedIn ? session?.token : undefined;
  const key = path === null || (signedIn && !token) ? null : `${token ?? ""} ${path}`;
  return usePolling(key, () => api<T>(path!, { token }));
}

/** Every page of an offer list. */
export function useOffers(query: string | null): Query<Offer[]> {
  const { api } = useApp();
  return usePolling(query, async () => {
    const all: Offer[] = [];
    for (let after = "0", pages = 0; pages < 10; pages++) {
      const page = await api<OfferPage>(`/v1/offers?limit=100&after=${after}${query}`);
      all.push(...page.offers);
      if (!page.next) break;
      after = page.next;
    }
    return all;
  });
}

export function useBalances(): Query<{ eth: bigint; usdc: bigint }> {
  const { client, config, address } = useApp();
  return usePolling(address && `balances ${address}`, async () => {
    const [eth, usdc] = await Promise.all([
      client.getBalance({ address: address! }),
      client.readContract({ address: config.usdc, abi: usdcAbi, functionName: "balanceOf", args: [address!] }),
    ]);
    return { eth, usdc };
  });
}

/** Unix seconds, updated every second. Null until the page runs in the browser. */
export function useNow(): number | null {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    const tick = () => setNow(Math.floor(Date.now() / 1000));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, []);
  return now;
}
