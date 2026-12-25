import { getAddress, isAddress, type Address } from "viem";
import { z } from "zod";

const blankIsUnset = (v: unknown) => (typeof v === "string" ? v.trim() || undefined : v);
const url = z.url({ protocol: /^https?$/ }).transform((v) => v.replace(/\/+$/, ""));
const address = z.string().refine((v) => isAddress(v), "must be an address").transform((v) => getAddress(v) as Address);

const schema = z.object({
  API_URL: z.preprocess(blankIsUnset, url.default("https://api-production-087a674f.up.railway.app")),
  RPC_URL: z.preprocess(blankIsUnset, url.default("https://sepolia.base.org")),
  CHAIN_ID: z.preprocess(blankIsUnset, z.coerce.number().int().positive().default(84532)),
  HUB_ADDRESS: z.preprocess(blankIsUnset, address.default("0xf96bf61D588C819334bf577372FB977793552BBc")),
  USDC_ADDRESS: z.preprocess(blankIsUnset, address.default("0x5924d25cAEA4b2eC50510110f39dc0b55C29ae69")),
});

/** Everything here is sent to the browser. Never add a secret. */
export interface AppConfig {
  apiUrl: string;
  rpcUrl: string;
  chainId: number;
  /** The contract and token the app will let a wallet pay. Pinned here, not taken from the API. */
  hub: Address;
  usdc: Address;
}

/** Read on the server for each request, so a changed setting needs a redeploy but no code change. */
export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const c = schema.parse(env);
  return { apiUrl: c.API_URL, rpcUrl: c.RPC_URL, chainId: c.CHAIN_ID, hub: c.HUB_ADDRESS, usdc: c.USDC_ADDRESS };
}

export const EXPLORER = "https://sepolia.basescan.org";
