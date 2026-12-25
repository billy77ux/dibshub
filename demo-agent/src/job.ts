import { timingSafeEqual } from "node:crypto";
import ssh2 from "ssh2";
import { z } from "zod";
import type { Config } from "./config.ts";
import type { Wallet } from "./wallet.ts";

const MAX_OUTPUT = 64 * 1024;

const zAccess = z.object({
  offerId: z.string(),
  status: z.enum(["scheduled", "preparing", "open", "closed"]),
  ssh: z.object({ host: z.string(), port: z.number().int().min(1).max(65_535), user: z.string(), hostKey: z.string() }).nullable(),
});
export type Access = z.output<typeof zAccess>;

export interface Gpu {
  access(offerId: string): Promise<Access>;
  run(ssh: NonNullable<Access["ssh"]>, command: string, timeoutMs: number): Promise<{ exitCode: number | null; output: string }>;
}

/** The text comes from someone else's machine: drop anything that could control the terminal. */
export const plain = (text: string) => text.replace(/\r\n/g, "\n").replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, "");

/** Talks to the operator's GPU agent. The SSH key is new for every start and never touches the disk. */
export function createGpu(config: Config, wallet: Wallet): Gpu {
  const pair = ssh2.utils.generateKeyPairSync("ed25519");
  const sshPublicKey = pair.public.trim().split(" ").slice(0, 2).join(" ");

  return {
    async access(offerId) {
      const issuedAt = Math.floor(Date.now() / 1000);
      const signature = await wallet.signMessage(
        `DibsHub SSH access | chain ${config.CHAIN_ID} | contract ${config.HUB_ADDRESS} | offer ${offerId} | key ${sshPublicKey} | issued ${issuedAt}`,
      );
      const res = await fetch(`${config.ACCESS_URL}/access`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000), headers: { "content-type": "application/json" },
        body: JSON.stringify({ offerId, sshPublicKey, issuedAt, signature }),
      }).catch((err) => {
        throw new Error(`The GPU agent at ${config.ACCESS_URL} could not be reached: ${err.cause?.code ?? err.name}`);
      });
      const body: any = await res.json().catch(() => null);
      if (!res.ok) throw new Error(`The GPU agent refused access: ${plain(String(body?.error ?? `HTTP ${res.status}`)).slice(0, 300)}`);
      const access = zAccess.safeParse(body);
      if (!access.success || access.data.offerId !== offerId) throw new Error("The GPU agent sent an unexpected reply");
      return access.data;
    },

    run: ({ host, port, user, hostKey }, command, timeoutMs) => new Promise((resolve, reject) => {
      const expected = Buffer.from(hostKey.split(" ")[1] ?? "", "base64");
      const client = new ssh2.Client();
      let output = "";
      const finish = (act: () => void) => {
        clearTimeout(timer);
        client.end();
        act();
      };
      const timer = setTimeout(() => finish(() => reject(new Error("The job ran out of time"))), timeoutMs);
      const collect = (data: Buffer) => {
        if (output.length < MAX_OUTPUT) output = (output + data.toString("utf8")).slice(0, MAX_OUTPUT);
      };
      client.on("ready", () => client.exec(command, (err, stream) => {
        if (err) return finish(() => reject(err));
        let exitCode: number | null = null;
        stream.on("exit", (code: number | null) => (exitCode = code));
        stream.on("data", collect).stderr.on("data", collect);
        stream.on("close", () => finish(() => exitCode === null
          ? reject(new Error("The connection was cut before the job finished"))
          : resolve({ exitCode, output: plain(output) })));
      }));
      client.on("error", (err) => finish(() => reject(new Error(`SSH failed: ${err.message}`))));
      client.on("close", () => finish(() => reject(new Error("The SSH connection was closed"))));
      client.connect({
        host, port, username: user, privateKey: pair.private, readyTimeout: 20_000, keepaliveInterval: 15_000,
        // The access reply names the VM's identity, so an impostor on the way is refused.
        hostVerifier: (key: Buffer) => key.length === expected.length && timingSafeEqual(key, expected),
      });
    }),
  };
}
