import { setTimeout as sleep } from "node:timers/promises";
import { createAccessServer } from "./access.ts";
import { Agent } from "./agent.ts";
import { createApi } from "./api.ts";
import { createLog, loadConfig, type Config } from "./config.ts";
import type { Driver } from "./driver.ts";
import { Gateway } from "./gateway.ts";
import { Store } from "./store.ts";

const TICK_SECONDS = 5;

async function createDriver(config: Config): Promise<Driver> {
  // Loaded only when used, so a GPU machine does not install the simulation's packages.
  if (config.MODE === "simulation") return new (await import("./sim/simulation.ts")).Simulation();
  return new (await import("./libvirt.ts")).Libvirt({
    pciAddress: config.PCI_ADDRESS!, baseImage: config.BASE_IMAGE, dataDir: config.DATA_DIR,
    cpus: config.VM_CPUS, memoryGb: config.VM_MEMORY_GB, diskGb: config.VM_DISK_GB,
  });
}

let log = createLog("");
try {
  const config = loadConfig();
  log = createLog(config.API_KEY);
  // Programs the agent starts must not inherit the key.
  delete process.env.DIBSHUB_API_KEY;
  const api = createApi(config.API_URL, config.API_KEY);
  const driver = await createDriver(config);
  const hub = await api.config();
  log(`${config.MODE === "gpu" ? "GPU" : "SIMULATION"} mode, ${config.API_URL}, contract ${hub.hub} on chain ${hub.chainId}`);
  await api.reports("1"); // proves the key is valid and may send reports

  if (process.argv[2] === "check") {
    const problems = await driver.checkHost();
    if (Math.abs(api.clockSkew()) > 30) problems.push(`This computer's clock is ${api.clockSkew()} seconds off`);
    log("API key accepted");
    log(problems.length ? `NOT READY:\n- ${problems.join("\n- ")}` : "Ready for a rental");
    process.exit(problems.length ? 1 : 0);
  }

  const store = new Store(config.DATA_DIR);
  store.claim(hub.chainId, hub.hub);
  const gateway = new Gateway(config.BIND_HOST, config.SSH_PORT);
  const agent = new Agent({
    api, driver, gateway, hub, log, store,
    operator: config.OPERATOR_ADDRESS, gpuId: config.GPU_ID, publicHost: config.PUBLIC_HOST,
  });
  // Plain HTTP, so it is only for this machine. An HTTPS proxy can pass requests on from the internet.
  // Listening first also makes sure that only one agent serves this GPU: a second one cannot open the port.
  const server = createAccessServer(agent, hub);
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(config.ACCESS_PORT, "127.0.0.1", resolve));
  log(`Buyers can request access at http://127.0.0.1:${config.ACCESS_PORT}/access`);

  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => stop.abort());
  while (!stop.signal.aborted) {
    await agent.tick();
    await sleep(TICK_SECONDS * 1000, undefined, { signal: stop.signal }).catch(() => {});
  }
  // A running VM is left alone, and the agent picks it up again when it restarts.
  log("Stopped");
  gateway.close();
  server.close();
  process.exit(0);
} catch (err) {
  log(`Could not start: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
}
