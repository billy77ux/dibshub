import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { start } from "../../api/test/harness.ts";
import { createAccessServer } from "../../agent/src/access.ts";
import { Agent as GpuAgent } from "../../agent/src/agent.ts";
import { createApi as createGpuApi } from "../../agent/src/api.ts";
import { Gateway } from "../../agent/src/gateway.ts";
import { Simulation } from "../../agent/src/sim/simulation.ts";
import { Store as GpuStore } from "../../agent/src/store.ts";
import { Agent } from "../src/agent.ts";
import { createApi, createKey, openSession, revokeKeys, type UnsignedTx } from "../src/api.ts";
import { loadConfig } from "../src/config.ts";
import { createGpu, type Gpu } from "../src/job.ts";
import { openKeystore } from "../src/keystore.ts";
import { Store } from "../src/store.ts";
import { createWallet } from "../src/wallet.ts";

// The demo agent against the real API, Postgres, contract and Step 3 GPU agent (simulated GPU), on a local chain.

const U = 1_000_000n;
const MODEL = "SIMULATED RTX 4090";
const PASSWORD = "local test only";
const dir = mkdtempSync(join(tmpdir(), "dibshub-demo-"));
let h: Awaited<ReturnType<typeof start>>;
let operator: PrivateKeyAccount, operatorToken: string, reporterKey: string, url: string, serial = 0;

const post = async (path: string, token: string, body?: unknown) => {
  const res = await h.call("POST", path, token, body);
  assert.ok(res.status < 300, JSON.stringify(res.body));
  return res;
};

before(async () => {
  h = await start();
  await h.sync();
  operator = await h.wallet();
  await h.mint(operator.address, 10_000n * U);
  const ownerToken = await h.signIn(h.owner);
  operatorToken = await h.signIn(operator);
  await h.sendAll(h.owner, await post("/v1/admin/reporter", ownerToken, { address: h.reporter.address }));
  await h.sendAll(h.owner, await post(`/v1/admin/operators/${operator.address}/approve`, ownerToken));
  reporterKey = (await post("/v1/api-keys", ownerToken, { name: "gpu agent", scopes: ["reporter:write"], expiresAt: new Date(Date.now() + 86_400_000).toISOString() })).body.key;
  await h.app.listen({ port: 0, host: "127.0.0.1" });
  url = `http://127.0.0.1:${(h.app.server.address() as AddressInfo).port}`;
}, { timeout: 180_000 });
after(async () => {
  await h?.stop();
  rmSync(dir, { recursive: true, force: true });
});

/** An offer on a GPU of its own. Each test asks for its own model, so tests do not see each other's offers. */
async function offerOn(model: string, rental: bigint, fee = U) {
  const gpuId = (await post("/v1/gpus", operatorToken, { hardwareId: `SIM-${++serial}`, model, memoryGb: 24, region: "test" })).body.gpuId as string;
  const startTime = (await h.chain.now()) + 200;
  const endTime = startTime + 3600;
  await h.sendAll(operator, await post("/v1/offers", operatorToken, { gpuId, rentalPrice: String(rental), reservationFee: String(fee), startTime, endTime }));
  return { id: String(await h.hubCall("offerCount", [])), gpuId, startTime, endTime };
}

/** A new wallet. Only the command-line test needs it in a real cast keystore, which is slow to make. */
async function buyer(name: string, balance: bigint, keystore = false) {
  if (keystore) {
    const cast = join(homedir(), ".foundry", "bin", process.platform === "win32" ? "cast.exe" : "cast");
    execFileSync(cast, ["wallet", "new", dir, `${name}-wallet`, "--unsafe-password", PASSWORD], { stdio: "ignore" });
    writeFileSync(join(dir, "password"), PASSWORD);
  }
  const vars: Record<string, string> = {
    BUDGET_USDC: "25", MAX_RENTAL_USDC: "15", GPU_MODEL: `${MODEL} ${name}`, KEYSTORE: join(dir, `${name}-wallet`), KEYSTORE_PASSWORD_FILE: join(dir, "password"),
    DATA_DIR: join(dir, name), API_URL: url, SITE_URL: "http://localhost:3000", RPC_URL: h.config.BASE_SEPOLIA_RPC_URL, CHAIN_ID: "31337",
    HUB_ADDRESS: h.config.HUB_ADDRESS, USDC_ADDRESS: h.config.USDC_ADDRESS,
  };
  const config = loadConfig(vars);
  const wallet = createWallet(config, keystore ? openKeystore(config.KEYSTORE, PASSWORD) : privateKeyToAccount(generatePrivateKey()), { poll: 50, retries: 2 });
  await h.client.setBalance({ address: wallet.address, value: 10n ** 18n });
  await h.mint(wallet.address, balance);
  const key = async (cap: bigint) => {
    const session = await openSession(config, wallet);
    await revokeKeys(config, session);
    return createKey(config, session, cap, 1);
  };
  const log: string[] = [];
  const noGpu: Gpu = { access: async () => { throw new Error("no GPU agent"); }, run: async () => { throw new Error("unused"); } };
  const agent = (apiKey: string, more: { gpu?: Gpu; budget?: bigint; prepare?: (txs: UnsignedTx[]) => UnsignedTx[]; store?: Store } = {}) => {
    const api = createApi(url, apiKey);
    return new Agent({
      config: { ...config, BUDGET_USDC: more.budget ?? config.BUDGET_USDC }, wallet, store: more.store ?? new Store(config.DATA_DIR), gpu: more.gpu ?? noGpu, log: (m) => log.push(m),
      api: { ...api, prepare: async (id, action) => (more.prepare ?? ((t) => t))(await api.prepare(id, action)) },
    });
  };
  return { vars, config, wallet, key, agent, log, usdc: () => h.usdcOf(wallet.address), nonce: () => h.client.getTransactionCount({ address: wallet.address }) };
}

