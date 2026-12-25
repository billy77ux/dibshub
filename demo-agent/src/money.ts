import { formatUnits, parseUnits } from "viem";

export const usdc = (amount: bigint) => `${formatUnits(amount, 6)} USDC`;

export const parseUsdc = (text: string): bigint | undefined =>
  /^\d{1,12}(\.\d{1,6})?$/.test(text) ? parseUnits(text, 6) : undefined;
