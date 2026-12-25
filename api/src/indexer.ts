import { parseEventLogs } from "viem";
import { hubAbi } from "./abi.ts";
import { OUTCOMES, type Chain } from "./chain.ts";
import type { Config } from "./config.ts";
import { withLock, withTx, type Db, type Queryable } from "./db.ts";

interface StoredEvent {
  block_number: number;
  log_index: number;
  block_hash: string;
  block_time: number;
  tx_hash: string;
  name: string;
  offer_id: string | null;
  args: Record<string, any>;
}

const events = hubAbi.filter((x) => x.type === "event");
const jsonSafe = (value: unknown) => JSON.parse(JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
const idOf = (e: StoredEvent) => `${e.block_number}:${e.log_index}:${e.block_hash}:${e.tx_hash}`;

/** Creates the index position, and refuses to mix two contracts or networks in one database. */
export async function initIndex(db: Db, config: Config): Promise<void> {
  await db.query("INSERT INTO chain_state (chain_id, hub_address, synced_block) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [
    config.CHAIN_ID, config.HUB_ADDRESS, config.START_BLOCK - 1,
  ]);
  const { rows } = await db.query("SELECT chain_id, hub_address FROM chain_state");
  const { chain_id, hub_address } = rows[0];
  if (chain_id !== config.CHAIN_ID || hub_address !== config.HUB_ADDRESS) {
    throw new Error(`This database indexes ${hub_address} on chain ${chain_id}. Use a new database for ${config.HUB_ADDRESS} on chain ${config.CHAIN_ID}.`);
  }
}

/** Brings the index up to date. Returns false if another process is already doing it. */
export function syncEvents(db: Db, chain: Chain, config: Config): Promise<boolean> {
  return withLock(db, "dibshub-sync", async () => {
    const target = Number(await chain.client.getBlockNumber({ cacheTime: 0 })) - config.CONFIRMATIONS;
    // Recent blocks are fetched again, to catch reorganisations and logs an RPC node had not returned yet.
    for (let overlap = Math.min(config.OVERLAP, Math.floor(config.LOG_RANGE / 2)); ; overlap = 0) {
      const synced: number = (await db.query("SELECT synced_block FROM chain_state")).rows[0].synced_block;
      if (synced >= target) return;
      // LOG_RANGE is the most blocks the RPC accepts in one eth_getLogs call, counting the overlap.
      const from = Math.max(config.START_BLOCK, synced + 1 - overlap);
      await syncRange(db, chain, synced, from, Math.min(target, from + config.LOG_RANGE - 1));
    }
  });
}