const cli = (command: string, env: Record<string, string>) => new Promise<{ code: number; out: string }>((resolve) => {
  execFile(process.execPath, [join(import.meta.dirname, "..", "src", "main.ts"), command], { env: { ...process.env, ...env }, timeout: 60_000 }, (err, stdout, stderr) =>
    resolve({ code: err ? Number(err.code) || 1 : 0, out: stdout + stderr }));
});

test("rents, runs the job, gets a receipt, then stops at the budget", { timeout: 120_000 }, async () => {
  const b = await buyer("full", 100n * U);
  const o = await offerOn(b.config.GPU_MODEL, 14n * U);
  // The operator's side: the Step 3 agent.
  let time = await h.chain.now();
  const gpuApi = createGpuApi(url, reporterKey);
  const hub = await gpuApi.config();
  const gateway = new Gateway("127.0.0.1", 0);
  const gpuStore = new GpuStore(join(dir, "gpu"));
  const gpuAgent = new GpuAgent({ api: gpuApi, driver: new Simulation(), gateway, store: gpuStore, hub, operator: operator.address, gpuId: o.gpuId, publicHost: "127.0.0.1", log: () => {}, now: () => time });
  const access = createAccessServer(gpuAgent, hub);
  await new Promise<void>((resolve) => access.listen(0, "127.0.0.1", resolve));
  const config = { ...b.config, ACCESS_URL: `http://127.0.0.1:${(access.address() as AddressInfo).port}` };
  const operate = async () => {
    for (let i = 0; i < 3; i++) {
      await gpuAgent.tick();
      await h.tickReporter();
      await h.tickReporter();
      await h.sync();
    }
  };

  const store = new Store(b.config.DATA_DIR);
  const agent = b.agent(await b.key(25n * U), { store, gpu: createGpu(config, b.wallet) });
  await agent.tick(); // chooses, reserves and pays
  if ((await h.chain.getOffer(BigInt(o.id))).state === "Reserved") await agent.tick();
  await h.sync();
  assert.equal((await h.chain.getOffer(BigInt(o.id))).state, "Redeemed");
  assert.equal(await b.usdc(), 85n * U);
  assert.equal(await h.client.readContract({ address: b.config.USDC_ADDRESS, abi: [{ type: "function", name: "allowance", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }], outputs: [{ type: "uint256" }] }] as const, functionName: "allowance", args: [b.wallet.address, b.config.HUB_ADDRESS] }), 0n);

  await operate();
  await h.warp(time = o.startTime + 1);
  await operate();
  await agent.tick(); // sends the SSH key
  await operate();
  await agent.tick(); // runs the job
  const job = store.rentals[0]!.job;
  assert.equal(job?.exitCode, 0, b.log.join("\n"));
  assert.match(job!.output, /SIMULATED/);
  assert.equal(agent.done, false);

  gpuStore.rental(o.id)!.lastHealthy = o.endTime - 60; // stands in for the ticks of the past hour
  await h.warp(time = o.endTime + 1);
  await operate();
  await agent.tick();
  assert.equal(agent.done, true, b.log.join("\n"));
  const receipt = JSON.parse(readFileSync(join(b.config.DATA_DIR, "receipts", `${o.id}.json`), "utf8"));
  assert.deepEqual([receipt.outcome, receipt.paid, receipt.refunded, receipt.transactions.length], ["Completed", "15 USDC", "0 USDC", 4]);
  access.close();

  // 10 of the 25 USDC are left, and the wallet has 85. The next one costs 11.
  await offerOn(b.config.GPU_MODEL, 10n * U);
  rmSync(b.config.DATA_DIR, { recursive: true }); // losing the agent's files must not reset the budget
  const nonce = await b.nonce();
  const next = b.agent(await b.key(1000n * U)); // even with a far too generous API key
  await next.tick();
  assert.match(b.log.at(-1)!, /what is left of BUDGET_USDC/);
  assert.deepEqual([await b.usdc(), await b.nonce()], [85n * U, nonce]);

  // Exactly what is left is allowed.
  const last = await offerOn(b.config.GPU_MODEL, 9n * U);
  await next.tick();
  await next.tick();
  assert.equal((await h.chain.getOffer(BigInt(last.id))).state, "Redeemed", b.log.join("\n"));
  assert.equal((await next.limits()).used, 25n * U);
});

