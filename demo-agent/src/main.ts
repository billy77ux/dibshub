import { setTimeout as sleep } from "node:timers/promises";
import { formatEther } from "viem";
import { Agent } from "./agent.ts";
import { closeSession, createApi, createKey, openSession, revokeKeys } from "./api.ts";
import { available, totalOf, used } from "./budget.ts";
import { loadConfig } from "./config.ts";
import { createGpu } from "./job.ts";
import { openKeystore, readPassword } from "./keystore.ts";
import { usdc } from "./money.ts";
import { Store } from "./store.ts";
import { createWallet } from "./wallet.ts";

const TICK_SECONDS = 10;
const KEY_DAYS = 30;
const COMMANDS = ["setup", "status", "plan", "run", "revoke"];
const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);

async function main(command: string) {
  if (!COMMANDS.includes(command)) throw new Error(`Use one of: ${COMMANDS.join(", ")}`);
  const config = loadConfig();
  const wallet = createWallet(config, openKeystore(config.KEYSTORE, await readPassword(config.KEYSTORE_PASSWORD_FILE)));
  await wallet.assertDeployment();
  const store = new Store(config.DATA_DIR);
  store.claim(config.CHAIN_ID, config.HUB_ADDRESS);
  if (command === "run" || command === "setup") store.lock(); // revoke must also work while an agent runs
  console.log(`Agent wallet  ${wallet.address} on chain ${config.CHAIN_ID}`);

  if (command === "setup" || command === "revoke") {
    const session = await openSession(config, wallet);
    try {
      const revoked = await revokeKeys(config, session);
      store.apiKey = undefined;
      if (command === "revoke") return console.log(revoked ? "The agent's API key is revoked" : "There was no active API key");
      const [offers, now] = await Promise.all([wallet.allOffers(), wallet.now()]);
      const paid = offers.reduce((sum, o) => sum + used(o, wallet.address, now, false).paid, 0n);
      const cap = config.BUDGET_USDC - paid;
      if (cap <= 0n) throw new Error(`The budget of ${usdc(config.BUDGET_USDC)} is used up: this wallet already paid ${usdc(paid)}`);
      store.apiKey = await createKey(config, session, cap, KEY_DAYS);
      console.log(`API key saved in ${config.DATA_DIR}. It may spend ${usdc(cap)} and expires in ${KEY_DAYS} days`);
      return;
    } finally {
      await closeSession(config, session).catch(() => {});
    }
  }

  if (!store.apiKey) throw new Error("There is no API key yet. Run setup first");
  const agent = new Agent({ config, wallet, store, log, api: createApi(config.API_URL, store.apiKey), gpu: createGpu(config, wallet) });

  if (command === "run") {
    log(`Limits: ${usdc(config.BUDGET_USDC)} in total, ${usdc(config.MAX_RENTAL_USDC)} per rental, ${config.MAX_RENTALS} rental(s) in this run`);
    let stopping = false;
    const stop = new AbortController();
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.on(signal, () => {
        if (!stopping) log("Stopping after the current step");
        stopping = true;
        stop.abort();
      });
    }
    while (!stopping) {
      await agent.tick();
      if (agent.done) return log("All done");
      await sleep(TICK_SECONDS * 1000, undefined, { signal: stop.signal }).catch(() => {});
    }
    return;
  }

  const { limits, choices } = await agent.choices();
  console.log(`ETH for fees  ${formatEther(await wallet.eth())}`);
  console.log(`USDC          ${usdc(limits.balance)} in the wallet`);
  console.log(`Budget        ${usdc(limits.budget)}: ${usdc(limits.paid)} paid, ${usdc(limits.held)} held`);
  console.log(`API key       may still spend ${usdc(limits.keyLeft)}`);
  console.log(`Per rental    at most ${usdc(limits.maxRental)}`);
  console.log(`Available     ${usdc(available(limits))}`);
  if (command === "status") {
    for (const r of store.rentals) console.log(`Offer ${r.offerId}: ${r.outcome ?? "in progress"}`);
    return;
  }
  console.log(choices.length ? "\nOffers, best first. Nothing is bought:" : "\nThere are no open offers.");
  const first = choices.find((c) => !c.against);
  for (const c of choices) console.log(`  offer ${c.offer.offerId}, ${usdc(totalOf(c.offer))}: ${c.against ? `no, ${c.against}` : c === first ? "would rent this one" : "suitable"}`);
}

try {
  await main(process.argv[2] ?? "");
  process.exit(0);
} catch (err: any) {
  console.error(`Stopped: ${err.message}`);
  process.exit(1);
}
