import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statfsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { freemem } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Driver, Meter, Vm } from "./driver.ts";

// Set up by host/setup.sh. The VM's only network is behind this bridge, and only this machine can connect to it.
const NETWORK = "dibshub";
const HOST_IP = "10.213.0.1";
const VM_IP = "10.213.0.10";
const VM_MAC = "52:54:00:d1:b5:0a";
const NVIDIA = "de10";
const SCRUB = "scrub";
const BOOT_SECONDS = 300;
/** GPU memory that must be overwritten and verified. The driver keeps a little for itself. */
const MIN_CLEARED = 0.9;

export interface LibvirtOptions { pciAddress: string; baseImage: string; dataDir: string; cpus: number; memoryGb: number; diskGb: number }

/** The parts of the machine that tests replace. */
export interface Host {
  run(command: string, args: string[], options?: { input?: string; timeoutSeconds?: number }): Promise<string>;
  read(path: string): string;
  readBytes(path: string, count: number): Buffer;
  list(path: string): string[];
  realpath(path: string): string;
  exists(path: string): boolean;
  freeDiskGb(path: string): number;
  freeMemoryGb(): number;
  isRoot(): boolean;
  online(): Promise<boolean>;
  /** Kept in memory, never on disk. */
  runDir: string;
}

const reachable = (host: string) => new Promise<boolean>((resolve) => {
  const socket = connect({ host, port: 443 });
  const finish = (ok: boolean) => {
    socket.destroy();
    resolve(ok);
  };
  socket.setTimeout(3_000, () => finish(false)).once("connect", () => finish(true)).once("error", () => finish(false));
});

export const linuxHost: Host = {
  run: (command, args, { input = "", timeoutSeconds = 60 } = {}) => new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      timeout: timeoutSeconds * 1000, killSignal: "SIGKILL", env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL: "C", HOME: "/root" },
    });
    let out = "", err = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (err += d));
    child.stdin.on("error", () => {}).end(input);
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`${command} ${args[0]} failed: ${err.trim().slice(-500) || `exit ${code}`}`))));
  }),
  read: (path) => readFileSync(path, "utf8").trim(),
  readBytes: (path, count) => {
    const fd = openSync(path, "r");
    try {
      const buffer = Buffer.alloc(count);
      return buffer.subarray(0, readSync(fd, buffer, 0, count, 0));
    } finally {
      closeSync(fd);
    }
  },
  list: (path) => readdirSync(path),
  realpath: (path) => realpathSync(path),
  exists: existsSync,
  freeDiskGb: (path) => {
    const s = statfsSync(path);
    return (s.bavail * s.bsize) / 2 ** 30;
  },
  freeMemoryGb: () => freemem() / 2 ** 30, // MemAvailable on Linux
  isRoot: () => process.getuid?.() === 0,
  online: async () => (await Promise.all(["1.1.1.1", "8.8.8.8"].map(reachable))).includes(true),
  runDir: "/run/dibshub",
};

const uuidOf = (name: string) =>
  createHash("sha256").update(name).digest("hex").replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, "$1-$2-4$3-8$4-$5");

/**
 * Real rentals: a KVM virtual machine that owns the whole GPU through VFIO. Its disk is encrypted with a key that only
 * libvirt's memory holds, so forgetting the key destroys the data even if disk blocks survive.
 */
export class Libvirt implements Driver {
  readonly simulated = false;
  readonly #o: LibvirtOptions;
  readonly #host: Host;

  constructor(options: LibvirtOptions, host: Host = linuxHost) {
    this.#o = options;
    this.#host = host;
  }

  // -------------------------------------------------------------- the host

