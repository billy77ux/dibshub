import type { Metadata } from "next";
import Link from "next/link";
import { PageHead } from "../../components/ui.tsx";
import { loadNetworks } from "../../lib/config.ts";
import { shortAddress } from "../../lib/format.ts";
import { loadOwner } from "../../lib/owner.ts";

export const metadata: Metadata = { title: "About", description: "What DibsHub is, who runs it and what it asks your wallet to do." };

export default function Page() {
  const { name, links } = loadOwner();
  const networks = loadNetworks();
  return (
    <>
      <PageHead title="About DibsHub">
        <p>DibsHub is a demo marketplace for reserving idle GPU time. It works only with test money.{name && ` It is run by ${name}.`}</p>
      </PageHead>
      <div className="band two">
        <section className="section">
          <h2>How it works</h2>
          <p>An approved operator offers one GPU for a fixed time and price, and locks a deposit. A buyer reserves it for a small fee, then pays the rental before the start time. A smart contract holds the money until the rental ends.</p>
          <ul className="plain-list">
            <li><b>The rental is completed</b><span className="note">The operator gets the rental, the fee and the deposit back.</span></li>
            <li><b>The GPU is not delivered in time</b><span className="note">The buyer gets everything back, plus the deposit.</span></li>
            <li><b>The GPU fails partway</b><span className="note">The buyer gets the fee back. The rental and deposit are split by the time that was delivered.</span></li>
            <li><b>The buyer reserves but does not pay the rental</b><span className="note">The operator keeps the fee and gets the deposit back.</span></li>
          </ul>
        </section>
        <section className="section">
          <h2>What your wallet is asked</h2>
          <ul className="plain-list">
            <li><b>To sign in</b><span className="note">A free message that proves the address is yours. It sends no transaction.</span></li>
            <li><b>To approve a payment</b><span className="note">Only the exact amount shown on screen, in test USDC, to the DibsHub contract.</span></li>
            <li><b>Never asked for</b><span className="note">Your recovery phrase, private key or password, or real funds.</span></li>
          </ul>
          <h2>Contracts</h2>
          {networks.map((n) => (
            <dl key={n.key} className="facts">
              <dt>Test network</dt><dd>{n.name}</dd>
              <dt>DibsHub</dt><dd><a href={`${n.explorer}/address/${n.hub}`} target="_blank" rel="noreferrer" title={n.hub}>{shortAddress(n.hub)}</a></dd>
              <dt>Test USDC</dt><dd><a href={`${n.explorer}/address/${n.usdc}`} target="_blank" rel="noreferrer" title={n.usdc}>{shortAddress(n.usdc)}</a></dd>
            </dl>
          ))}
          {networks.length > 1 && <p className="note">Each network has its own offers, test USDC and sign-in. DibsHub is an independent project, not a partner of any network it runs on.</p>}
          <p className="note">The contracts have not had an independent security audit.{links.length > 0 && <> Questions? <Link href="/contact">Contact us</Link>.</>}</p>
        </section>
      </div>
    </>
  );
}
