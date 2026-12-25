import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import ssh2 from "ssh2";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { accessMessage, createAccessServer, handleAccess, parsePublicKey } from "../src/access.ts";
import { Agent } from "../src/agent.ts";
import type { Offer } from "../src/api.ts";
import { createLog, loadConfig } from "../src/config.ts";
import { Gateway } from "../src/gateway.ts";
import { FakeApi } from "../src/sim/fake-api.ts";
import { Simulation } from "../src/sim/simulation.ts";
import { Store } from "../src/store.ts";

const GPU_ID = `0x${"ab".repeat(32)}`;
const START = 1_800_000_000;
const END = START + 1200;
const operator = privateKeyToAccount(generatePrivateKey()).address;
const buyer = privateKeyToAccount(generatePrivateKey());
const newSshKey = () => {
  const { public: pub, private: priv } = ssh2.utils.generateKeyPairSync("ed25519");
  return { publicKey: pub.split(" ").slice(0, 2).join(" "), privateKey: priv };
};

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((f) => f()));

function setup() {
  let time = START - 100;
  const now = () => time;
  const dir = mkdtempSync(join(tmpdir(), "dibshub-agent-test-"));
  const api = new FakeApi(now);
  const driver = new Simulation();
  const logs: string[] = [];
  const build = () => {
    const gateway = new Gateway("127.0.0.1", 0);
    const store = new Store(dir);
    const agent = new Agent({ api, driver, gateway, store, hub: api.hub, operator, gpuId: GPU_ID, publicHost: "gpu.test", log: (m) => logs.push(m), now });
    cleanups.push(() => gateway.close());
    return { gateway, store, agent };
  };
  const s = {
    api, driver, logs, dir, ...build(),
    get time() { return time; },
    offer(id = "1", change: Partial<Offer> = {}) {
      api.all.set(id, {
        offerId: id, state: "Redeemed", outcome: null, operator, buyer: buyer.address,
        gpu: { gpuId: GPU_ID, model: "SIMULATED RTX 4090" }, startTime: START, endTime: END, ...change,
      });
    },
    /** Jumps to a time and ticks. */
    async at(t: number, ticks = 1) {
      time = t;
      for (let i = 0; i < ticks; i++) await s.agent.tick();
    },
    /** Ticks every minute up to a time. */
    async run(until: number) {
      while (time < until) await s.at(Math.min(time + 60, until));
    },
    /** What a crash or an update does: new process, same files, same VMs. */
    restart() {
      s.gateway.close();
      Object.assign(s, build());
    },
    async access(publicKey: string, options: { id?: string; issuedAt?: number; signer?: typeof buyer; hub?: { chainId: number; hub: string } } = {}) {
      const { id = "1", issuedAt = time, signer = buyer, hub = api.hub } = options;
      const signature = await signer.signMessage({ message: accessMessage(hub, id, publicKey, issuedAt) });
      return handleAccess(s.agent, api.hub, { offerId: id, sshPublicKey: publicKey, issuedAt, signature });
    },
  };
  cleanups.push(() => driver.vms.forEach((vm) => vm.server.close()));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  s.offer();
  return s;
}

/** Runs a command over SSH, or returns null when refused. */
const ssh = (port: number, privateKey: string, command = "nvidia-smi") => new Promise<string | null>((resolve) => {
  const client = new ssh2.Client();
  client.on("error", () => resolve(null)).on("close", () => resolve(null));
  client.on("ready", () => client.exec(command, (err, channel) => {
    if (err) return resolve(null);
    let text = "";
    channel.on("data", (d: Buffer) => (text += d)).on("close", () => {
      resolve(text.trim());
      client.end();
    });
  }));
  client.connect({ host: "127.0.0.1", port, username: "renter", privateKey, readyTimeout: 5_000 });
});
const refused = (port: number) => new Promise<boolean>((resolve) => {
  const socket = connect(port, "127.0.0.1", () => { socket.destroy(); resolve(false); }).on("error", () => resolve(true));
});
const actions = (s: ReturnType<typeof setup>) => s.api.sent.map((r) => r.action);

// ------------------------------------------------------------------ a rental from start to end

