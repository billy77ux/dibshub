"use client";

import { useState, type FormEvent } from "react";
import { getAddress, isAddress } from "viem";
import type { Operator, ReporterStatus } from "../lib/api.ts";
import { percent } from "../lib/format.ts";
import { useApi, useOffers } from "./hooks.ts";
import { OfferList } from "./offer-list.tsx";
import { useApp } from "./provider.tsx";
import { AddressLink, Badge, Loading, PageHead, Problem, Section, SignedIn, TxLink } from "./ui.tsx";

export function AdminPage() {
  const { hub, isOwner, address } = useApp();
  return (
    <>
      <PageHead title="Admin"><p>Approve operators and watch the marketplace. Only the contract owner's wallet can use this page.</p></PageHead>
      <div className="band">
        <SignedIn why="Sign in with the owner's wallet.">
          {!hub ? <Loading what="the contract settings" />
            : isOwner ? <Dashboard />
            : <div className="empty"><p>The connected wallet is not the contract owner. Switch to the owner's account, <AddressLink address={hub.owner} />, in your wallet.</p><p className="note">Connected: {address}</p></div>}
        </SignedIn>
      </div>
    </>
  );
}

function Dashboard() {
  const offers = useOffers("&reservable=false");
  return (
    <>
      <Operators />
      <div className="two even"><Reporter /><Deposit /></div>
      <Section title="All offers">
        <Problem error={offers.error} />
        {!offers.data ? !offers.error && <Loading what="offers" />
          : offers.data.length ? <OfferList offers={[...offers.data].reverse()} />
          : <div className="empty"><p>No offers yet.</p></div>}
      </Section>
    </>
  );
}

const TONES = { pending: "wait", approved: "good", rejected: "bad", revoked: "bad" } as const;
const LABELS = { pending: "Waiting", approved: "Approved", rejected: "Rejected", revoked: "Revoked" } as const;

function Operators() {
  const { data, error } = useApi<{ operators: Operator[] }>("/v1/admin/operators", true);
  const { transact, submit, busy } = useApp();
  const [rejecting, setRejecting] = useState<string | null>(null);
  const [direct, setDirect] = useState("");
  const setApproval = (address: string, approved: boolean) =>
    transact(approved ? "Approve operator" : "Revoke operator", `/v1/admin/operators/${address}/${approved ? "approve" : "revoke"}`, {}, { call: "setOperatorApproval", args: [address, approved] });
  const reject = async (e: FormEvent<HTMLFormElement>, address: string) => {
    e.preventDefault();
    const reason = String(new FormData(e.currentTarget).get("reason")).trim();
    if (await submit("Reject application", `/v1/admin/operators/${address}/reject`, { reason })) setRejecting(null);
  };
  const operators = [...(data?.operators ?? [])].sort((a, b) => Number(b.status === "pending") - Number(a.status === "pending"));
  return (
    <Section title="Operators" note="Revoking stops new offers only. Existing offers continue and pay out as normal.">
      <Problem error={error} />
      {!data ? !error && <Loading what="operators" /> : operators.length === 0 ? <div className="empty"><p>No applications yet.</p></div> : (
        <ul className="operators">
          {operators.map((o) => (
            <li key={o.address}>
              <div>
                <b>{o.name ?? "Added without an application"}</b> <Badge status={{ label: LABELS[o.status], tone: TONES[o.status] }} />
                <small><AddressLink address={o.address} />{o.contact && `, ${o.contact}`}</small>
                {o.details && <p>{o.details}</p>}
                {o.status === "rejected" && o.rejectReason && <p className="note">Reason given: {o.rejectReason}</p>}
              </div>
              <div className="row">
                {o.status !== "approved" && <button className="button" disabled={busy} onClick={() => void setApproval(o.address, true)}>Approve</button>}
                {o.status === "pending" && <button className="button plain" onClick={() => setRejecting(rejecting === o.address ? null : o.address)}>Reject</button>}
                {o.status === "approved" && <button className="button plain" disabled={busy} onClick={() => void setApproval(o.address, false)}>Revoke</button>}
              </div>
              {rejecting === o.address && (
                <form onSubmit={(e) => void reject(e, o.address)}>
                  <label>Reason, shown to the applicant<input id="reject-reason" name="reason" required maxLength={500} /></label>
                  <button className="button" disabled={busy}>Reject application</button>
                </form>
              )}
            </li>
          ))}
        </ul>
      )}
      <details>
        <summary>Approve a wallet that has not applied</summary>
        <form className="narrow" onSubmit={(e) => { e.preventDefault(); if (isAddress(direct.trim())) void setApproval(getAddress(direct.trim()), true); }}>
          <label>Wallet address<input id="direct-address" value={direct} onChange={(e) => setDirect(e.target.value)} placeholder="0x…" spellCheck={false} /></label>
          <button className="button" disabled={busy || !isAddress(direct.trim())}>Approve wallet</button>
        </form>
      </details>
    </Section>
  );
}

const ACTIONS: Record<string, string> = { confirmDelivery: "Confirm delivery", reportFailure: "Report failure", settleCompleted: "Settle as completed" };

function Reporter() {
  const { data, error } = useApi<ReporterStatus>("/v1/admin/reporter", true);
  const { hub, transact, busy } = useApp();
  const [next, setNext] = useState("");
  const valid = isAddress(next.trim()) && getAddress(next.trim()) !== hub?.owner;
  return (
    <Section title="Reporter wallet" note="Confirms deliveries and results on the network. Its key stays on the API server.">
      <Problem error={error} />
      {data && (
        <>
          <p><Badge status={data.ready ? { label: "Ready", tone: "good" } : { label: "Not ready", tone: "bad" }} /> {data.address ? <AddressLink address={data.address} /> : "No wallet is set up on the API."}</p>
          {!data.ready && <Problem error={data.reason ?? null} />}
          {data.jobs.length > 0 && (
            <ul className="plain-list">
              {data.jobs.slice(0, 8).map((j) => (
                <li key={j.jobId}><b>{ACTIONS[j.action] ?? j.action}</b><small>Offer {j.offerId}, {j.status}{j.txHash && <>, <TxLink hash={j.txHash}>transaction</TxLink></>}</small>{j.error && <small>{j.error}</small>}</li>
              ))}
            </ul>
          )}
        </>
      )}
      <details>
        <summary>Change the reporter</summary>
        <form onSubmit={(e) => { e.preventDefault(); const a = getAddress(next.trim()); void transact("Change the reporter", "/v1/admin/reporter", { address: a }, { call: "setReporter", args: [a] }); }}>
          <p className="note">Deliveries cannot be confirmed until the API server also holds the new wallet's key. Do not use the owner's wallet.</p>
          <label>New reporter address<input id="reporter-address" value={next} onChange={(e) => setNext(e.target.value)} placeholder="0x…" spellCheck={false} /></label>
          <button className="button" disabled={busy || !valid}>Change reporter</button>
        </form>
      </details>
    </Section>
  );
}

function Deposit() {
  const { hub, transact, busy } = useApp();
  const [value, setValue] = useState("");
  const bps = /^\d{1,3}(\.\d{1,2})?$/.test(value.trim()) ? Math.round(Number(value) * 100) : -1;
  const valid = bps >= 0 && bps <= 10_000 && bps !== hub?.depositBps;
  return (
    <Section title="Operator deposit" note="Applies to new offers only. Existing offers keep the deposit they were created with.">
      <p className="figure">{hub && percent(hub.depositBps)}<small>of the rental price</small></p>
      <form onSubmit={(e) => { e.preventDefault(); void transact("Change the deposit", "/v1/admin/deposit-bps", { depositBps: bps }, { call: "setDepositBps", args: [bps] }); }}>
        <label>New deposit, in percent<input id="deposit" inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} placeholder="20" /></label>
        <button className="button" disabled={busy || !valid}>Change deposit</button>
      </form>
    </Section>
  );
}
