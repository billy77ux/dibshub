"use client";

import { useState, type ReactNode } from "react";
import { shortAddress } from "../lib/format.ts";
import type { Status } from "../lib/rules.ts";
import { useApp } from "./provider.tsx";

export function PageHead({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="band head"><h1>{title}</h1>{children}</div>;
}

export function Section({ title, note, children }: { title: string; note?: ReactNode; children: ReactNode }) {
  return <section className="section"><h2>{title}</h2>{note && <p className="note">{note}</p>}{children}</section>;
}

export const Badge = ({ status }: { status: Pick<Status, "label" | "tone"> }) => <span className={`badge ${status.tone}`}>{status.label}</span>;

export function Problem({ error }: { error: Error | string | null }) {
  return error ? <p className="problem" role="alert">{typeof error === "string" ? error : error.message}</p> : null;
}

export const Loading = ({ what }: { what: string }) => <p className="note" role="status">Loading {what}…</p>;

export function AddressLink({ address, you }: { address: string; you?: boolean }) {
  const { config } = useApp();
  return <a href={`${config.explorer}/address/${address}`} target="_blank" rel="noreferrer" title={address}>{shortAddress(address)}{you && " (you)"}</a>;
}
export function TxLink({ hash, children }: { hash: string; children?: ReactNode }) {
  const { config } = useApp();
  return <a href={`${config.explorer}/tx/${hash}`} target="_blank" rel="noreferrer">{children ?? shortAddress(hash)}</a>;
}

/** Shows its content once the visitor has connected a wallet and signed in. */
export function SignedIn({ why, children }: { why: string; children: ReactNode }) {
  const { address, session, signIn, busy } = useApp();
  if (session) return children;
  return (
    <div className="empty">
      <p>{why}</p>
      {address
        ? <button className="button" disabled={busy} onClick={() => void signIn()}>Sign in with your wallet</button>
        : <button className="button" onClick={openWallets}>Connect wallet</button>}
    </div>
  );
}

export const openWallets = () => (document.getElementById("wallets") as HTMLDialogElement | null)?.showModal();

export function Command({ label, text }: { label: string; text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => navigator.clipboard.writeText(text).then(() => {
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }, () => {});
  return (
    <div className="command">
      <pre tabIndex={0} aria-label={label}>{text}</pre>
      <button className="button small" onClick={copy}>{copied ? "Copied" : "Copy"}</button>
    </div>
  );
}
