"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { formatEther } from "viem";
import type { NetworkKey } from "../lib/config.ts";
import { shortAddress, usdc } from "../lib/format.ts";
import { useBalances } from "./hooks.ts";
import { useApp } from "./provider.tsx";
import { AddressLink, openWallets } from "./ui.tsx";

export function Header() {
  const { address, session, isOwner, hubError, config, networks, switchNetwork, busy } = useApp();
  const path = usePathname();
  const links = [["/", "Market"], ["/reservations", "My rentals"], ["/operator", "Operator"], ...(isOwner ? [["/admin", "Admin"]] : [])] as [string, string][];
  return (
    <>
      <header className="band top">
        <Link href="/" className="brand">DibsHub</Link>
        <nav aria-label="Main">
          {links.map(([href, label]) => <Link key={href} href={href} aria-current={path === href ? "page" : undefined}>{label}</Link>)}
        </nav>
        {networks.length > 1
          ? <select className="network" aria-label="Network" value={config.key} disabled={busy} onChange={(e) => switchNetwork(e.target.value as NetworkKey)}>
              {networks.map((n) => <option key={n.key} value={n.key}>{n.name}</option>)}
            </select>
          : <span className="network">{config.name} test network</span>}
        <button className="button light" onClick={openWallets}>{address ? shortAddress(address) : "Connect wallet"}{address && !session && " · sign in"}</button>
      </header>
      {hubError && <p className="band alert" role="alert">{hubError}</p>}
      <WalletDialog />
    </>
  );
}

const close = () => (document.getElementById("wallets") as HTMLDialogElement).close();

function WalletDialog() {
  const { config, wallets, wallet, address, session, busy, connect, signIn, disconnect } = useApp();
  const balances = useBalances();
  return (
    <dialog id="wallets" aria-labelledby="wallets-title" onClick={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div className="dialog">
        <h2 id="wallets-title">{address ? "Your wallet" : "Connect a wallet"}</h2>
        {address ? (
          <>
            <dl className="facts">
              <dt>Wallet</dt><dd>{wallet?.name}</dd>
              <dt>Network</dt><dd>{config.name}</dd>
              <dt>Address</dt><dd><AddressLink address={address} /></dd>
              <dt>Test USDC</dt><dd>{balances.data ? usdc(balances.data.usdc) : "…"}</dd>
              <dt>Test ETH</dt><dd>{balances.data ? Number(formatEther(balances.data.eth)).toFixed(6) : "…"}</dd>
              <dt>Signed in</dt><dd>{session ? "Yes" : "No"}</dd>
            </dl>
            <p className="note">To use another account, switch it in your wallet.</p>
            <div className="row">
              {!session && <button className="button" disabled={busy} onClick={() => { close(); void signIn(); }}>Sign in</button>}
              <button className="button plain" disabled={busy} onClick={() => { close(); void disconnect(); }}>Disconnect</button>
              <button className="button plain" onClick={close}>Close</button>
            </div>
          </>
        ) : (
          <>
            {wallets.length === 0 && (
              <p>No wallet found. On a computer, install a wallet extension such as MetaMask or Coinbase Wallet and reload this page. On a phone, open this page inside your wallet app's browser.</p>
            )}
            <div className="stack-list">
              {wallets.map((w) => (
                <button key={w.id} className="wallet" disabled={busy} onClick={() => { close(); void connect(w); }}>
                  {w.icon ? <img src={w.icon} alt="" width={28} height={28} /> : <span className="dot" />}{w.name}
                </button>
              ))}
            </div>
            <p className="note">DibsHub never asks for your private key or recovery phrase. Use a wallet with test funds only.</p>
            <button className="button plain" onClick={close}>Close</button>
          </>
        )}
      </div>
    </dialog>
  );
}
