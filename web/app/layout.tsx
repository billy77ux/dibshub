import type { Metadata, Viewport } from "next";
import { Inter, Inter_Tight } from "next/font/google";
import { connection } from "next/server";
import type { ReactNode } from "react";
import { Activity } from "../components/activity.tsx";
import { Header } from "../components/header.tsx";
import { AppProvider } from "../components/provider.tsx";
import { loadConfig } from "../lib/config.ts";
import "./globals.css";

const body = Inter({ subsets: ["latin"], variable: "--font-body" });
const display = Inter_Tight({ subsets: ["latin"], weight: ["600", "700"], variable: "--font-display" });

export const metadata: Metadata = {
  title: { default: "DibsHub", template: "%s · DibsHub" },
  description: "Reserve idle GPU time ahead for a small fee. Test network only.",
};
export const viewport: Viewport = { width: "device-width", initialScale: 1, colorScheme: "light dark" };

export default async function Layout({ children }: { children: ReactNode }) {
  await connection(); // rendered per request, which the security policy's nonce needs
  return (
    <html lang="en" className={`${body.variable} ${display.variable}`}>
      <body>
        <AppProvider config={loadConfig()}>
          <Header />
          <main>{children}</main>
          <footer className="band foot">
            <p>DibsHub runs on Base Sepolia, a test network. Its test USDC has no value. Do not send real funds.</p>
          </footer>
          <Activity />
        </AppProvider>
      </body>
    </html>
  );
}
