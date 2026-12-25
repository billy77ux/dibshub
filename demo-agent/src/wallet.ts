import { setTimeout as sleep } from "node:timers/promises";
import {
  createPublicClient, createWalletClient, decodeFunctionData, defineChain, formatEther, http, isAddressEqual, parseAbi, parseEther,
  type Address, type Hex, type PrivateKeyAccount,
} from "viem";
import type { UnsignedTx } from "./api.ts";
import type { Config } from "./config.ts";
import { usdc as show } from "./money.ts";

export const hubAbi = parseAbi([
  "struct Offer { address operator; uint64 startTime; uint16 depositBps; uint8 state; uint8 outcome; address buyer; uint64 endTime; bytes32 gpuId; uint256 rentalPrice; uint256 reservationFee; uint256 deposit; }",
  "function token() view returns (address)",
  "function offerCount() view returns (uint256)",
  "function getOffer(uint256 offerId) view returns (Offer)",
  "function getOffers(uint256 fromId, uint256 limit) view returns (Offer[])",
  "function reserve(uint256 offerId)",
  "function redeem(uint256 offerId)",
  "function settleNotDelivered(uint256 offerId)",
  "error InvalidState(uint256 offerId, uint8 current)",
  "error WindowAlreadyStarted(uint256 startTime)",
  "error DeliveryDeadlineNotPassed(uint256 deadline)",
]);
/** The only token functions the agent knows. There is no `transfer` or `mint`. */
export const usdcAbi = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address owner) view returns (uint256)",
]);

const STATES = ["None", "Open", "Reserved", "Redeemed", "Active", "Settled", "Cancelled"] as const;
const OUTCOMES = ["None", "NotRedeemed", "NotDelivered", "FailedMidJob", "Completed"] as const;

export interface ChainOffer {
  offerId: string;
  operator: Address;
  buyer: Address;
  state: (typeof STATES)[number];
  outcome: (typeof OUTCOMES)[number];
  startTime: number;
  endTime: number;
  rentalPrice: bigint;
  reservationFee: bigint;
}
export type Action = "reserve" | "redeem" | "settleNotDelivered";

/** The most ETH one transaction may cost. On Base Sepolia they cost around a millionth. */
export const MAX_GAS_COST = parseEther("0.0005");

/** The agent refused to sign. Trying again does not help. */
export class RefusedError extends Error {}

/**
 * Checks what the API prepared before the wallet signs it: exactly this action on the pinned contract, at most preceded
 * by an approval of exactly the amount to pay. A faulty or hacked API cannot make the agent sign anything else.
 */
export function checkTransactions(
  txs: UnsignedTx[], action: Action, offerId: string, pay: bigint, config: Pick<Config, "CHAIN_ID" | "HUB_ADDRESS" | "USDC_ADDRESS">,
): void {
  const refuse = (why: string): never => {
    throw new RefusedError(`Refused to sign: ${why}`);
  };
  const decode = (abi: typeof hubAbi | typeof usdcAbi, data: Hex): { functionName: string; args: readonly unknown[] } => {
    try {
      const { functionName, args } = decodeFunctionData({ abi, data });
      return { functionName, args: args ?? [] };
    } catch {
      return refuse("the API prepared a call the agent does not know");
    }
  };
  if (txs.length < 1 || txs.length > 2) refuse("the API prepared an unexpected number of transactions");
  for (const tx of txs) {
    if (tx.chainId !== config.CHAIN_ID) refuse("a transaction is for another network");
    if (tx.value !== "0") refuse("a transaction sends ETH");
  }
  const main = txs.at(-1)!;
  const call = decode(hubAbi, main.data);
  if (!isAddressEqual(main.to, config.HUB_ADDRESS)) refuse("the transaction is not for the DibsHub contract");
  if (call.functionName !== action || call.args.length !== 1 || String(call.args[0]) !== offerId) refuse(`the transaction is not "${action}" for offer ${offerId}`);
  if (txs.length === 2) {
    const approval = txs[0]!;
    const { functionName, args } = decode(usdcAbi, approval.data);
    if (!isAddressEqual(approval.to, config.USDC_ADDRESS) || functionName !== "approve") refuse("the first transaction is not a USDC approval");
    if (pay === 0n || !isAddressEqual(args[0] as Address, config.HUB_ADDRESS) || args[1] !== pay) refuse(`the approval is not for exactly ${show(pay)} to DibsHub`);
  }
}