test("full rental: access only in the window and only for the buyer, then revoked, reported, wiped, receipt", async () => {
  const s = setup();
  const key = newSshKey();
  await s.at(START - 100, 2);
  assert.equal(s.driver.vms.size, 1);
  assert.equal((await s.access(key.publicKey)).status, "scheduled");
  await s.at(START - 1, 2);
  assert.equal(s.gateway.isOpen, false, "closed before the start");
  assert.deepEqual(s.api.sent, []);

  await s.at(START, 2);
  const access = await s.access(key.publicKey);
  assert.equal(access.status, "open");
  assert.equal(access.ssh!.hostKey, s.driver.vms.get("1")!.hostKey);
  const { port } = access.ssh!;
  assert.match((await ssh(port, key.privateKey))!, /SIMULATED/);
  assert.equal(await ssh(port, newSshKey().privateKey), null, "another key is refused");

  await s.run(END - 1);
  assert.equal(s.gateway.isOpen, true);
  const session = new ssh2.Client().on("error", () => {});
  await new Promise<void>((r) => session.on("ready", () => r()).connect({ host: "127.0.0.1", port, username: "renter", privateKey: key.privateKey }));
  const cut = new Promise<void>((r) => session.on("close", () => r()));
  await s.at(END);
  await cut; // an open session is ended, not just new ones
  assert.equal(await refused(port), true);
  assert.equal(s.driver.vms.size, 0);
  assert.deepEqual(actions(s), ["delivery", "completion"]);
  assert.equal((await s.access(key.publicKey)).status, "closed");

  await s.at(END + 5);
  assert.equal(s.store.unfinished.length, 0);
  const receipt = JSON.parse(readFileSync(join(s.dir, "receipts", "1.json"), "utf8"));
  assert.equal(receipt.usage.availableSeconds, 1200);
  assert.ok(receipt.usage.bytesToBuyer > 0 && receipt.usage.connections >= 2);
  assert.equal(receipt.simulated, true);
  await s.run(END + 600);
  assert.equal(actions(s).length, 2, "a finished offer is not served again");
});

test("only redeemed offers for this GPU are served, and never too early", async () => {
  const s = setup();
  s.offer("1", { state: "Reserved" });
  s.offer("2", { gpu: { gpuId: `0x${"cd".repeat(32)}`, model: "SIMULATED" } });
  s.offer("3", { startTime: START + 5000, endTime: START + 9000 });
  s.offer("4", { state: "Settled" });
  await s.at(START - 100, 3);
  assert.equal(s.driver.vms.size, 0);
});

test("a simulation refuses offers for real GPUs", async () => {
  const s = setup();
  s.offer("1", { gpu: { gpuId: GPU_ID, model: "RTX 4090" } });
  await s.at(START, 3);
  assert.equal(s.store.rentals.length, 0);
  assert.deepEqual(s.api.sent, []);
  assert.ok(s.logs.some((l) => /Refusing offer 1/.test(l)));
});

// ------------------------------------------------------------------ delivery problems

test("a VM that never works is never reported as delivered, and the buyer gets a refund", async () => {
  const s = setup();
  s.driver.faults.add("boot");
  await s.at(START - 50, 2);
  await s.run(START + 740);
  assert.deepEqual(s.api.sent, []);
  assert.equal(s.api.all.get("1")!.state, "Redeemed");
  assert.equal(s.store.rental("1")!.result!.kind, "undelivered");
  assert.match(s.store.rental("1")!.reported!, /refund/);
});

test("an unhealthy host takes no rental until it recovers", async () => {
  const s = setup();
  s.driver.faults.add("host");
  await s.at(START - 100, 2);
  assert.equal(s.store.rentals.length, 0);
  assert.equal(s.agent.health().ok, false);
  s.driver.faults.clear();
  await s.at(START + 60, 3);
  assert.deepEqual(actions(s), ["delivery"]);
});

test("a GPU that fails before the handover is not delivered; a rebuilt VM is", async () => {
  const s = setup();
  await s.at(START - 100, 2);
  s.driver.faults.add("gpu");
  await s.at(START, 2);
  assert.deepEqual(s.api.sent, []);
  assert.equal(s.gateway.isOpen, false);
  s.driver.faults.clear();
  await s.at(START + 120, 3);
  assert.deepEqual(actions(s), ["delivery"]);
});