  async checkHost(): Promise<string[]> {
    const { run, read, realpath, exists, freeDiskGb, freeMemoryGb, isRoot, online } = this.#host;
    const problems: string[] = [];
    const check = async (problem: string, test: () => unknown) => {
      try {
        if (!(await test())) problems.push(problem);
      } catch {
        problems.push(problem);
      }
    };
    await check("The agent must run as root to manage VMs", isRoot);
    await check("KVM is not available: enable virtualization in the BIOS", () => exists("/dev/kvm"));
    await check("The GPU does not answer on the PCI bus", () => this.#gpuPresent());
    await check("The IOMMU is off: enable VT-d or AMD-Vi in the BIOS and on the kernel command line", () => exists(`${this.#pci}/iommu_group`));
    if (exists(`${this.#pci}/iommu_group`)) {
      await check("The GPU shares its IOMMU group with other devices, so it cannot be isolated", () => this.#others().length === 0);
      await check("The GPU is not reserved for VMs: its driver must be vfio-pci", () =>
        this.#functions().every((f) => basename(realpath(`/sys/bus/pci/devices/${f}/driver`)) === "vfio-pci"));
    }
    await check(`The base image is missing: ${this.#o.baseImage}`, () => exists(this.#o.baseImage));
    await check("The dibshub VM network is not running", async () => /Active:\s+yes/.test(await this.#virsh("net-info", NETWORK)));
    await check("The dibshub firewall is not loaded", async () => (await run("nft", ["list", "table", "inet", "dibshub"])).includes("drop"));
    await check("Another VM is running on this machine", async () => (await this.#domains()).length === 0);
    await check(`Less than ${this.#o.diskGb} GB of disk is free`, () => freeDiskGb(this.#o.dataDir) >= this.#o.diskGb);
    await check(`Less than ${this.#o.memoryGb + 2} GB of memory is free`, () => freeMemoryGb() >= this.#o.memoryGb + 2);
    await check("The clock is not synchronized", async () => (await run("timedatectl", ["show", "-p", "NTPSynchronized", "--value"])).trim() === "yes");
    await check("There is no internet connection", online);
    if (exists("/proc/swaps")) await check("Swap is on, which could write a buyer's data to disk", () => read("/proc/swaps").split("\n").length <= 1);
    return problems;
  }

  get #pci() {
    return `/sys/bus/pci/devices/${this.#o.pciAddress}`;
  }
  /** Reads the config space from the card itself. A card that fell off the bus answers with ones. */
  #gpuPresent = () => this.#host.readBytes(`${this.#pci}/config`, 2).toString("hex") === NVIDIA;
  #group = () => this.#host.list(`${this.#pci}/iommu_group/devices`).sort();
  #sameCard = (f: string) => f.slice(0, -1) === this.#o.pciAddress.slice(0, -1);
  /** The GPU and its own audio and USB functions, which all go to the VM. */
  #functions = () => this.#group().filter(this.#sameCard);
  /** Anything else in the group, apart from PCI bridges. */
  #others = () => this.#group().filter((f) => !this.#sameCard(f) && !this.#host.read(`/sys/bus/pci/devices/${f}/class`).startsWith("0x0604"));

  #virsh = (...args: string[]) => this.#host.run("virsh", ["-q", ...args]);
  #domains = async (all = false) => (await this.#virsh("list", "--name", ...(all ? ["--all"] : []))).split("\n").map((l) => l.trim()).filter(Boolean);

  // -------------------------------------------------------------- one VM

  #names(id: string) {
    if (!/^([1-9]\d{0,30}|scrub)$/.test(id)) throw new Error("bad VM id"); // it becomes part of file names
    const name = `dibshub-${id}`;
    return { name, dir: join(this.#host.runDir, name), disk: join(this.#o.dataDir, "disks", `${name}.qcow2`), secret: uuidOf(name), timer: `${name}-end` };
  }

  async create(id: string, endTime: number): Promise<Vm> {
    const { name, timer } = this.#names(id);
    await this.#remove(id);
    await this.#remove(SCRUB);
    try {
      const vm = await this.#boot(id);
      // A second way to end the rental on time, in case the agent is not running then.
      const seconds = Math.max(1, Math.ceil(endTime + 30 - Date.now() / 1000));
      await this.#host.run("systemd-run", [`--unit=${timer}`, "--collect", `--on-active=${seconds}`, "--timer-property=AccuracySec=1s", "virsh", "destroy", name]);
      return vm;
    } catch (err) {
      await this.#remove(id).catch(() => {});
      throw err;
    }
  }

  async #boot(id: string): Promise<Vm> {
    const { run } = this.#host;
    const { cpus, memoryGb, diskGb, baseImage } = this.#o;
    const { name, dir, disk, secret } = this.#names(id);
    await mkdir(dir, { recursive: true, mode: 0o711 });
    await mkdir(join(this.#o.dataDir, "disks"), { recursive: true, mode: 0o711 });
    const file = (n: string) => join(dir, n);
    const save = (n: string, content: string) => writeFile(file(n), content, { mode: 0o600 });

    // New identities for every VM. The host key is created here, so the agent and the buyer can both verify the VM.
    for (const key of ["host_key", "agent_key"]) await run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", file(key)]);
    const [hostPrivate, hostPublic, agentPublic] = await Promise.all(["host_key", "host_key.pub", "agent_key.pub"].map((n) => readFile(file(n), "utf8")));
    const hostKey = hostPublic!.split(" ").slice(0, 2).join(" ");
    await save("known_hosts", `${VM_IP} ${hostKey}\n`);
    const user = { shell: "/bin/bash", sudo: "ALL=(ALL) NOPASSWD:ALL", lock_passwd: true };
    // JSON is valid YAML, so nothing here needs YAML escaping.
    await save("user-data", `#cloud-config\n${JSON.stringify({
      ssh_pwauth: false, disable_root: true, ssh_deletekeys: true,
      ssh_keys: { ed25519_private: hostPrivate, ed25519_public: hostPublic!.trim() },
      users: [{ name: "dibshub", ...user, ssh_authorized_keys: [agentPublic!.trim()] }, { name: "renter", ...user }],
    })}`);
    await save("meta-data", JSON.stringify({ "instance-id": randomUUID(), "local-hostname": "gpu-rental" }));
    await save("network", JSON.stringify({
      version: 2,
      ethernets: { main: {
        match: { macaddress: VM_MAC }, dhcp4: false, dhcp6: false, addresses: [`${VM_IP}/24`],
        routes: [{ to: "default", via: HOST_IP }], nameservers: { addresses: ["1.1.1.1", "8.8.8.8"] },
      } },
    }));
    await run("cloud-localds", ["--network-config", file("network"), file("seed.iso"), file("user-data"), file("meta-data")]);

    await save("disk.key", randomBytes(32).toString("base64"));
    await run("qemu-img", ["create", "-q", "-f", "qcow2", "--object", `secret,id=disk,file=${file("disk.key")}`,
      "-o", "encrypt.format=luks,encrypt.key-secret=disk", "-b", baseImage, "-F", "qcow2", disk, `${diskGb}G`]);
    await save("secret.xml", `<secret ephemeral='yes' private='yes'><uuid>${secret}</uuid><usage type='volume'><volume>${disk}</volume></usage></secret>`);
    await this.#virsh("secret-define", file("secret.xml"));
    await this.#virsh("secret-set-value", secret, "--file", file("disk.key"), "--plain");
    await rm(file("disk.key"));

    await save("vm.xml", this.#xml(name, disk, file("seed.iso"), secret, cpus, memoryGb));
    await this.#virsh("define", file("vm.xml"));
    await this.#virsh("start", name);
    await this.#waitForSsh(id);
    return { user: "renter", hostKey, gpu: await this.#testGpu(id) };
  }

  #xml(name: string, disk: string, seed: string, secret: string, cpus: number, memoryGb: number) {
    const devices = this.#functions().map((f) => {
      const [domain, bus, slot, fn] = f.split(/[:.]/);
      return `<hostdev mode='subsystem' type='pci' managed='yes'><source><address domain='0x${domain}' bus='0x${bus}' slot='0x${slot}' function='0x${fn}'/></source></hostdev>`;
    }).join("\n    ");
    return `<domain type='kvm'>
  <name>${name}</name>
  <memory unit='GiB'>${memoryGb}</memory>
  <vcpu>${cpus}</vcpu>
  <os firmware='efi'>
    <type arch='x86_64' machine='q35'>hvm</type>
    <firmware><feature enabled='no' name='secure-boot'/></firmware>
    <boot dev='hd'/>
  </os>
  <features><acpi/><apic/></features>
  <cpu mode='host-passthrough'/>
  <on_poweroff>destroy</on_poweroff>
  <on_reboot>restart</on_reboot>
  <on_crash>restart</on_crash>
  <devices>
    <disk type='file' device='disk'>
      <driver name='qemu' type='qcow2' discard='unmap'/>
      <source file='${disk}'><encryption format='luks'><secret type='passphrase' uuid='${secret}'/></encryption></source>
      <backingStore type='file'><format type='qcow2'/><source file='${this.#o.baseImage}'/><backingStore/></backingStore>
      <target dev='vda' bus='virtio'/>
    </disk>
    <disk type='file' device='cdrom'>
      <driver name='qemu' type='raw'/>
      <source file='${seed}'/>
      <target dev='sda' bus='sata'/>
      <readonly/>
    </disk>
    <interface type='network'>
      <mac address='${VM_MAC}'/>
      <source network='${NETWORK}'/>
      <model type='virtio'/>
    </interface>
    ${devices}
    <memballoon model='none'/>
  </devices>
</domain>
`;
  }

  #ssh(id: string, command: string, input = "", timeoutSeconds = 30) {
    const { dir } = this.#names(id);
    return this.#host.run("ssh", [
      "-F", "none", "-i", join(dir, "agent_key"), "-o", `UserKnownHostsFile=${join(dir, "known_hosts")}`, "-o", "StrictHostKeyChecking=yes",
      "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "ConnectTimeout=5", `dibshub@${VM_IP}`, command,
    ], { input, timeoutSeconds });
  }

  async #waitForSsh(id: string) {
    const deadline = Date.now() + BOOT_SECONDS * 1000;
    for (;;) {
      try {
        await this.#ssh(id, "true");
        break;
      } catch (err) {
        if (Date.now() > deadline) throw new Error(`the VM did not start in ${BOOT_SECONDS} seconds: ${(err as Error).message}`);
        await sleep(3_000);
      }
    }
    await this.#ssh(id, "cloud-init status --wait >/dev/null || [ $? = 2 ]", "", 180); // 2 means finished with warnings
  }

  /** Overwrites and verifies GPU memory from inside a VM that no buyer has touched yet, which also proves the GPU works. */
  async #testGpu(id: string): Promise<string> {
    const script = await readFile(new URL("../host/clear-gpu.py", import.meta.url), "utf8");
    const result = JSON.parse(await this.#ssh(id, "sudo python3 -", script, 300));
    if (!(result.cleared / result.total >= MIN_CLEARED)) {
      throw new Error(`only ${Math.round((100 * result.cleared) / result.total)}% of GPU memory could be cleared`);
    }
    return `${result.name} (${Math.round(result.total / 2 ** 30)} GB)`;
  }

  async setBuyerKey(id: string, publicKey: string) {
    await this.#ssh(id, "sudo install -d -m 700 -o renter -g renter ~renter/.ssh && sudo tee ~renter/.ssh/authorized_keys >/dev/null"
      + " && sudo chown renter:renter ~renter/.ssh/authorized_keys && sudo chmod 600 ~renter/.ssh/authorized_keys", `${publicKey}\n`);
  }

  target(_id: string) {
    return { host: VM_IP, port: 22 };
  }

  async check(id: string) {
    const { name } = this.#names(id);
    try {
      if (!this.#gpuPresent()) return { ok: false, note: "the GPU does not answer on the PCI bus" };
    } catch {
      return { ok: false, note: "the GPU has disappeared from the PCI bus" };
    }
    if (!(await this.#host.online())) return { ok: false, note: "this machine has no internet connection" };
    const state = (await this.#virsh("domstate", name)).trim();
    if (state === "running") return { ok: true };
    if (state !== "shut off" && state !== "crashed") return { ok: false, note: `the VM is ${state}` };
    await this.#virsh("start", name);
    return { ok: true, note: "the VM was switched off from the inside, so it was started again" };
  }

  async meter(id: string): Promise<Meter> {
    const text = await this.#virsh("domstats", "--cpu-total", "--interface", this.#names(id).name);
    const value = (key: string) => Number(new RegExp(`^\\s*${key.replaceAll(".", "\\.")}=(\\d+)`, "m").exec(text)?.[1] ?? 0);
    return { cpuSeconds: Math.round(value("cpu.time") / 1e9), networkBytes: value("net.0.rx.bytes") + value("net.0.tx.bytes") };
  }

  // -------------------------------------------------------------- the end

  async powerOff(id: string) {
    const { name } = this.#names(id);
    if ((await this.#domains()).includes(name)) await this.#virsh("destroy", name);
    if ((await this.#domains()).includes(name)) throw new Error("the VM is still running");
  }

  async wipe(id: string) {
    await this.#remove(id);
    // A PCI reset is not documented to clear GPU memory, so a fresh VM that no buyer can reach overwrites it.
    await this.#remove(SCRUB);
    try {
      await this.#boot(SCRUB);
    } finally {
      await this.#remove(SCRUB);
    }
  }

  /** Removes a VM and checks that nothing is left. Fine to call when there is no VM. */
  async #remove(id: string) {
    const { name, dir, disk, secret, timer } = this.#names(id);
    await this.powerOff(id);
    await this.#host.run("systemctl", ["stop", `${timer}.timer`]).catch(() => {}); // it may not exist
    if ((await this.#domains(true)).includes(name)) await this.#virsh("undefine", name, "--nvram");
    if ((await this.#virsh("secret-list")).includes(secret)) await this.#virsh("secret-undefine", secret);
    await rm(disk, { force: true });
    await rm(dir, { recursive: true, force: true });

    const left = [
      (await this.#domains(true)).includes(name) && "VM", (await this.#virsh("secret-list")).includes(secret) && "disk key",
      this.#host.exists(disk) && "disk", this.#host.exists(dir) && "VM files",
    ].filter(Boolean);
    if (left.length) throw new Error(`still present after removal: ${left.join(", ")}`);
  }
}
