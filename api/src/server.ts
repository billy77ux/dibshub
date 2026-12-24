import { setTimeout as sleep } from "node:timers/promises";
import { buildApp } from "./app.ts";
import { deleteExpired } from "./auth.ts";
import { createChain } from "./chain.ts";
import { loadConfig } from "./config.ts";
import { createDb } from "./db.ts";
import { describe } from "./errors.ts";
import { initIndex, syncEvents } from "./indexer.ts";
import { reporterAccount, reporterStatus, runReporter } from "./reporter.ts";

const stop = new AbortController();

/** Runs a job repeatedly until shutdown. A failure is logged and tried again on the next round. */
async function repeat(name: string, seconds: number, job: () => Promise<unknown>): Promise<void> {
  while (!stop.signal.aborted) {
    try {
      await job();
    } catch (err) {
      console.error(`${name}: ${describe(err)}`);
    }
    await sleep(seconds * 1000, undefined, { signal: stop.signal }).catch(() => {}); // ends early on shutdown
  }
}

try {
  const config = loadConfig();
  const db = createDb(config.DATABASE_URL);
  const chain = createChain(config);
  await chain.assertDeployment();
  await initIndex(db, config);

  const app = await buildApp({ db, chain, config, logger: true });
  const jobs = [
    repeat("Event sync", 4, () => syncEvents(db, chain, config)),
    repeat("Cleanup", 3600, () => deleteExpired(db)),
  ];
  const account = reporterAccount(config);
  const status = await reporterStatus(chain, account);
  console.log(status.ready ? `Reporter wallet ${account!.address} is ready` : `Reporter is off: ${status.reason}`);
  if (account) jobs.push(repeat("Reporter", 2, () => runReporter(db, chain, config, account, console.log)));

  const shutdown = async () => {
    if (stop.signal.aborted) return;
    stop.abort();
    await app.close();
    await Promise.all(jobs);
    await db.end();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  await app.listen({ port: config.PORT, host: "::" });
} catch (err) {
  console.error(`Could not start: ${describe(err)}`);
  process.exit(1);
}