test("access ends when the delivery report never reaches the chain", async () => {
  const s = setup();
  s.api.stuck = true;
  await s.at(START - 100, 2);
  await s.run(START + 700);
  assert.equal(s.gateway.isOpen, true);
  await s.run(START + 800);
  assert.equal(s.store.rental("1")!.result!.kind, "undelivered");
  assert.equal(s.gateway.isOpen, false);
  assert.equal(s.driver.vms.size, 0);
});

// ------------------------------------------------------------------ failures during the rental

test("a lasting GPU failure ends the rental at the last healthy moment, for a pro rata refund", async () => {
  const s = setup();
  await s.at(START - 100, 2);
  await s.at(START, 2);
  await s.run(START + 600);
  s.driver.faults.add("gpu");
  await s.run(START + 600 + 120);
  assert.deepEqual(actions(s), ["delivery"], "not yet: it may recover");
  await s.at(START + 600 + 125);
  assert.deepEqual(s.api.sent.at(-1), { id: "1", action: "failure", failedAt: s.store.rental("1")!.lastHealthy });
  const { failedAt } = s.api.sent.at(-1)!;
  assert.ok(failedAt! > START + 540 && failedAt! <= START + 600);
  assert.equal(s.store.rental("1")!.usage.availableSeconds, failedAt! - START);
  assert.equal(s.gateway.isOpen, false);
  assert.equal(s.driver.vms.size, 0);
});

test("a short outage is forgiven", async () => {
  const s = setup();
  await s.at(START - 100, 2);
  await s.run(START + 600);
  s.driver.faults.add("gpu");
  await s.run(START + 660);
  s.driver.faults.clear();
  await s.run(END + 60);
  assert.deepEqual(actions(s), ["delivery", "completion"]);
});

test("the agent restarts mid-rental and carries on", async () => {
  const s = setup();
  const key = newSshKey();
  await s.at(START - 100, 2);
  await s.access(key.publicKey);
  await s.at(START, 2);
  s.restart();
  assert.equal(s.gateway.isOpen, false);
  await s.at(START + 60);
  const { ssh: at } = await s.access(key.publicKey);
  assert.match((await ssh(at!.port, key.privateKey))!, /SIMULATED/);
  assert.deepEqual(actions(s), ["delivery"]);
});

test("time during which the agent was down counts as a failure, even after the end", async () => {
  const s = setup();
  await s.at(START - 100, 2);
  await s.at(START, 2);
  await s.at(START + 60);
  s.restart();
  await s.at(END + 300, 2);
  assert.deepEqual(s.api.sent.at(-1), { id: "1", action: "failure", failedAt: START + 60 });
});

test("an API outage does not hurt a running rental, and the result is reported later", async () => {
  const s = setup();
  await s.at(START - 100, 2);
  await s.at(START, 2);
  s.api.down = true;
  await s.run(END);
  assert.equal(s.driver.vms.size, 0, "revoked and wiped on time without the API");
  await s.run(END + 600);
  s.api.down = false;
  await s.run(END + 720);
  assert.deepEqual(actions(s), ["delivery", "completion"]);
});

test("access ends when the rental is settled by someone else", async () => {
  const s = setup();
  await s.at(START - 100, 2);
  await s.at(START, 2);
  Object.assign(s.api.all.get("1")!, { state: "Settled", outcome: "FailedMidJob" });
  await s.at(START + 60, 2);
  assert.equal(s.gateway.isOpen, false);
  assert.equal(s.store.unfinished.length, 0);
});

// ------------------------------------------------------------------ wiping

test("a GPU that could not be wiped takes no new rental, but the result is still reported", async () => {
  const s = setup();
  s.offer("2", { startTime: END + 600, endTime: END + 7200 });
  await s.at(START - 100, 2);
  await s.at(START, 2);
  s.driver.faults.add("wipe");
  await s.run(END + 660);
  assert.deepEqual(actions(s), ["delivery", "completion"]);
  assert.equal(s.gateway.isOpen, false);
  assert.equal(s.store.rental("2"), undefined);
  assert.ok(s.logs.some((l) => /WIPE FAILED/.test(l)));
  s.driver.faults.clear();
  await s.at(END + 700, 4);
  assert.deepEqual(actions(s), ["delivery", "completion", "delivery"]);
});

// ------------------------------------------------------------------ access requests

