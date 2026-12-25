import { getAddress, isAddress, type Address } from "viem";
import { z } from "zod";

const blankIsUnset = (v: unknown) => (typeof v === "string" ? v.trim() || undefined : v);
const url = z.url({ protocol: /^https?$/ }).transform((v) => v.replace(/\/+$/, ""));
const address = z.string().refine((v) => isAddress(v), "must be an address").transform((v) => getAddress(v) as Address);
const optional = <T extends z.ZodType>(type: T) => z.preprocess(blankIsUnset, type.optional());

const schema = z.object({
  API_URL: z.preprocess(blankIsUnset, url.default("https://api-production-087a674f.up.railway.app")),
  RPC_URL: z.preprocess(blankIsUnset, url.default("https://sepolia.base.org")),
  CHAIN_ID: z.preprocess(blankIsUnset, z.coerce.number().int().positive().default(84532)),
  HUB_ADDRESS: z.preprocess(blankIsUnset, address.default("0xf96bf61D588C819334bf577372FB977793552BBc")),
  USDC_ADDRESS: z.preprocess(blankIsUnset, address.default("0x5924d25cAEA4b2eC50510110f39dc0b55C29ae69")),
  // Robinhood Chain testnet appears on the site once its API and contracts are set.
  ROBINHOOD_API_URL: optional(url),
  ROBINHOOD_RPC_URL: z.preprocess(blankIsUnset, url.default("https://rpc.testnet.chain.robinhood.com")),
  ROBINHOOD_HUB_ADDRESS: optional(address),
  ROBINHOOD_USDC_ADDRESS: optional(address),
}).refine((c) => new Set([c.ROBINHOOD_API_URL, c.ROBINHOOD_HUB_ADDRESS, c.ROBINHOOD_USDC_ADDRESS].map((v) => v === undefined)).size === 1, {
  message: "ROBINHOOD_API_URL, ROBINHOOD_HUB_ADDRESS and ROBINHOOD_USDC_ADDRESS must be set together",
});

export type NetworkKey = "base" | "robinhood";

/** One network and the marketplace on it. Everything here is sent to the browser. Never add a secret. */
export interface AppConfig {
  key: NetworkKey;
  name: string;
  explorer: string;
  apiUrl: string;
  rpcUrl: string;
  chainId: number;
  /** The contract and token the app will let a wallet pay. Pinned here, not taken from the API. */
  hub: Address;
  usdc: Address;
}

/** Every network the site offers, the default one first. Read on the server for each request, so a changed setting needs no code change. */
export function loadNetworks(env: Record<string, string | undefined> = process.env): AppConfig[] {
  const c = schema.parse(env);
  const networks: AppConfig[] = [{
    key: "base", name: "Base Sepolia", explorer: "https://sepolia.basescan.org",
    apiUrl: c.API_URL, rpcUrl: c.RPC_URL, chainId: c.CHAIN_ID, hub: c.HUB_ADDRESS, usdc: c.USDC_ADDRESS,
  }];
  if (c.ROBINHOOD_API_URL) {
    networks.push({
      key: "robinhood", name: "Robinhood Chain Testnet", explorer: "https://explorer.testnet.chain.robinhood.com",
      apiUrl: c.ROBINHOOD_API_URL, rpcUrl: c.ROBINHOOD_RPC_URL, chainId: 46630, hub: c.ROBINHOOD_HUB_ADDRESS!, usdc: c.ROBINHOOD_USDC_ADDRESS!,
    });
  }
  return networks;
}

export const NETWORK_COOKIE = "network";
export const NETWORK_HEADER = "x-dibshub-network";

/** Offer numbers start at 1 on every network, so the address of an offer names its network. Base keeps the short form. */
export const offerPath = (network: NetworkKey, offerId: string) => `/offers/${network === "base" ? "" : `${network}-`}${offerId}`;
export function parseOfferSlug(slug: string): { network: NetworkKey; offerId: string } | null {
  const [, network, offerId] = /^(?:(robinhood)-)?([1-9]\d{0,30})$/.exec(slug) ?? [];
  return offerId ? { network: (network ?? "base") as NetworkKey, offerId } : null;
}

/** The network a page is for: the one an offer's address names, or else the one the visitor chose last. */
export function pickNetwork(networks: AppConfig[], path: string, chosen: string | undefined): AppConfig {
  const slug = /^\/offers\/([^/]+)$/.exec(path)?.[1];
  const key = (slug && parseOfferSlug(slug)?.network) || chosen;
  return networks.find((n) => n.key === key) ?? networks[0]!;
}