test("the API key's cap holds even when the agent's own budget is wrong", { timeout: 60_000 }, async () => {
  const b = await buyer("cap", 100n * U);
  const o = await offerOn(b.config.GPU_MODEL, 10n * U);
  const agent = b.agent(await b.key(5n * U), { budget: 1000n * U });
  await agent.tick();
  assert.match(b.log.join("\n"), /more than the API key may still spend/);
  await assert.rejects(async () => {
    const api = createApi(url, await b.key(U)); // enough for the fee only
    await b.wallet.execute(await api.prepare(o.id, "reserve"), "reserve", o.id, U);
    await api.prepare(o.id, "redeem");
  }, (e: any) => e.code === "spend_cap_exceeded");
  assert.equal(await b.usdc(), 99n * U);
});

test("a hacked API gets nothing signed, and the agent stops", { timeout: 60_000 }, async () => {
  const b = await buyer("hacked", 100n * U);
  await offerOn(b.config.GPU_MODEL, 10n * U);
  const store = new Store(b.config.DATA_DIR);
  // The API asks to approve ten times the fee.
  const agent = b.agent(await b.key(25n * U), { store, prepare: (txs) => txs.map((tx, i) => (i === 0 ? { ...tx, data: `0x${tx.data.slice(2, -64)}${(10n * U).toString(16).padStart(64, "0")}` } : tx)) });
  await assert.rejects(agent.tick(), /Refused to sign: the approval is not for exactly 1 USDC/);
  assert.deepEqual([await b.usdc(), await b.nonce()], [100n * U, 0]);
  // The attempt stays on the books until the offer can no longer be reserved.
  assert.equal((await agent.limits()).held, 11n * U);
});

test("a crash after the reservation: the next start pays for the same offer, not a new one", { timeout: 60_000 }, async () => {
  const b = await buyer("crash", 100n * U);
  const [first, second] = [await offerOn(b.config.GPU_MODEL, 10n * U), await offerOn(b.config.GPU_MODEL, 10n * U)];
  const key = await b.key(25n * U);
  let calls = 0;
  await b.agent(key, { prepare: (txs) => { if (++calls === 2) throw new Error("power cut"); return txs; } }).tick();
  const states = async () => [(await h.chain.getOffer(BigInt(first.id))).state, (await h.chain.getOffer(BigInt(second.id))).state].sort();
  assert.deepEqual(await states(), ["Open", "Reserved"]);
  await b.agent(key).tick(); // a new process that reads the same files
  assert.deepEqual(await states(), ["Open", "Redeemed"]);
  assert.equal(await b.usdc(), 89n * U);
});

test("without delivery the agent claims everything back plus the deposit", { timeout: 60_000 }, async () => {
  const b = await buyer("undelivered", 100n * U);
  const o = await offerOn(b.config.GPU_MODEL, 10n * U);
  const agent = b.agent(await b.key(25n * U));
  await agent.tick();
  await agent.tick();
  await h.sync();
  await h.warp(o.startTime + 602);
  await agent.tick();
  await h.sync();
  await agent.tick();
  assert.equal(agent.done, true, b.log.join("\n"));
  assert.match(b.log.at(-1)!, /NotDelivered. Paid 11 USDC, got back 13 USDC/);
  assert.equal(await b.usdc(), 102n * U);
  assert.equal((await agent.limits()).used, 11n * U); // a refund is no new budget
});

test("the commands: setup, status, plan, revoke, and no secret on screen", { timeout: 90_000 }, async () => {
  const b = await buyer("cli", 100n * U, true);
  const o = await offerOn(b.config.GPU_MODEL, 10n * U);
  const all: string[] = [];
  const run = async (command: string, env = {}) => {
    const r = await cli(command, { ...b.vars, ...env });
    all.push(r.out);
    return r;
  };
  assert.match((await run("plan")).out, /Run setup first/);
  const setup = await run("setup");
  assert.equal(setup.code, 0, setup.out);
  assert.match(setup.out, /may spend 25 USDC/);
  const key = readFileSync(join(b.config.DATA_DIR, "api-key"), "utf8");
  const [status, plan, tight] = await Promise.all([run("status"), run("plan"), run("plan", { MAX_RENTAL_USDC: "5" })]);
  assert.match(status.out, /Available +25 USDC/);
  assert.match(plan.out, new RegExp(`offer ${o.id}, 11 USDC: would rent this one`));
  assert.match(tight.out, /no, it costs more than MAX_RENTAL_USDC/);
  assert.equal(await b.nonce(), 0); // looking is free
  assert.match((await run("revoke")).out, /is revoked/);
  assert.equal(existsSync(join(b.config.DATA_DIR, "api-key")), false);
  await assert.rejects(createApi(url, key).account(), (e: any) => e.status === 401);
  await assert.rejects(b.agent(key).tick(), /Run setup again/);
  assert.ok(!/dibs_(key|session)_/.test(all.join()) && !all.join().includes(PASSWORD));
  assert.match((await run("setup", { SITE_URL: "https://other.example" })).out, /Refused to sign: the message is not a sign-in/);
});
