import { getAddress, isAddress } from "viem";
import { z } from "zod";

const address = z.string().refine((v) => isAddress(v), "must be an address").transform((v) => getAddress(v));
/** Trims, because values piped into a CLI often end with a newline. Empty counts as unset. */
const blankIsUnset = (v: unknown) => (typeof v === "string" ? v.trim() || undefined : v);

const schema = z.object({
  DATABASE_URL: z.preprocess(blankIsUnset, z.string()),
  BASE_SEPOLIA_RPC_URL: z.preprocess(blankIsUnset, z.url().default("https://sepolia.base.org")),
  CHAIN_ID: z.coerce.number().int().default(84532),
  HUB_ADDRESS: z.preprocess(blankIsUnset, address.default("0xf96bf61D588C819334bf577372FB977793552BBc")),
  USDC_ADDRESS: z.preprocess(blankIsUnset, address.default("0x5924d25cAEA4b2eC50510110f39dc0b55C29ae69")),
  START_BLOCK: z.coerce.number().int().nonnegative().default(75986643),
  LOG_RANGE: z.coerce.number().int().min(100).default(200),
  CONFIRMATIONS: z.coerce.number().int().nonnegative().default(5),
  REPORTER_PRIVATE_KEY: z.preprocess(
    blankIsUnset,
    z.string().regex(/^0x[0-9a-fA-F]{64}$/, "must be 0x followed by 64 hex characters").optional(),
  ),
  PUBLIC_URL: z.preprocess(blankIsUnset, z.url().default("http://localhost:3000")),
  CORS_ORIGINS: z.string().default("").transform((v) => v.split(",").map((s) => s.trim()).filter(Boolean)),
  TRUST_PROXY: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  PORT: z.coerce.number().int().default(3000),
});

export type Config = z.output<typeof schema>;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const result = schema.safeParse(env);
  if (!result.success) {
    // Names and rules only, never values: some of these are secrets.
    const problems = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid environment variables:\n${problems.join("\n")}`);
  }
  return result.data;
}
