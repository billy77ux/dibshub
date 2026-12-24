import pg from "pg";

pg.types.setTypeParser(pg.types.builtins.INT8, Number); // block numbers and times; amounts are NUMERIC and stay strings

export type Db = pg.Pool;
/** Anything that can run a query: the pool or a transaction. */
export type Queryable = Pick<pg.PoolClient, "query">;

export function createDb(connectionString: string): Db {
  const pool = new pg.Pool({
    connectionString,
    max: 20,
    connectionTimeoutMillis: 10_000,
    options: "-c lock_timeout=15000 -c idle_in_transaction_session_timeout=60000",
  });
  pool.on("error", (err) => console.error(`Idle database connection failed: ${err.message}`));
  return pool;
}

export async function withTx<T>(db: Db, fn: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch((e: Error) => (broken = e));
    throw err;
  } finally {
    client.release(broken);
  }
}

/** Runs `fn` only if no other process holds the named lock, so several API replicas can run the same worker. */
export async function withLock(db: Db, name: string, fn: () => Promise<void>): Promise<boolean> {
  const client = await db.connect();
  let broken: Error | undefined;
  try {
    const { rows } = await client.query("SELECT pg_try_advisory_lock(hashtext($1)) AS ok", [name]);
    if (!rows[0].ok) return false;
    try {
      await fn();
    } finally {
      await client.query("SELECT pg_advisory_unlock(hashtext($1))", [name]).catch((e: Error) => (broken = e));
    }
    return true;
  } finally {
    client.release(broken); // a broken connection is dropped, which also releases the lock
  }
}
