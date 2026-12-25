import type { AddressInfo } from "node:net";
import ssh2 from "ssh2";
import type { Driver } from "../driver.ts";

interface SimulatedVm { server: InstanceType<typeof ssh2.Server>; port: number; hostKey: string; on: boolean; files: Map<string, string> }

export type Fault = "host" | "boot" | "gpu" | "wipe";
const GPU = "SIMULATED GPU (24 GB)";
const HELP = "Commands: nvidia-smi, save <text>, show, help, exit";

/**
 * Pretends to be a GPU machine. Buyers reach a real SSH server that accepts only their key, but it understands a few
 * canned commands and never runs anything on this computer.
 */
export class Simulation implements Driver {
  readonly simulated = true;
  /** Problems to pretend to have. */
  readonly faults = new Set<Fault>();
  readonly vms = new Map<string, SimulatedVm>();
  #buyerKeys = new Map<string, string>();

  async checkHost() {
    return this.faults.has("host") ? ["Simulated host problem"] : [];
  }

  async create(id: string) {
    await this.#remove(id);
    if (this.faults.has("boot")) throw new Error("simulated VM does not boot");
    const { private: hostPrivate, public: hostPublic } = ssh2.utils.generateKeyPairSync("ed25519");
    const files = new Map<string, string>();
    const server = new ssh2.Server({ hostKeys: [hostPrivate], ident: "DibsHubSimulation" }, (client) => {
      client.on("error", () => {});
      client.on("authentication", (ctx) => {
        const allowed = this.#buyerKeys.get(id);
        if (ctx.method !== "publickey" || ctx.username !== "renter" || !allowed) return ctx.reject(["publickey"]);
        const key = ssh2.utils.parseKey(allowed);
        if (key instanceof Error || !key.getPublicSSH().equals(ctx.key.data)) return ctx.reject(["publickey"]);
        // Without a signature the client is only asking whether the key would do.
        if (ctx.signature && key.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) !== true) return ctx.reject(["publickey"]);
        ctx.accept();
      });
      client.on("session", (accept) => {
        const session = accept();
        session.on("pty", (acceptPty) => acceptPty?.());
        session.on("exec", (acceptExec, _reject, { command }) => {
          const channel = acceptExec();
          channel.write(`${run(files, command)}\r\n`);
          channel.exit(0);
          channel.end();
        });
        session.on("shell", (acceptShell) => shell(acceptShell(), files));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const hostKey = hostPublic.split(" ").slice(0, 2).join(" ");
    this.vms.set(id, { server, port: (server.address() as AddressInfo).port, hostKey, on: true, files });
    return { user: "renter", hostKey, gpu: GPU };
  }

  async setBuyerKey(id: string, publicKey: string) {
    this.#vm(id);
    this.#buyerKeys.set(id, publicKey);
  }

  target(id: string) {
    return { host: "127.0.0.1", port: this.#vm(id).port };
  }

  async check(id: string) {
    if (this.faults.has("gpu")) return { ok: false, note: "simulated GPU has disappeared" };
    return this.vms.get(id)?.on ? { ok: true } : { ok: false, note: "the simulated VM is gone" };
  }

  async meter() {
    return { cpuSeconds: 0, networkBytes: 0 };
  }

  async powerOff(id: string) {
    const vm = this.vms.get(id);
    if (!vm?.on) return;
    vm.on = false;
    vm.server.close();
  }

  async wipe(id: string) {
    await this.powerOff(id);
    if (this.faults.has("wipe")) throw new Error("simulated wipe problem");
    await this.#remove(id);
  }

  #vm(id: string) {
    const vm = this.vms.get(id);
    if (!vm) throw new Error("the simulated VM is gone");
    return vm;
  }

  async #remove(id: string) {
    await this.powerOff(id);
    this.vms.delete(id);
    this.#buyerKeys.delete(id);
  }
}

function run(files: Map<string, string>, line: string): string {
  const [command, ...rest] = line.trim().split(" ");
  switch (command) {
    case "": return "";
    case "nvidia-smi": return `${GPU}, 0 MiB used. This is a simulation: there is no real GPU.`;
    case "save": files.set("note", rest.join(" ")); return "Saved on the simulated disk.";
    case "show": return files.get("note") ?? "Nothing is saved.";
    case "help": return HELP;
    default: return `This is a simulation. ${HELP}`;
  }
}

function shell(channel: any, files: Map<string, string>) {
  const prompt = "renter@simulated-vm:~$ ";
  channel.write(`DibsHub simulated VM. ${HELP}\r\n${prompt}`);
  let line = "";
  channel.on("data", (data: Buffer) => {
    for (const c of data.toString("utf8")) {
      if (c === "\r" || c === "\n") {
        channel.write("\r\n");
        if (line.trim() === "exit") {
          channel.exit(0);
          return channel.end();
        }
        const output = run(files, line);
        channel.write(`${output && `${output}\r\n`}${prompt}`);
        line = "";
      } else if (c === "\x7f" || c === "\b") {
        if (line) channel.write("\b \b");
        line = line.slice(0, -1);
      } else if (c === "\x03" || c === "\x04") {
        return channel.end();
      } else if (c >= " " && line.length < 200) {
        line += c;
        channel.write(c);
      }
    }
  });
}