test("access requests: only the buyer, for this offer and contract, fresh, and the newest key wins", async () => {
  const s = setup();
  const [first, second] = [newSshKey(), newSshKey()];
  await s.at(START - 100, 2);
  await s.at(START, 2);
  const stranger = privateKeyToAccount(generatePrivateKey());
  const rejects = (promise: Promise<unknown>, status: number) => assert.rejects(promise, (e: any) => e.status === status);
  await rejects(s.access(first.publicKey, { signer: stranger }), 403);
  await rejects(s.access(first.publicKey, { hub: { chainId: 1, hub: s.api.hub.hub } }), 403); // signed for another chain
  await rejects(s.access(first.publicKey, { id: "9" }), 403);
  await rejects(s.access(first.publicKey, { issuedAt: START - 601 }), 400);
  await rejects(s.access(first.publicKey, { issuedAt: START + 61 }), 400);

  await s.access(first.publicKey, { issuedAt: START });
  await s.at(START + 5);
  const { port } = (await s.access(first.publicKey, { issuedAt: START })).ssh!;
  assert.ok(await ssh(port, first.privateKey));

  await s.access(second.publicKey, { issuedAt: START + 5 });
  await s.at(START + 10);
  assert.ok(await ssh(port, second.privateKey));
  assert.equal(await ssh(port, first.privateKey), null);
  await rejects(s.access(first.publicKey, { issuedAt: START }), 409); // a replay cannot bring the old key back
});

test("SSH keys with options, comments, extra lines or damage are rejected", () => {
  const { publicKey } = newSshKey();
  assert.equal(parsePublicKey(publicKey), publicKey);
  for (const bad of [`command="sh" ${publicKey}`, `${publicKey} me@home`, `${publicKey}\n${publicKey}`, publicKey.replace("ed25519", "rsa"), publicKey.slice(0, -4), publicKey.slice(0, -8), "ssh-dss AAAA", ""]) {
    assert.throws(() => parsePublicKey(bad));
  }
});

test("access server: health, bad input, size limit", async () => {
  const s = setup();
  const server = createAccessServer(s.agent, s.api.hub);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  assert.equal((await (await fetch(`${base}/health`)).json() as any).simulated, true);
  const post = async (body: string) => (await fetch(`${base}/access`, { method: "POST", body })).status;
  assert.equal(await post("{"), 400);
  assert.equal(await post("{}"), 400);
  assert.equal((await fetch(`${base}/other`)).status, 404);
  const big = await new Promise((resolve) => {
    const req = request(`${base}/access`, { method: "POST" }, (res) => resolve(res.statusCode)).on("error", () => resolve(413));
    req.end("x".repeat(20_000));
  });
  assert.equal(big, 413);
});

// ------------------------------------------------------------------ secrets

test("the API key never shows up in setting errors, logs or saved files", async () => {
  const secret = `dibs_key_${"s".repeat(43)}`;
  const env = { DIBSHUB_API_KEY: secret, OPERATOR_ADDRESS: operator, GPU_ID };
  assert.equal(loadConfig(env).MODE, "simulation");
  for (const bad of [{ GPU_ID: "x" }, { DIBSHUB_API_KEY: `${secret}!` }, { API_URL: "http://example.com" }, { MODE: "gpu" }]) {
    assert.throws(() => loadConfig({ ...env, ...bad }), (e: Error) => /Invalid settings/.test(e.message) && !e.message.includes("ssss"));
  }
  const lines: string[] = [];
  createLog(secret, (l) => lines.push(l))(`header ${secret}`);
  assert.ok(!lines[0]!.includes(secret));
});

test("a data folder belongs to one network", () => {
  const base = "0xf96bf61D588C819334bf577372FB977793552BBc", robinhood = "0x00000000000000000000000000000000000000AA";
  const dir = mkdtempSync(join(tmpdir(), "dibshub-agent-test-"));
  try {
    new Store(join(dir, "new")).claim(46630, robinhood);
    assert.throws(() => new Store(join(dir, "new")).claim(84532, base), /separate folder/);
    const old = new Store(join(dir, "old")); // made before there was a second network
    old.add({ offerId: "2", buyer: robinhood, startTime: 1, endTime: 2, usage: { availableSeconds: 0 } as any });
    assert.throws(() => old.claim(46630, robinhood), /separate folder/);
    old.claim(84532, base);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
