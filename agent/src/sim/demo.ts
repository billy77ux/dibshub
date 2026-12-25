// A whole rental in under a minute, on this computer only. Nothing is sent to the marketplace or the chain.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import ssh2 from "ssh2";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { accessMessage, handleAccess } from "../access.ts";
import { Agent } from "../agent.ts";
import { Gateway } from "../gateway.ts";
import { Store } from "../store.ts";
import { FakeApi } from "./fake-api.ts";
import { Simulation } from "./simulation.ts";

const failing = process.argv.includes("failure");
const say = (who: string, message: string) => console.log(`${new Date().toISOString().slice(11, 19)}  ${who.padEnd(6)} ${message}`);
const now = () => Math.floor(Date.now() / 1000);

const dir = mkdtempSync(join(tmpdir(), "dibshub-demo-"));
const api = new FakeApi();
const driver = new Simulation();
const gateway = new Gateway("127.0.0.1", 0);
const store = new Store(dir);
const operator = privateKeyToAccount(generatePrivateKey()).address; // random, only for this demo
const buyer = privateKeyToAccount(generatePrivateKey());
const gpuId = `0x${"11".repeat(32)}`;
const agent = new Agent({
  api, driver, gateway, store, hub: api.hub, operator, gpuId, publicHost: "127.0.0.1",
  log: (m) => say("agent", m), timing: { outageSeconds: 4, offersEverySeconds: 1 },
});

const startTime = now() + 6;
const endTime = startTime + 20;
api.all.set("1", {
  offerId: "1", state: "Redeemed", outcome: null, operator, buyer: buyer.address,
  gpu: { gpuId, model: "SIMULATED RTX 4090" }, startTime, endTime,
});
say("demo", `Offer 1 is paid. It starts in 6 seconds and lasts 20. ${failing ? "The GPU will fail halfway." : ""}`);

const loop = new AbortController();
const running = (async () => {
  while (!loop.signal.aborted) {
    await agent.tick();
    await sleep(500);
  }
})();

try {
  await sleep(2_000);
  const keys = ssh2.utils.generateKeyPairSync("ed25519");
  const sshPublicKey = keys.public.split(" ").slice(0, 2).join(" ");
  const issuedAt = now();
  const signature = await buyer.signMessage({ message: accessMessage(api.hub, "1", sshPublicKey, issuedAt) });
  const ask = () => handleAccess(agent, api.hub, { offerId: "1", sshPublicKey, issuedAt, signature });
  say("buyer", `asks for access. Status: ${(await ask()).status}`);
  let access = await ask();
  while (!access.ssh) {
    await sleep(500);
    access = await ask();
  }
  say("buyer", `gets ssh -p ${access.ssh.port} ${access.ssh.user}@${access.ssh.host}`);

  const client = new ssh2.Client();
  const ended = new Promise<void>((resolve) => client.on("close", () => resolve()));
  client.on("error", () => {});
  await new Promise<void>((resolve) => client.on("ready", resolve).connect({
    host: access.ssh!.host, port: access.ssh!.port, username: access.ssh!.user, privateKey: keys.private,
    hostVerifier: (key: Buffer) => key.toString("base64") === access.ssh!.hostKey.split(" ")[1],
  }));
  const exec = (command: string) => new Promise<string>((resolve, reject) => client.exec(command, (err, channel) => {
    if (err) return reject(err);
    let text = "";
    channel.on("data", (d: Buffer) => (text += d)).on("close", () => resolve(text.trim()));
  }));
  say("buyer", `runs nvidia-smi: ${await exec("nvidia-smi")}`);
  say("buyer", `runs save: ${await exec("save my secret model")}`);

  if (failing) {
    await sleep(Math.max(0, startTime + 10 - now()) * 1000);
    driver.faults.add("gpu");
    say("demo", "the GPU fails now");
  }
  await ended;
  say("buyer", "was disconnected");
  while (store.unfinished.length) await sleep(250);

  const rental = store.rental("1")!;
  const end = rental.result!.kind === "failed" ? (rental.result as { at: number }).at : endTime;
  say("demo", `Reports: ${api.sent.map((s) => s.action).join(", ")}`);
  say("demo", `Used ${end - startTime} of ${endTime - startTime} seconds. Connected for ${rental.usage.connectedSeconds.toFixed(1)}. VMs left: ${driver.vms.size}`);
} finally {
  loop.abort();
  await running;
  gateway.close();
  rmSync(dir, { recursive: true, force: true });
}
