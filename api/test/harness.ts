import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import EmbeddedPostgres from "embedded-postgres";
import { createTestClient, createWalletClient, http, publicActions, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { anvil } from "viem/chains";
import { hubAbi } from "../src/abi.ts";
import { buildApp } from "../src/app.ts";
import { createChain, type UnsignedTx } from "../src/chain.ts";
import { loadConfig } from "../src/config.ts";
import { createDb } from "../src/db.ts";
import { initIndex, syncEvents } from "../src/indexer.ts";
import { migrate } from "../src/migrate.ts";
import { reporterAccount, runReporter } from "../src/reporter.ts";

const artifact = (name: string) => {
  const file = new URL(`../../out/${name}.sol/${name}.json`, import.meta.url);
  if (!existsSync(file)) throw new Error("Run `forge build` in the project folder first");
  return JSON.parse(readFileSync(file, "utf8"));
};

const freePort = () => new Promise<number>((resolve) => {
  const server = createServer().listen(0, "127.0.0.1", () => {
    const { port } = server.address() as { port: number };
    server.close(() => resolve(port));
  });
});

/** A real Postgres, a local chain running the real contract, and the API on top. All keys are random. */
export async function start({ chainId = 31337 } = {}) {
  const localChain = { ...anvil, id: chainId };
  const [pgPort, rpcPort] = [await freePort(), await freePort()];
  const rpcUrl = `http://127.0.0.1:${rpcPort}`;
  const dataDir = mkdtempSync(join(tmpdir(), "dibshub-test-"));
  const password = randomUUID();
  const postgres = new EmbeddedPostgres({
    databaseDir: dataDir, port: pgPort, user: "postgres", password, persistent: true, onLog: () => {}, onError: () => {},
    initdbFlags: ["--encoding=UTF8", "--locale=C", "--no-sync"], postgresFlags: ["-c", "fsync=off"], // throwaway data
  });

  const local = join(homedir(), ".foundry", "bin", process.platform === "win32" ? "anvil.exe" : "anvil");
  const node = spawn(existsSync(local) ? local : "anvil", ["--port", String(rpcPort), "--chain-id", String(chainId), "--silent"], { stdio: "ignore" });
  const client = createTestClient({ mode: "anvil", chain: localChain, transport: http(rpcUrl, { retryCount: 0 }), pollingInterval: 50, cacheTime: 0 }).extend(publicActions);
  const waitForChain = async () => {
    for (let i = 0; i < 150; i++) {
      if (await client.getChainId().catch(() => 0)) return;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error("anvil did not start");
  };
  await Promise.all([waitForChain(), postgres.initialise().then(() => postgres.start())]);

  const wallet = async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    await client.setBalance({ address: account.address, value: 10n ** 20n });
    return account;
  };
  const send = async (account: PrivateKeyAccount, tx: { to?: Address; data: Hex }) => {
    const hash = await createWalletClient({ account, chain: localChain, transport: http(rpcUrl) }).sendTransaction(tx);
    const receipt = await client.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error("transaction reverted");
    return receipt;
  };

  const owner = await wallet();
  const reporterKey = generatePrivateKey();
  const reporter = privateKeyToAccount(reporterKey);
  await client.setBalance({ address: reporter.address, value: 10n ** 20n });

  const deployer = createWalletClient({ account: owner, chain: localChain, transport: http(rpcUrl) });
  const deploy = async (name: string, args: unknown[]) => {
    const { abi, bytecode } = artifact(name);
    const receipt = await client.waitForTransactionReceipt({ hash: await deployer.deployContract({ abi, bytecode: bytecode.object, args }) });
    return { address: receipt.contractAddress!, block: Number(receipt.blockNumber), abi };
  };
  const usdc = await deploy("MockUSDC", []);
  // Like the live deployment, the owner starts out as the reporter.
  const hub = await deploy("GpuOptions", [usdc.address, owner.address, owner.address]);

  const config = loadConfig({
    DATABASE_URL: `postgres://postgres:${password}@127.0.0.1:${pgPort}/postgres`,
    RPC_URL: rpcUrl, CHAIN_ID: String(chainId), HUB_ADDRESS: hub.address, USDC_ADDRESS: usdc.address,
    START_BLOCK: String(hub.block), CONFIRMATIONS: "0", REPORTER_PRIVATE_KEY: reporterKey,
  });
  const db = createDb(config.DATABASE_URL);
  await migrate(db);
  const chain = createChain(config);
  await chain.assertDeployment();
  await initIndex(db, config);
  const app = await buildApp({ db, chain, config });

  const call = async (method: "GET" | "POST" | "DELETE", url: string, token?: string, body?: unknown, idempotencyKey: string | null = randomUUID()) => {
    const res = await app.inject({
      method, url, payload: body as any,
      remoteAddress: `10.0.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`, // stay clear of the rate limit
      headers: { ...(token && { authorization: `Bearer ${token}` }), ...(method === "POST" && idempotencyKey && { "idempotency-key": idempotencyKey }) },
    });
    return { status: res.statusCode, body: res.body ? res.json() : null, headers: res.headers };
  };
  const signIn = async (account: PrivateKeyAccount): Promise<string> => {
    const { body } = await call("POST", "/v1/auth/challenge", undefined, { address: account.address });
    const res = await call("POST", "/v1/auth/session", undefined, { challengeId: body.challengeId, signature: await account.signMessage({ message: body.message }) });
    if (res.status !== 200) throw new Error(JSON.stringify(res.body));
    return res.body.token;
  };

  return {
    db, chain, config, app, client, call, signIn, wallet, send, owner, reporter,
    sync: () => syncEvents(db, chain, config),
    tickReporter: () => runReporter(db, chain, config, reporterAccount(config)!, () => {}),
    mint: (to: Address, amount: bigint) =>
      deployer.writeContract({ address: usdc.address, abi: usdc.abi, functionName: "mint", args: [to, amount] }).then((hash) => client.waitForTransactionReceipt({ hash })),
    usdcOf: (who: Address) => client.readContract({ address: usdc.address, abi: usdc.abi, functionName: "balanceOf", args: [who] }) as Promise<bigint>,
    hubCall: (functionName: any, args: any) => client.readContract({ address: hub.address, abi: hubAbi, functionName, args }),
    /** Signs and sends the transactions the API returned, as a wallet would. */
    sendAll: async (account: PrivateKeyAccount, res: { status: number; body: any }) => {
      if (res.status !== 200) throw new Error(`Expected transactions, got ${res.status} ${JSON.stringify(res.body)}`);
      for (const { to, data } of res.body.transactions as UnsignedTx[]) await send(account, { to, data });
      await syncEvents(db, chain, config);
    },
    warp: async (time: number) => {
      await client.setNextBlockTimestamp({ timestamp: BigInt(time) });
      await client.mine({ blocks: 1 });
      await syncEvents(db, chain, config);
    },
    stop: async () => {
      await app.close();
      await db.end();
      node.kill();
      // A clean shutdown. The package's own stop() kills the server, which can leave processes behind on Windows.
      const { pg_ctl } = await import(`@embedded-postgres/${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`);
      await promisify(execFile)(pg_ctl, ["stop", "-D", dataDir, "-m", "fast", "-w"]);
      await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    },
  };
}
