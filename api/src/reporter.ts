import {
  BaseError, ContractFunctionRevertedError, encodeFunctionData, keccak256, TransactionReceiptNotFoundError, type Hex,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { hubAbi } from "./abi.ts";
import { DELIVERY_WINDOW, REPORT_GRACE, type Chain } from "./chain.ts";
import type { Config } from "./config.ts";
import { withLock, type Db, type Queryable } from "./db.ts";
import { ApiError, describe } from "./errors.ts";

const RESEND_AFTER_SECONDS = 20;
const MAX_ATTEMPTS = 5;

export type ReporterAction = "confirmDelivery" | "reportFailure" | "settleCompleted";
export type ReporterStatus = { ready: true } | { ready: false; reason: string };

/** The reporter wallet only works when it is the contract's reporter and is not also the admin wallet. */
export async function reporterStatus(chain: Chain, account: PrivateKeyAccount | undefined): Promise<ReporterStatus> {
  if (!account) return { ready: false, reason: "REPORTER_PRIVATE_KEY is not set" };
  const [reporter, owner] = await Promise.all([chain.reporter(), chain.owner()]);
  if (account.address === owner) return { ready: false, reason: "The reporter wallet must not be the contract owner's wallet" };
  if (account.address !== reporter) {
    return { ready: false, reason: `The contract's reporter is ${reporter}, not ${account.address}. The owner must call setReporter` };
  }
  return { ready: true };
}

export const reporterAccount = (config: Config) =>
  config.REPORTER_PRIVATE_KEY ? privateKeyToAccount(config.REPORTER_PRIVATE_KEY as Hex) : undefined;

/** Checks a report against the contract's rules and queues it for the reporter wallet to send. */
export async function queueReport(
  tx: Queryable, chain: Chain, requestedBy: string, offerId: bigint, action: ReporterAction, failedAt?: number,
) {
  const [offer, now] = await Promise.all([chain.getOffer(offerId), chain.now()]);
  const expected = action === "confirmDelivery" ? "Redeemed" : "Active";
  if (offer.state !== expected) {
    throw new ApiError(409, "invalid_state", `The offer is ${offer.state}; this needs ${expected}.`, { state: offer.state });
  }
  if (action === "confirmDelivery") {
    if (now < offer.startTime) throw new ApiError(409, "window_not_started", "Delivery can be confirmed from the start time.");
    if (now > offer.startTime + DELIVERY_WINDOW || now >= offer.endTime) {
      throw new ApiError(409, "delivery_deadline_passed", "It is too late to confirm delivery.");
    }
  }
  if (failedAt !== undefined) {
    if (failedAt < offer.startTime || failedAt > offer.endTime || failedAt > now) {
      throw new ApiError(400, "invalid_failure_time", "failedAt must be within the rental window and not in the future.");
    }
    if (now > offer.endTime + REPORT_GRACE) throw new ApiError(409, "report_period_ended", "It is too late to report a failure.");
  }

  const inserted = (await tx.query(
    `INSERT INTO reporter_jobs (offer_id, action, failed_at, requested_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (offer_id, (action = 'confirmDelivery')) WHERE status <> 'failed' DO NOTHING RETURNING *`,
    [offerId.toString(), action, failedAt ?? null, requestedBy],
  )).rows[0];
  if (inserted) return inserted;
  const existing = (await tx.query(
    `SELECT * FROM reporter_jobs WHERE offer_id = $1 AND status <> 'failed' AND (action = 'confirmDelivery') = $2`,
    [offerId.toString(), action === "confirmDelivery"],
  )).rows[0];
  if (existing?.action === action && existing.failed_at === (failedAt ?? null)) return existing;
  throw new ApiError(409, "already_reported", "A different result was already reported for this offer.", { action: existing?.action });
}

const describeJob = (job: any) => `Reporter job ${job.id} (${job.action}, offer ${job.offer_id})`;

const argsOf = (job: any) =>
  job.action === "reportFailure" ? [BigInt(job.offer_id), BigInt(job.failed_at)] : [BigInt(job.offer_id)];

/**
 * Advances the queue by one step. Only one transaction is in flight at a time, and its hash is saved before it is
 * broadcast, so a crash can never lead to an unknown or duplicate transaction.
 */
export function runReporter(db: Db, chain: Chain, config: Config, account: PrivateKeyAccount, log: (m: string) => void): Promise<boolean> {
  const { client, hub } = chain;

  /** Signs, saves and broadcasts a job. */
  async function broadcast(job: any, nonce: number, gas: bigint, maxFeePerGas: bigint, maxPriorityFeePerGas: bigint) {
    const functionName = job.action as ReporterAction;
    const raw = await account.signTransaction({
      chainId: config.CHAIN_ID, type: "eip1559", to: hub.address, nonce, gas, maxFeePerGas, maxPriorityFeePerGas,
      data: encodeFunctionData({ abi: hubAbi, functionName, args: argsOf(job) } as never),
    });
    await db.query(
      `UPDATE reporter_jobs SET status = 'sent', nonce = $2, gas = $3, max_fee = $4, priority_fee = $5, sent_at = now(),
         tx_hashes = tx_hashes || $6::text WHERE id = $1`,
      [job.id, nonce, gas.toString(), maxFeePerGas.toString(), maxPriorityFeePerGas.toString(), keccak256(raw)],
    );
    // If this fails, the job stays 'sent' and is sent again with a higher fee on a later pass.
    await client.sendRawTransaction({ serializedTransaction: raw });
    log(`${describeJob(job)} sent`);
  }

  async function sendNew(job: any) {
    let gas: bigint;
    try {
      gas = await client.estimateContractGas({ ...hub, functionName: job.action, args: argsOf(job), account } as never);
    } catch (err) {
      const revert = err instanceof BaseError && err.walk((e) => e instanceof ContractFunctionRevertedError);
      if (!(revert instanceof ContractFunctionRevertedError)) throw err; // an RPC problem: try again later
      const reason = revert.data?.errorName ?? revert.reason ?? "reverted";
      await db.query("UPDATE reporter_jobs SET status = 'failed', error = $2 WHERE id = $1", [job.id, `Contract rejected it: ${reason}`]);
      return log(`${describeJob(job)} rejected: ${reason}`);
    }
    const [fees, nonce] = await Promise.all([
      client.estimateFeesPerGas(),
      client.getTransactionCount({ address: account.address, blockTag: "pending" }),
    ]);
    await broadcast(job, nonce, (gas * 12n) / 10n, fees.maxFeePerGas, fees.maxPriorityFeePerGas);
  }

  /**
   * Sends a stuck transaction again with the same nonce and a higher fee. It is not checked against the contract again:
   * the first copy may already be pending, and replacing it is what frees the nonce.
   */
  async function resend(job: any) {
    const fees = await client.estimateFeesPerGas();
    const raise = (previous: string, current: bigint) => {
      const bumped = (BigInt(previous) * 13n) / 10n + 1n;
      return bumped > current ? bumped : current;
    };
    await broadcast(job, job.nonce, BigInt(job.gas), raise(job.max_fee, fees.maxFeePerGas), raise(job.priority_fee, fees.maxPriorityFeePerGas));
  }

  return withLock(db, "dibshub-reporter", async () => {
    const pending = (await db.query("SELECT *, extract(epoch FROM now() - sent_at) AS age FROM reporter_jobs WHERE status = 'sent'")).rows[0];
    if (pending) {
      for (const hash of pending.tx_hashes as Hex[]) {
        const receipt = await client.getTransactionReceipt({ hash }).catch((err) => {
          if (err instanceof TransactionReceiptNotFoundError) return undefined;
          throw err;
        });
        if (!receipt) continue;
        const ok = receipt.status === "success";
        await db.query("UPDATE reporter_jobs SET status = $2, error = $3 WHERE id = $1", [
          pending.id, ok ? "confirmed" : "failed", ok ? null : "Transaction reverted",
        ]);
        return log(`${describeJob(pending)} ${ok ? "confirmed" : "reverted"}`);
      }
      if (Number(pending.age) < RESEND_AFTER_SECONDS) return;
      if ((await client.getTransactionCount({ address: account.address })) > pending.nonce) {
        // Another transaction used this nonce. Start again; the contract refuses the action if it already happened.
        const failed = pending.attempts + 1 >= MAX_ATTEMPTS;
        await db.query("UPDATE reporter_jobs SET status = $2, attempts = attempts + 1, error = $3 WHERE id = $1", [
          pending.id, failed ? "failed" : "queued", failed ? "Its nonce was repeatedly used by another transaction" : null,
        ]);
        return log(`${describeJob(pending)}: nonce ${pending.nonce} was used by another transaction`);
      }
      return resend(pending);
    }

    // Delivery confirmations first: they have the shortest deadline.
    const next = (await db.query(
      "SELECT * FROM reporter_jobs WHERE status = 'queued' ORDER BY (action = 'confirmDelivery') DESC, id LIMIT 1",
    )).rows[0];
    if (!next) return;
    const status = await reporterStatus(chain, account);
    if (!status.ready) return log(`Reporter is paused: ${status.reason}`);
    await sendNew(next);
  }).catch((err) => {
    throw new Error(describe(err));
  });
}
