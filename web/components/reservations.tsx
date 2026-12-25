"use client";

import Link from "next/link";
import type { Offer } from "../lib/api.ts";
import { usdc } from "../lib/format.ts";
import { useApi, useBalances } from "./hooks.ts";
import { OfferList } from "./offer-list.tsx";
import { useApp } from "./provider.tsx";
import { Loading, PageHead, Problem, Section, SignedIn } from "./ui.tsx";

export function Reservations() {
  return (
    <>
      <PageHead title="My rentals"><p>Pay the rental before the start time to keep your reservation.</p></PageHead>
      <div className="band"><SignedIn why="Sign in to see the GPU time you reserved."><Mine /></SignedIn></div>
    </>
  );
}

const TEST_AMOUNT = 100_000_000n;

function Mine() {
  const { data, error } = useApi<{ reservations: Offer[] }>("/v1/reservations", true);
  const balances = useBalances();
  const { mintTestUsdc, busy, config } = useApp();
  return (
    <>
      <Payouts />
      <Section title="Reservations">
        <Problem error={error} />
        {!data ? !error && <Loading what="your reservations" />
          : data.reservations.length ? <OfferList offers={data.reservations} />
          : <div className="empty"><p>You have not reserved anything yet.</p><Link className="button" href="/">Browse the market</Link></div>}
      </Section>
      <Section title="Test funds" note={`Test USDC is free and has no value. You also need a little test ETH on ${config.name}, from a faucet, for network fees.`}>
        <div className="row">
          <p>You have <b>{balances.data ? usdc(balances.data.usdc) : "…"} test USDC</b>.</p>
          <button className="button plain" disabled={busy} onClick={() => void mintTestUsdc(TEST_AMOUNT)}>Get 100 test USDC</button>
        </div>
      </Section>
    </>
  );
}

/** Payouts normally arrive by themselves. This only shows when one could not be sent. */
export function Payouts() {
  const { data } = useApi<{ pendingWithdrawal: string }>("/v1/account", true);
  const { transact, busy } = useApp();
  if (!data || data.pendingWithdrawal === "0") return null;
  return (
    <div className="callout">
      <p><b>{usdc(data.pendingWithdrawal)} USDC</b> is waiting for you because an automatic payout did not go through.</p>
      <button className="button" disabled={busy} onClick={() => void transact("Withdraw payouts", "/v1/withdrawals", {}, { call: "withdraw", args: [] })}>Withdraw</button>
    </div>
  );
}