export type Wallet = ReturnType<typeof createWallet>;

export function createWallet(config: Config, account: PrivateKeyAccount, timing = { poll: 2_000, retries: 5 }) {
  const chain = defineChain({
    id: config.CHAIN_ID, name: "test network", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [config.RPC_URL] } },
  });
  const transport = http(config.RPC_URL, { timeout: 10_000, retryCount: 3 });
  const client = createPublicClient({ chain, transport, pollingInterval: timing.poll, cacheTime: 0 });
  const signer = createWalletClient({ account, chain, transport });
  const hub = { address: config.HUB_ADDRESS, abi: hubAbi } as const;
  const token = { address: config.USDC_ADDRESS, abi: usdcAbi } as const;

  const toOffer = (id: bigint, o: any): ChainOffer => ({
    offerId: String(id), operator: o.operator, buyer: o.buyer, state: STATES[o.state]!, outcome: OUTCOMES[o.outcome]!,
    startTime: Number(o.startTime), endTime: Number(o.endTime), rentalPrice: o.rentalPrice, reservationFee: o.reservationFee,
  });

  async function send(tx: UnsignedTx): Promise<Hex> {
    // The public network has several servers, and one may not know the previous transaction yet.
    let gas: bigint | undefined;
    for (let attempt = 1; gas === undefined; attempt++) {
      try {
        gas = await client.estimateGas({ account, to: tx.to, data: tx.data });
      } catch (err: any) {
        if (attempt >= timing.retries) throw new Error(`The network refused "${tx.description}": ${err.shortMessage ?? err.message}`);
        await sleep(timing.poll);
      }
    }
    gas = (gas * 12n) / 10n;
    const fees = await client.estimateFeesPerGas();
    if (gas * fees.maxFeePerGas > MAX_GAS_COST) throw new Error(`Network fees are too high now: up to ${formatEther(gas * fees.maxFeePerGas)} ETH`);
    const hash = await signer.sendTransaction({ to: tx.to, data: tx.data, value: 0n, gas, ...fees });
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: 90_000 });
    if (receipt.status !== "success") throw new Error(`Transaction ${hash} was reverted by the contract`);
    return hash;
  }

  return {
    address: account.address,
    signMessage: (message: string) => account.signMessage({ message }),

    async assertDeployment(): Promise<void> {
      const id = await client.getChainId();
      if (id !== config.CHAIN_ID) throw new Error(`RPC_URL is on chain ${id}, expected ${config.CHAIN_ID}`);
      if (!isAddressEqual(await client.readContract({ ...hub, functionName: "token" }), config.USDC_ADDRESS)) throw new Error("HUB_ADDRESS does not use USDC_ADDRESS");
    },
    /** The time the contract sees. */
    now: async () => Number((await client.getBlock({ blockTag: "latest" })).timestamp),
    usdc: () => client.readContract({ ...token, functionName: "balanceOf", args: [account.address] }),
    eth: () => client.getBalance({ address: account.address }),
    offer: async (id: string) => toOffer(BigInt(id), await client.readContract({ ...hub, functionName: "getOffer", args: [BigInt(id)] })),
    /** Every offer on the contract. This is what the budget is counted from. */
    async allOffers(): Promise<ChainOffer[]> {
      const count = await client.readContract({ ...hub, functionName: "offerCount" });
      const offers: ChainOffer[] = [];
      for (let from = 1n; from <= count; from += 200n) {
        const page = await client.readContract({ ...hub, functionName: "getOffers", args: [from, 200n] });
        offers.push(...page.map((o, i) => toOffer(from + BigInt(i), o)));
      }
      return offers;
    },
    /** Checks and then signs what the API prepared. Nothing else in the agent can send a transaction. */
    async execute(txs: UnsignedTx[], action: Action, offerId: string, pay: bigint): Promise<Hex[]> {
      checkTransactions(txs, action, offerId, pay, config);
      const hashes: Hex[] = [];
      for (const tx of txs) hashes.push(await send(tx));
      return hashes;
    },
  };
}
