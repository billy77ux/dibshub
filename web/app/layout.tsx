import type { Metadata, Viewport } from "next";
import { Inter, Inter_Tight } from "next/font/google";
import Link from "next/link";
import { headers } from "next/headers";
import type { ReactNode } from "react";
import { Activity } from "../components/activity.tsx";
import { Header } from "../components/header.tsx";
import { AppProvider } from "../components/provider.tsx";
import { loadNetworks, NETWORK_HEADER } from "../lib/config.ts";
import { loadOwner } from "../lib/owner.ts";
import "./globals.css";

const body = Inter({ subsets: ["latin"], variable: "--font-body" });
const display = Inter_Tight({ subsets: ["latin"], weight: ["600", "700"], variable: "--font-display" });

export const metadata: Metadata = {
  title: { default: "DibsHub", template: "%s · DibsHub" },
  description: "Reserve idle GPU time ahead for a small fee. Test network only.",
};
export const viewport: Viewport = { width: "device-width", initialScale: 1, colorScheme: "light dark" };

export default async function Layout({ children }: { children: ReactNode }) {
  // Reading a header also makes every page render per request, which the security policy's nonce needs.
  const chosen = (await headers()).get(NETWORK_HEADER);
  const networks = loadNetworks();
  const config = networks.find((n) => n.key === chosen) ?? networks[0]!;
  return (
    <html lang="en" className={`${body.variable} ${display.variable}`}>
      <body>
        <AppProvider config={config} networks={networks.map(({ key, name }) => ({ key, name }))}>
          <Header />
          <main>{children}</main>
          <footer className="band foot">
            <p>DibsHub runs on test networks only: {networks.map((n) => n.name).join(" and ")}. Its test USDC has no value. Do not send real funds.</p>
            <nav className="links" aria-label="Site"><Link href="/about">About</Link>{loadOwner().links.length > 0 && <Link href="/contact">Contact</Link>}</nav>
          </footer>
          <Activity />
        </AppProvider>
      </body>
    </html>
  );
}
