import { readFileSync } from "node:fs";
import { getAddress, isAddress } from "viem";
import { z } from "zod";

const blankIsUnset = (v: unknown) => (typeof v === "string" ? v.trim() || undefined : v);
const text = z.preprocess(blankIsUnset, z.string());
const withDefault = (value: string) => z.preprocess(blankIsUnset, z.string().default(value));
const whole = (value: number, min: number, max: number) =>
  z.preprocess(blankIsUnset, z.coerce.number().int().min(min).max(max).default(value));

const isLocal = (url: URL) => ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);

const schema = z.object({
  MODE: z.preprocess(blankIsUnset, z.enum(["simulation", "gpu"]).default("simulation")),
  API_URL: withDefault("https://api-production-087a674f.up.railway.app")
    .refine((v) => URL.canParse(v) && (new URL(v).protocol === "https:" || isLocal(new URL(v))), "must be an https URL")
    .transform((v) => new URL(v).origin),
  API_KEY: z.string().regex(/^dibs_key_[\w-]{43}$/, "must be a DibsHub API key"),
  OPERATOR_ADDRESS: text.pipe(z.string().refine((v) => isAddress(v), "must be an address").transform((v) => getAddress(v))),
  GPU_ID: text.pipe(z.string().regex(/^0x[0-9a-fA-F]{64}$/, "must be the gpuId from POST /v1/gpus").toLowerCase()),
  DATA_DIR: withDefault("data"),
  BIND_HOST: withDefault("127.0.0.1"),
  PUBLIC_HOST: withDefault("127.0.0.1"),
  SSH_PORT: whole(2222, 1, 65_535),
  ACCESS_PORT: whole(8787, 1, 65_535),
  PCI_ADDRESS: z.preprocess(blankIsUnset, z.string().regex(/^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.0$/, "must look like 0000:01:00.0").optional()),
  BASE_IMAGE: withDefault("/var/lib/dibshub/base.qcow2").refine((v) => /^\/[\w./-]+$/.test(v), "must be a plain absolute path"),
  VM_CPUS: whole(8, 1, 512),
  VM_MEMORY_GB: whole(32, 4, 4096),
  VM_DISK_GB: whole(200, 20, 65_536),
}).refine((c) => c.MODE !== "gpu" || c.PCI_ADDRESS, { path: ["PCI_ADDRESS"], message: "is required when MODE=gpu" });

export type Config = z.output<typeof schema>;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const file = env.DIBSHUB_API_KEY_FILE?.trim();
  const result = schema.safeParse({ ...env, API_KEY: (file ? readFileSync(file, "utf8") : env.DIBSHUB_API_KEY ?? "").trim() });
  if (!result.success) {
    // Names and rules only, never values: one of these is a secret.
    const name = (path: PropertyKey[]) => path.join(".").replace("API_KEY", "DIBSHUB_API_KEY");
    throw new Error(`Invalid settings:\n${result.error.issues.map((i) => `${name(i.path)}: ${i.message}`).join("\n")}`);
  }
  return result.data;
}

/** Writes timestamped lines, and removes the API key should it ever turn up in one. */
export const createLog = (secret: string, write: (line: string) => void = console.log) =>
  (message: string) => write(`${new Date().toISOString()} ${secret ? message.replaceAll(secret, "[API key]") : message}`);
export type Log = (message: string) => void;
