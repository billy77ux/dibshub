import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeFunctionData, getAddress, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { accessCommand, accessMessage, checkAgentUrl, cleanPublicKey } from "../lib/access.ts";
import { hubAbi, usdcAbi } from "../lib/abi.ts";
import type { Offer } from "../lib/api.ts";
import { loadNetworks, offerPath, parseOfferSlug, pickNetwork } from "../lib/config.ts";
import { duration, parseUsdc, usdc } from "../lib/format.ts";
import { settlement, status } from "../lib/rules.ts";
import { loadOwner } from "../lib/owner.ts";
import { checkTransactions, contractReason, type UnsignedTx } from "../lib/transactions.ts";
import { sendTransaction } from "../lib/wallet.ts";

const config = loadNetworks({})[0]!;
const other = getAddress(`0x${"12".repeat(20)}`);
const tx = (to: string, data: Hex, more: Partial<UnsignedTx> = {}): UnsignedTx => ({ description: "", chainId: 84532, to: to as Hex, data, value: "0", ...more });
const reserve = (id: bigint) => tx(config.hub, encodeFunctionData({ abi: hubAbi, functionName: "reserve", args: [id] }));
const approve = (spender: Hex, amount: bigint, to: string = config.usdc) => tx(to, encodeFunctionData({ abi: usdcAbi, functionName: "approve", args: [spender, amount] }));
const expected = { call: "reserve", args: ["7"], pay: 1_000_000n };

test("the call the person clicked passes, with or without its exact approval", () => {
  checkTransactions([reserve(7n)], expected, config);
  checkTransactions([approve(config.hub, 1_000_000n), reserve(7n)], expected, config);
  const gpuId = `0x${"ab".repeat(32)}` as Hex;
  const create = tx(config.hub, encodeFunctionData({ abi: hubAbi, functionName: "createOffer", args: [gpuId, 10n, 1n, 100n, 200n] }));
  checkTransactions([create], { call: "createOffer", args: [gpuId, 10n, 1n, 100, 200], pay: 2n }, config);
});

test("anything else from the API is refused before the wallet opens", () => {
  const bad: [string, UnsignedTx[]][] = [
    ["another offer", [reserve(8n)]],
    ["another call", [tx(config.hub, encodeFunctionData({ abi: hubAbi, functionName: "redeem", args: [7n] }))]],
    ["another contract", [{ ...reserve(7n), to: other }]],
    ["an unknown call", [tx(config.hub, "0xdeadbeef")]],
    ["a bigger approval", [approve(config.hub, 2n ** 256n - 1n), reserve(7n)]],
    ["an approval for someone else", [approve(other, 1_000_000n), reserve(7n)]],
    ["an approval of another token", [approve(config.hub, 1_000_000n, other), reserve(7n)]],
    ["a mint instead of an approval", [tx(config.usdc, encodeFunctionData({ abi: usdcAbi, functionName: "mint", args: [other, 1n] })), reserve(7n)]],
    ["ETH", [{ ...reserve(7n), value: "1" }]],
    ["mainnet", [{ ...reserve(7n), chainId: 8453 }]],
    ["nothing", []],
    ["an extra transaction", [approve(config.hub, 1_000_000n), approve(config.hub, 1_000_000n), reserve(7n)]],
  ];
  for (const [name, txs] of bad) assert.throws(() => checkTransactions(txs, expected, config), /Stopped before opening your wallet/, name);
  assert.throws(() => checkTransactions([approve(config.hub, 5n), reserve(7n)], { call: "reserve", args: ["7"] }, config), /approval/);
});

test("USDC amounts are exact", () => {
  assert.equal(parseUsdc("10"), 10_000_000n);
  assert.equal(parseUsdc("0.000001"), 1n);
  assert.equal(parseUsdc("9007199254.740993"), 9_007_199_254_740_993n);
  for (const text of ["", "0", "-1", "1e3", "1,5", "1.0000001", ".5", "abc"]) assert.equal(parseUsdc(text), null, text);
  assert.equal(usdc("1234567500000"), "1,234,567.50");
  assert.equal(usdc("9007199254740993"), "9,007,199,254.740993");
  assert.equal(duration(90_061), "1 d 1 h");
  assert.equal(duration(600), "10 min");
});

