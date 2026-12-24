import {
  createPublicClient, encodeFunctionData, erc20Abi, http, verifyMessage,
  type Address, type ContractFunctionName, type Hex, type PublicClient,
} from "viem";
import { hubAbi } from "./abi.ts";
import type { Config } from "./config.ts";
import { ApiError } from "./errors.ts";

export const STATES = ["None", "Open", "Reserved", "Redeemed", "Active", "Settled", "Cancelled"] as const;
export const OUTCOMES = ["None", "NotRedeemed", "NotDelivered", "FailedMidJob", "Completed"] as const;
export type OfferState = (typeof STATES)[number];

// Constants in GpuOptions.sol.
export const DELIVERY_WINDOW = 600;
export const REPORT_GRACE = 3600;

/** A transaction for the caller's own wallet to sign and send. */
export interface UnsignedTx {
  description: string;
  chainId: number;
  to: Address;
  data: Hex;
  value: "0";
}

type HubWrite = ContractFunctionName<typeof hubAbi, "nonpayable">;

export type Chain = ReturnType<typeof createChain>;

export function createChain(config: Config) {
  const client: PublicClient = createPublicClient({
    transport: http(config.BASE_SEPOLIA_RPC_URL, { timeout: 10_000, retryCount: 3 }),
    pollingInterval: 1_000,
  });
  const hub = { address: config.HUB_ADDRESS, abi: hubAbi } as const;
  const usdc = { address: config.USDC_ADDRESS, abi: erc20Abi } as const;

  const tx = (to: Address, data: Hex, description: string): UnsignedTx => ({
    description, chainId: config.CHAIN_ID, to, data, value: "0",
  });

  return {
    client,
    hub,

    /** Refuses to run against the wrong network, contract or token. */
    async assertDeployment(): Promise<void> {
      const chainId = await client.getChainId();
      if (chainId !== config.CHAIN_ID) throw new Error(`RPC is on chain ${chainId}, expected ${config.CHAIN_ID}`);
      const token = await client.readContract({ ...hub, functionName: "token" });
      if (token !== config.USDC_ADDRESS) throw new Error(`HUB_ADDRESS uses token ${token}, not USDC_ADDRESS`);
    },

    /** The time the contract sees. */
    async now(): Promise<number> {
      return Number((await client.getBlock({ blockTag: "latest" })).timestamp);
    },

    /** Current on-chain state. The index is a few blocks behind, so checks before a transaction use this. */
    async getOffer(offerId: bigint) {
      const o = await client.readContract({ ...hub, functionName: "getOffer", args: [offerId] });
      const state = STATES[o.state]!;
      if (state === "None") throw new ApiError(404, "offer_not_found", "This offer does not exist.");
      return { ...o, state, startTime: Number(o.startTime), endTime: Number(o.endTime) };
    },

    owner: () => client.readContract({ ...hub, functionName: "owner" }),
    reporter: () => client.readContract({ ...hub, functionName: "reporter" }),
    isApproved: (operator: Address) => client.readContract({ ...hub, functionName: "approvedOperators", args: [operator] }),
    requiredDeposit: (price: bigint) => client.readContract({ ...hub, functionName: "requiredDeposit", args: [price] }),
    pendingWithdrawal: (who: Address) => client.readContract({ ...hub, functionName: "pendingWithdrawals", args: [who] }),

    async verifySignature(address: Address, message: string, signature: Hex): Promise<boolean> {
      if (await verifyMessage({ address, message, signature }).catch(() => false)) return true;
      const code = await client.getCode({ address });
      return code ? client.verifyMessage({ address, message, signature }) : false; // smart-contract wallet
    },

    hubTx(description: string, functionName: HubWrite, args: readonly unknown[] = []): UnsignedTx {
      return tx(hub.address, encodeFunctionData({ abi: hubAbi, functionName, args } as never), description);
    },

    /** The hub call, preceded by a USDC approval for the exact amount when the current allowance is too small. */
    async withPayment(from: Address, amount: bigint, call: UnsignedTx): Promise<UnsignedTx[]> {
      if (amount === 0n) return [call];
      const [balance, allowance] = await Promise.all([
        client.readContract({ ...usdc, functionName: "balanceOf", args: [from] }),
        client.readContract({ ...usdc, functionName: "allowance", args: [from, hub.address] }),
      ]);
      if (balance < amount) {
        throw new ApiError(409, "insufficient_usdc", "The wallet does not hold enough test USDC.", {
          required: amount.toString(), balance: balance.toString(),
        });
      }
      if (allowance >= amount) return [call];
      const data = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [hub.address, amount] });
      return [tx(usdc.address, data, "Allow DibsHub to take this exact USDC amount"), call];
    },
  };
}
