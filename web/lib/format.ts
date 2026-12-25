import { formatUnits, parseUnits } from "viem";

export const shortAddress = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** Exact, with thousands separators. Never rounds. */
export function usdc(amount: string | bigint): string {
  const [whole = "0", part] = formatUnits(BigInt(amount), 6).split(".");
  return whole.replace(/\B(?=(\d{3})+$)/g, ",") + (part ? `.${part.padEnd(2, "0")}` : "");
}

/** Reads a typed USDC amount without floating point. Returns null when it is not a positive amount of up to 6 decimals. */
export function parseUsdc(text: string): bigint | null {
  if (!/^\d{1,12}(\.\d{1,6})?$/.test(text.trim())) return null;
  const amount = parseUnits(text.trim(), 6);
  return amount > 0n ? amount : null;
}

const dayTime = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const full = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "short" });
/** The visitor's own time zone. */
export const when = (seconds: number) => dayTime.format(seconds * 1000);
export const whenFull = (seconds: number) => full.format(seconds * 1000);

export function duration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const units: [number, string][] = [[Math.floor(s / 86400), "d"], [Math.floor((s % 86400) / 3600), "h"], [Math.floor((s % 3600) / 60), "min"], [s % 60, "s"]];
  const from = units.findIndex(([n]) => n > 0);
  if (from < 0) return "0 s";
  return units.slice(from, from + 2).filter(([n]) => n > 0).map(([n, u]) => `${n} ${u}`).join(" ");
}

export const percent = (bps: number) => `${bps / 100}%`;