const offer = (o: Partial<Offer>) => ({ state: "Open", outcome: "None", reservable: true, startTime: 1000, endTime: 5000, gpu: { registered: true, doubleBooked: false }, ...o }) as Offer;
const windows = { deliveryWindowSeconds: 600, reportGraceSeconds: 3600 };

test("timeout settlements open at the contract's first allowed second", () => {
  assert.deepEqual(settlement(offer({ state: "Reserved" }), windows), { call: "settleNotRedeemed", from: 1000 });
  assert.deepEqual(settlement(offer({ state: "Redeemed" }), windows), { call: "settleNotDelivered", from: 1601 });
  assert.deepEqual(settlement(offer({ state: "Active" }), windows), { call: "settleCompleted", from: 8601 });
  for (const state of ["Open", "Settled", "Cancelled"] as const) assert.equal(settlement(offer({ state }), windows), null);
});

test("status follows the time", () => {
  assert.equal(status(offer({}), windows, 999).label, "Available");
  assert.equal(status(offer({}), windows, 1000).label, "Not reserved");
  assert.equal(status(offer({ state: "Reserved" }), windows, 1000).label, "Not paid in time");
  assert.equal(status(offer({ state: "Redeemed" }), windows, 1600).label, "Starting");
  assert.equal(status(offer({ state: "Redeemed" }), windows, 1601).label, "Not delivered");
  assert.equal(status(offer({ state: "Settled", outcome: "FailedMidJob" }), windows, 9999).label, "Partly refunded");
});

test("the access request is what the Step 3 agent expects", async () => {
  const agent = await import("../../agent/src/access.ts");
  const key = `ssh-ed25519 ${Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 7)]).toString("base64")}`;
  assert.equal(cleanPublicKey(` ${key} me@pc\n`), key);
  assert.equal(accessMessage(config, "7", key, 123), agent.accessMessage({ chainId: 84532, hub: config.hub }, "7", key, 123));
  const account = privateKeyToAccount(generatePrivateKey());
  const signature = await account.signMessage({ message: accessMessage(config, "7", key, 123) });
  const command = accessCommand("https://gpu.example.com/access", { offerId: "7", sshPublicKey: key, issuedAt: 123, signature });
  const body = JSON.parse(/^\$request = '([^']*)'/.exec(command)![1]!);
  const calls: unknown[][] = [];
  await agent.handleAccess({ requestAccess: async (...args: unknown[]) => { calls.push(args); } } as any, { chainId: 84532, hub: config.hub } as any, body);
  assert.deepEqual(calls, [[account.address, "7", key, 123]]);
});

test("private keys and unsafe agent addresses are refused", () => {
  assert.throws(() => cleanPublicKey("-----BEGIN OPENSSH PRIVATE KEY-----"), /Never paste it/);
  assert.throws(() => cleanPublicKey("ssh-ed25519 short"));
  assert.equal(checkAgentUrl("http://127.0.0.1:8787/"), "http://127.0.0.1:8787/access");
  assert.equal(checkAgentUrl("https://gpu.example.com/access"), "https://gpu.example.com/access");
  for (const url of ["http://gpu.example.com", "https://a.b/'; rm", "https://a.b/$x", "file:///c", "javascript:alert(1)"]) assert.throws(() => checkAgentUrl(url), Error, url);
});

test("contract errors are readable", () => {
  assert.equal(contractReason("0x"), undefined);
  assert.equal(contractReason("0xdeadbeef"), undefined);
});

test("contact links lead to a profile on X or Telegram, and nowhere else", () => {
  assert.deepEqual(loadOwner({ X_URL: "https://x.com/dibs_test/", TELEGRAM_URL: "https://t.me/dibs_test" }).links, [
    { label: "X", name: "@dibs_test", href: "https://x.com/dibs_test" }, { label: "Telegram", name: "@dibs_test", href: "https://t.me/dibs_test" },
  ]);
  for (const bad of ["http://x.com/a", "https://x.com.evil.test/a", "https://xzcom/a", "https://x.com/", "https://x.com/a/status/1", "javascript:alert(1)", "@dibs"]) {
    assert.throws(() => loadOwner({ X_URL: bad }), /X_URL must look like/, bad);
  }
});

