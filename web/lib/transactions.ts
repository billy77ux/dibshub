import { decodeErrorResult, decodeFunctionData, isAddressEqual, type Address, type Hex } from "viem";
import { hubAbi, usdcAbi } from "./abi.ts";
import type { AppConfig } from "./config.ts";

export interface UnsignedTx {
  description: string;
  chainId: number;
  to: Address;
  data: Hex;
  value: string;
}

/** What the person clicked, in the contract's terms. */
export interface Expected {
  call: string;
  args: readonly unknown[];
  /** The most USDC this action may take, exactly as shown on screen. */
  pay?: bigint;
}

const same = (a: readonly unknown[], b: readonly unknown[]) =>
  a.length === b.length && a.every((v, i) => String(v).toLowerCase() === String(b[i]).toLowerCase());

/**
 * Checks what the API prepared before any of it reaches the wallet: it must be the call the person asked for, on the
 * pinned contract, and may only be preceded by an approval of the amount on screen. A faulty or hacked API then cannot
 * swap in another transaction.
 */
export function checkTransactions(txs: UnsignedTx[], expected: Expected, config: Pick<AppConfig, "chainId" | "hub" | "usdc">): void {
  const refuse = (why: string): never => {
    throw new Error(`Stopped before opening your wallet: ${why}.`);
  };
  if (!Array.isArray(txs) || txs.length < 1 || txs.length > 2) refuse("the API sent an unexpected number of transactions");
  for (const tx of txs) {
    if (tx.chainId !== config.chainId) refuse("the API prepared a transaction for another network");
    if (String(tx.value) !== "0") refuse("the API asked for ETH, which DibsHub never does");
  }
  const decode = (abi: typeof hubAbi | typeof usdcAbi, data: Hex) => {
    try {
      const { functionName, args } = decodeFunctionData({ abi, data });
      return { functionName: functionName as string, args: (args ?? []) as readonly unknown[] };
    } catch {
      return refuse("the API prepared a call this app does not know");
    }
  };

  const main = txs.at(-1)!;
  if (!isAddressEqual(main.to, config.hub)) refuse("the transaction is not for the DibsHub contract");
  const call = decode(hubAbi, main.data);
  if (call.functionName !== expected.call || !same(call.args, expected.args)) refuse("the transaction does not match what you clicked");

  if (txs.length === 2) {
    const approval = txs[0]!;
    if (!isAddressEqual(approval.to, config.usdc)) refuse("the payment approval is not for test USDC");
    const { functionName, args } = decode(usdcAbi, approval.data);
    if (functionName !== "approve" || expected.pay === undefined || !same(args, [config.hub, expected.pay])) {
      refuse("the payment approval does not match the amount shown");
    }
  }
}

const REASONS: Record<string, string> = {
  InvalidState: "The offer has changed. Refresh to see its current state.",
  WindowAlreadyStarted: "The start time has passed.",
  WindowNotStarted: "The start time has not been reached.",
  InvalidWindow: "The start must be in the future and before the end.",
  NotBuyer: "Only the buyer who reserved this offer can do this.",
  NotOperator: "Only this offer's operator can do this.",
  OperatorNotApproved: "This wallet is not an approved operator.",
  OwnableUnauthorizedAccount: "Only the contract owner can do this.",
  NothingToWithdraw: "There is nothing to withdraw.",
  DeliveryDeadlineNotPassed: "The delivery deadline has not passed yet.",
  ReportPeriodNotEnded: "The reporting period has not ended yet.",
  ERC20InsufficientBalance: "The wallet does not hold enough test USDC.",
  ERC20InsufficientAllowance: "The approved USDC amount is too small. If you lowered it in your wallet, try again with the amount shown.",
};

/** A readable reason for a contract error, or undefined when the data is not one of ours. */
export function contractReason(data: Hex | undefined): string | undefined {
  if (!data || data === "0x") return undefined;
  try {
    const { errorName } = decodeErrorResult({ abi: [...hubAbi, ...usdcAbi], data });
    return REASONS[errorName] ?? `The contract refused this (${errorName}).`;
  } catch {
    return undefined;
  }
}
