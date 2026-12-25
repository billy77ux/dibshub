import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { Libvirt, type Host } from "../src/libvirt.ts";

// Checks the commands the driver runs and how it reacts to their results. It cannot show that a real GPU works.

const PCI = "0000:01:00.0";
const inOneHour = () => Math.floor(Date.now() / 1000) + 3600;
const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((f) => f()));

/** A pretend Linux machine that keeps track of VMs and secrets the way libvirt does. */
function machine() {
  const root = mkdtempSync(join(tmpdir(), "dibshub-libvirt-test-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const m = {
    vms: new Map<string, string>(), secrets: new Set<string>(), commands: [] as string[], xml: "", userData: "", secretXml: "",
    group: [PCI, "0000:01:00.1", "0000:00:01.0"] as string[], driver: "vfio-pci", pci: "de10", online: true, root: true,
    clearGpu: { name: "RTX 4090", total: 24 * 2 ** 30, cleared: 23.5 * 2 ** 30 }, ignore: "", dataDir: join(root, "data"),
  };
  mkdirSync(m.dataDir);
  const host: Host = {
    runDir: join(root, "run"),
    isRoot: () => m.root,
    online: async () => m.online,
    freeDiskGb: () => 1000,
    freeMemoryGb: () => 64,
    exists: (p) => (p.startsWith(root) ? existsSync(p) : true),
    list: () => m.group,
    realpath: () => `/sys/bus/pci/drivers/${m.driver}`,
    readBytes: () => Buffer.from(m.pci, "hex"),
    read: (p) => (p === "/proc/swaps" ? "Filename Type" : p.includes("00:01.0") ? "0x060400" : "0x030000"),
    async run(command, args, { input } = {}) {
      m.commands.push([command, ...args].join(" "));
      const last = args.at(-1)!;
      if (command === "ssh-keygen") {
        writeFileSync(last, "PRIVATE");
        writeFileSync(`${last}.pub`, `ssh-ed25519 AAAA${last.includes("host_key") ? "HOST" : "AGENT"} name\n`);
      } else if (command === "cloud-localds") m.userData = readFileSync(args[3]!, "utf8");
      else if (command === "qemu-img") writeFileSync(args.at(-2)!, "disk");
      else if (command === "ssh" && last === "sudo python3 -") {
        assert.match(input!, /cuMemsetD32_v2/);
        return JSON.stringify(m.clearGpu);
      } else if (command === "timedatectl") return "yes\n";
      else if (command === "nft") return "drop";
      else if (command === "virsh") {
        const [, action, name] = args;
        if (action === m.ignore) return "";
        if (action === "net-info") return "Active:         yes";
        if (action === "list") return [...m.vms].filter(([, state]) => args.includes("--all") || state === "running").map(([n]) => n).join("\n");
        if (action === "secret-list") return [...m.secrets].join("\n");
        if (action === "secret-define") {
          m.secretXml = readFileSync(name!, "utf8");
          m.secrets.add(/<uuid>(.*)<\/uuid>/.exec(m.secretXml)![1]!);
        }
        if (action === "secret-undefine") m.secrets.delete(name!);
        if (action === "define") {
          m.xml = readFileSync(name!, "utf8");
          m.vms.set(/<name>(.*)<\/name>/.exec(m.xml)![1]!, "shut off");
        }
        if (action === "start") m.vms.set(name!, "running");
        if (action === "destroy") m.vms.set(name!, "shut off");
        if (action === "undefine") m.vms.delete(name!);
        if (action === "domstate") return `${m.vms.get(name!)}\n`;
        if (action === "domstats") return "Domain: 'x'\n  cpu.time=7000000000\n  net.0.rx.bytes=100\n  net.0.tx.bytes=50\n";
      }
      return "";
    },
  };
  const driver = new Libvirt({ pciAddress: PCI, baseImage: "/var/lib/dibshub/base.qcow2", dataDir: m.dataDir, cpus: 8, memoryGb: 32, diskGb: 200 }, host);
  return { m, driver };
}

test("a healthy machine passes; each missing requirement is named", async () => {
  const { m, driver } = machine();
  assert.deepEqual(await driver.checkHost(), []);
  m.root = false;
  m.online = false;
  m.driver = "nvidia";
  m.pci = "ffff"; // what a card that fell off the bus returns
  m.group.push("0000:02:00.0");
  m.vms.set("other", "running");
  const problems = (await driver.checkHost()).join("\n");
  for (const p of [/root/, /internet/, /vfio-pci/, /does not answer/, /IOMMU group/, /Another VM/]) assert.match(problems, p);
});

test("create: whole GPU, encrypted disk, no password, secrets not on the command line", async () => {
  const { m, driver } = machine();
  const vm = await driver.create("7", inOneHour());
  assert.deepEqual(vm, { user: "renter", hostKey: "ssh-ed25519 AAAAHOST", gpu: "RTX 4090 (24 GB)" });
  assert.equal(m.xml.match(/<hostdev/g)!.length, 2); // the GPU and its audio function, not the bridge
  assert.match(m.xml, /encryption format='luks'/);
  assert.match(m.secretXml, /ephemeral='yes' private='yes'/);
  assert.match(m.userData, /"ssh_pwauth":false/);
  const all = m.commands.join("\n");
  assert.match(all, /encrypt\.format=luks/);
  assert.match(all, /systemd-run --unit=dibshub-7-end --collect --on-active=36\d\d .*virsh destroy dibshub-7/);
  assert.match(all, /StrictHostKeyChecking=yes/);
  assert.ok(!all.includes("PRIVATE"));
  assert.ok(!existsSync(join(m.dataDir, "..", "run", "dibshub-7", "disk.key")), "the disk key file is deleted");
});

test("create: a GPU whose memory cannot be cleared is not handed over, and nothing is left behind", async () => {
  const { m, driver } = machine();
  m.clearGpu.cleared = 10 * 2 ** 30;
  await assert.rejects(driver.create("7", inOneHour()), /could be cleared/);
  assert.equal(m.vms.size + m.secrets.size, 0);
});

test("wipe: removes VM, key and disk, then clears GPU memory in a fresh VM", async () => {
  const { m, driver } = machine();
  await driver.create("7", inOneHour());
  m.commands.length = 0;
  await driver.wipe("7");
  const all = m.commands.join("\n");
  assert.ok(all.indexOf("virsh -q destroy dibshub-7") < all.indexOf("virsh -q start dibshub-scrub"));
  assert.match(all, /sudo python3 -/);
  assert.equal(m.vms.size + m.secrets.size, 0);
  assert.equal(existsSync(join(m.dataDir, "disks", "dibshub-7.qcow2")), false);
});

test("wipe: fails loudly when something is left", async () => {
  for (const [step, message] of [["destroy", /still running/], ["undefine", /VM/], ["secret-undefine", /disk key/]] as const) {
    const { m, driver } = machine();
    await driver.create("7", inOneHour());
    m.ignore = step;
    await assert.rejects(driver.wipe("7"), message);
  }
  const { m, driver } = machine();
  await driver.create("7", inOneHour());
  m.clearGpu.cleared = 0;
  await assert.rejects(driver.wipe("7"), /could be cleared/);
});

test("check: the buyer cannot fake a failure, but host failures are found", async () => {
  const { m, driver } = machine();
  await driver.create("7", inOneHour());
  assert.deepEqual(await driver.check("7"), { ok: true });
  m.vms.set("dibshub-7", "shut off"); // the buyer ran `poweroff`
  assert.equal((await driver.check("7")).ok, true);
  assert.equal(m.vms.get("dibshub-7"), "running");
  m.vms.set("dibshub-7", "paused"); // what a full or broken host disk causes
  assert.equal((await driver.check("7")).ok, false);
  m.vms.set("dibshub-7", "running");
  m.online = false;
  assert.equal((await driver.check("7")).ok, false);
  m.online = true;
  m.pci = "ffff";
  assert.equal((await driver.check("7")).ok, false);
});

test("meter and id validation", async () => {
  const { driver } = machine();
  assert.deepEqual(await driver.meter("7"), { cpuSeconds: 7, networkBytes: 150 });
  await assert.rejects(driver.create("../../etc", inOneHour()), /bad VM id/);
});