test("networks: Robinhood appears only when it is fully set up, and an offer's address names its network", () => {
  assert.deepEqual(loadNetworks({}).map((n) => [n.key, n.chainId]), [["base", 84532]]);
  assert.throws(() => loadNetworks({ ROBINHOOD_API_URL: "https://api.example" }), /must be set together/);
  const both = loadNetworks({ ROBINHOOD_API_URL: "https://api.example/", ROBINHOOD_HUB_ADDRESS: other, ROBINHOOD_USDC_ADDRESS: config.usdc });
  assert.deepEqual(both.map((n) => [n.key, n.chainId, n.apiUrl]), [["base", 84532, config.apiUrl], ["robinhood", 46630, "https://api.example"]]);

  for (const network of ["base", "robinhood"] as const) {
    assert.deepEqual(parseOfferSlug(offerPath(network, "7").replace("/offers/", "")), { network, offerId: "7" });
  }
  assert.equal(offerPath("base", "7"), "/offers/7"); // links people already have keep working
  for (const bad of ["0", "abc", "base-7", "robinhood-", "robinhood-0", "robinhood-7x", "mainnet-7"]) assert.equal(parseOfferSlug(bad), null, bad);

  const pick = (path: string, chosen?: string, from = both) => pickNetwork(from, path, chosen).key;
  assert.deepEqual([pick("/"), pick("/", "robinhood"), pick("/", "nonsense")], ["base", "robinhood", "base"]);
  assert.deepEqual([pick("/offers/7", "robinhood"), pick("/offers/robinhood-7", "base")], ["base", "robinhood"]);
  assert.equal(pick("/", "robinhood", loadNetworks({})), "base"); // the network was taken off the site
});

test("a wallet that has not linked the account to a new network is asked again, and nothing is sent twice", async () => {
  const [me, other] = [getAddress(`0x${"11".repeat(20)}`), getAddress(`0x${"22".repeat(20)}`)];
  const robinhood = { chainId: 46630, name: "Robinhood Chain Testnet", rpcUrl: "https://rpc.test", explorer: "https://explorer.test" };
  const refusal = Object.assign(new Error("The requested account and/or method has not been authorized by the user."), { code: 4100 });
  /** Refuses `refusals` times. `ask` is what happens when the site asks for permission. */
  const attempt = async (refusals: number, ask: () => void = () => {}, account = () => me) => {
    const calls: string[] = [], sent: any[] = [];
    const provider = { request: async ({ method, params }: { method: string; params?: any[] }) => {
      calls.push(method);
      if (method === "eth_chainId") return "0xb626";
      if (method === "eth_requestAccounts") return [account()];
      if (method === "wallet_requestPermissions") return ask();
      if (method !== "eth_sendTransaction") throw new Error(`unexpected ${method}`);
      if (refusals-- > 0) throw refusal;
      sent.push(params![0]);
      return "0xhash";
    } };
    const result = await sendTransaction(provider, robinhood, me, { to: other, data: "0x1234" }, { pause: 0 }).catch((e) => e);
    return { result, sent, asked: calls.includes("wallet_requestPermissions") };
  };

  const normal = await attempt(0);
  assert.deepEqual([normal.result, normal.asked], ["0xhash", false]);
  assert.deepEqual(normal.sent, [{ from: me, to: other, data: "0x1234", value: "0x0", chainId: "0xb626" }]);
  const second = await attempt(1); // a moment later is often enough
  assert.deepEqual([second.result, second.sent.length, second.asked], ["0xhash", 1, false]);
  const third = await attempt(2);
  assert.deepEqual([third.result, third.sent.length, third.asked], ["0xhash", 1, true]);

  const never = await attempt(99);
  assert.match(never.result.message, /Nothing was sent.*disconnect this site/);
  assert.equal(never.sent.length, 0);
  const old = await attempt(99, () => { throw Object.assign(new Error("unknown method"), { code: -32601 }); });
  assert.match(old.result.message, /Nothing was sent/);
  const declined = await attempt(2, () => { throw Object.assign(new Error("no"), { code: 4001 }); });
  assert.deepEqual([declined.result.code, declined.sent.length], [4001, 0]);
  const switched = await attempt(1, undefined, () => other);
  assert.match(switched.result.message, /switched accounts/);
  assert.equal(switched.sent.length, 0);
});
