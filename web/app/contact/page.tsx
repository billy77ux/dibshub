import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { PageHead } from "../../components/ui.tsx";
import { loadOwner } from "../../lib/owner.ts";

export const metadata: Metadata = { title: "Contact", description: "How to reach the people who run DibsHub." };

export default function Page() {
  const { name, links } = loadOwner();
  if (!links.length) notFound();
  return (
    <>
      <PageHead title="Contact"><p>{name && `DibsHub is run by ${name}. `}Write about a rental, a problem with the site or a security issue.</p></PageHead>
      <div className="band two">
        <section className="section">
          <h2>Get in touch</h2>
          <dl className="facts">
            {links.map((l) => <div key={l.label} className="fact"><dt>{l.label}</dt><dd><a href={l.href} target="_blank" rel="noreferrer">{l.name}</a></dd></div>)}
          </dl>
          <p>For a rental, include the offer number and your wallet address. Both are already public on the test network.</p>
        </section>
        <section className="section">
          <h2>Stay safe</h2>
          <p>Never send your recovery phrase, private key or password. DibsHub does not need them and will not ask for them.</p>
          <p>Scammers copy names and pictures. Use only the accounts linked here, and be careful with anyone who messages you first.</p>
        </section>
      </div>
    </>
  );
}