async function syncRange(db: Db, chain: Chain, synced: number, from: number, to: number): Promise<void> {
  const [head, logs] = await Promise.all([
    chain.client.getBlock({ blockNumber: BigInt(to) }),
    chain.client.getLogs({ address: chain.hub.address, events, fromBlock: BigInt(from), toBlock: BigInt(to) }),
  ]);
  const stored: StoredEvent[] = (await db.query("SELECT * FROM chain_events WHERE block_number >= $1", [from])).rows;
  const storedById = new Map(stored.map((e) => [idOf(e), e]));

  const times = new Map<bigint, number>();
  for (const number of new Set(logs.map((l) => l.blockNumber))) {
    times.set(number, Number((await chain.client.getBlock({ blockNumber: number })).timestamp));
  }
  const fetched = parseEventLogs({ abi: hubAbi, logs }).map((log): StoredEvent => {
    const args = jsonSafe(log.args);
    return {
      block_number: Number(log.blockNumber), log_index: log.logIndex, block_hash: log.blockHash,
      block_time: times.get(log.blockNumber)!, tx_hash: log.transactionHash,
      name: log.eventName, offer_id: args.offerId ?? null, args,
    };
  });
  if (fetched.length !== logs.length) throw new Error("Could not decode every hub event");
  fetched.sort((a, b) => a.block_number - b.block_number || a.log_index - b.log_index);

  const fetchedIds = new Set(fetched.map(idOf));
  const missing = stored.filter((e) => !fetchedIds.has(idOf(e)));
  for (const event of missing) {
    // Gone because its block was replaced, or because this RPC node is behind? Only the first is real.
    const block = await chain.client.getBlock({ blockNumber: BigInt(event.block_number) });
    if (block.hash === event.block_hash) throw new Error("RPC returned incomplete logs; will retry");
  }

  const added = fetched.filter((e) => !storedById.has(idOf(e)));
  const historyChanged = missing.length > 0 || added.some((e) => e.block_number <= synced);
  await withTx(db, async (tx) => {
    if (missing.length) {
      await tx.query("DELETE FROM chain_events WHERE (block_number, log_index) IN (SELECT * FROM unnest($1::bigint[], $2::int[]))", [
        missing.map((e) => e.block_number), missing.map((e) => e.log_index),
      ]);
    }
    for (const e of added) {
      await tx.query(
        `INSERT INTO chain_events (block_number, log_index, block_hash, block_time, tx_hash, name, offer_id, args)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [e.block_number, e.log_index, e.block_hash, e.block_time, e.tx_hash, e.name, e.offer_id, e.args],
      );
    }
    if (historyChanged) await rebuild(tx);
    else for (const e of added) await apply(tx, e);
    await tx.query("UPDATE chain_state SET synced_block = $1, synced_time = $2", [to, Number(head.timestamp)]);
  });
}

/** Recomputes every derived table from chain_events. */
export async function rebuild(tx: Queryable): Promise<void> {
  await tx.query("DELETE FROM offers");
  await tx.query("DELETE FROM operators");
  await tx.query("DELETE FROM withdrawals");
  await tx.query("UPDATE chain_state SET owner = NULL, reporter = NULL, deposit_bps = NULL");
  const { rows } = await tx.query("SELECT * FROM chain_events ORDER BY block_number, log_index");
  for (const event of rows) await apply(tx, event);
}

async function apply(tx: Queryable, e: StoredEvent): Promise<void> {
  const a = e.args;
  const setOffer = async (sql: string, ...params: unknown[]) => {
    const { rowCount } = await tx.query(`UPDATE offers SET ${sql} WHERE offer_id = $1`, [a.offerId, ...params]);
    if (rowCount !== 1) throw new Error(`${e.name} for unknown offer ${a.offerId}`);
  };
  switch (e.name) {
    case "OwnershipTransferred":
      return void (await tx.query("UPDATE chain_state SET owner = $1", [a.newOwner]));
    case "ReporterUpdated":
      return void (await tx.query("UPDATE chain_state SET reporter = $1", [a.newReporter]));
    case "DepositBpsUpdated":
      return void (await tx.query("UPDATE chain_state SET deposit_bps = $1", [a.newBps]));
    case "OperatorApprovalUpdated":
      return void (await tx.query(
        "INSERT INTO operators VALUES ($1, $2) ON CONFLICT (address) DO UPDATE SET approved = excluded.approved",
        [a.operator, a.approved],
      ));
    case "OfferCreated":
      return void (await tx.query(
        `INSERT INTO offers (offer_id, operator, gpu_id, rental_price, reservation_fee, deposit, deposit_bps,
                             start_time, end_time, state)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'Open')`,
        [a.offerId, a.operator, a.gpuId, a.rentalPrice, a.reservationFee, a.deposit, a.depositBps, a.startTime, a.endTime],
      ));
    case "OfferCancelled":
      return setOffer("state = 'Cancelled'");
    case "OfferReserved":
      return setOffer("state = 'Reserved', buyer = $2", a.buyer);
    case "OfferRedeemed":
      return setOffer("state = 'Redeemed'");
    case "DeliveryConfirmed":
      return setOffer("state = 'Active', delivered_at = $2", a.confirmedAt);
    case "FailureReported":
      return setOffer("failed_at = $2", a.failureTimestamp);
    case "OfferSettled":
      return setOffer("state = 'Settled', outcome = $2, payout = $3", OUTCOMES[a.outcome], a.payout);
    case "PayoutCredited":
      return void (await tx.query(
        `INSERT INTO withdrawals VALUES ($1, $2)
         ON CONFLICT (address) DO UPDATE SET amount = withdrawals.amount + excluded.amount`,
        [a.recipient, a.amount],
      ));
    case "Withdrawn":
      return void (await tx.query("DELETE FROM withdrawals WHERE address = $1", [a.account]));
    // PayoutSent and OwnershipTransferStarted are kept in chain_events only.
  }
}
