import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "playwright-core";
import { hexToString, type Hex } from "viem";
import { buildApp } from "../../api/src/app.ts";
import { start } from "../../api/test/harness.ts";

// The site with two networks: two local chains, each with its own contract, database and API. Run `npm run build` first.

type Market = Awaited<ReturnType<typeof start>>;
type PrivateKeyAccount = Market["owner"];
const markets = {} as Record<"base" | "robinhood", Market>;
const apis: Awaited<ReturnType<typeof buildApp>>[] = [];
let site: ChildProcess, browser: Browser, origin: string;
let operator: PrivateKeyAccount, buyer: PrivateKeyAccount;
let loop: ReturnType<typeof setInterval>, looping: Promise<unknown> = Promise.resolve();
const problems: string[] = [];
const shots = new URL("./screenshots/", import.meta.url);

const freePort = () => new Promise<number>((resolve) => {
  const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address() as AddressInfo; s.close(() => resolve(port)); });
});
const now = () => Math.floor(Date.now() / 1000);

before(async () => {
  mkdirSync(shots, { recursive: true });
  // One after the other: starting two databases at once overloads a small computer.
  markets.base = await start();
  markets.robinhood = await start({ chainId: 46630 });
  const { base, robinhood } = markets;
  [operator, buyer] = await Promise.all([base.wallet(), base.wallet()]);
  for (const m of [base, robinhood]) {
    for (const { address } of [operator, buyer]) await m.client.setBalance({ address, value: 10n ** 20n });
    await m.mint(operator.address, 1_000_000_000n);
    await m.sendAll(m.owner, await m.call("POST", `/v1/admin/operators/${operator.address}/approve`, await m.signIn(m.owner)));
    const token = await m.signIn(operator);
    const make = async (hardwareId: string, model: string, startTime: number) => {
      const gpu = await m.call("POST", "/v1/gpus", token, { hardwareId, model, memoryGb: 24, region: "Frankfurt" });
      const body = { gpuId: gpu.body.gpuId, rentalPrice: "10000000", reservationFee: "1000000", startTime, endTime: startTime + 3_600 };
      await m.sendAll(operator, await m.call("POST", "/v1/offers", token, body));
    };
    // Offer 1 is a different GPU on each network. Offer 2 is the same GPU at the same time on both.
    await make(m === base ? "GPU-A" : "GPU-B", m === base ? "RTX 4090" : "RTX 5090", now() + 7_200);
    await make("GPU-SHARED", "RTX A6000", Math.ceil(now() / 86_400) * 86_400 + 86_400);
  }

  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  const configs = [base, robinhood].map((m) => ({ ...m.config, PUBLIC_URL: origin, CORS_ORIGINS: [origin], PEER_API_URLS: [] as string[] }));
  const urls: string[] = [];
  for (const [i, m] of [base, robinhood].entries()) {
    const api = await buildApp({ db: m.db, chain: m.chain, config: configs[i]! });
    await api.listen({ port: 0, host: "127.0.0.1" });
    apis.push(api);
    urls.push(`http://127.0.0.1:${(api.server.address() as AddressInfo).port}`);
  }
  configs[0]!.PEER_API_URLS.push(urls[1]!);
  configs[1]!.PEER_API_URLS.push(urls[0]!);

  site = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--port", String(port), "--hostname", "127.0.0.1"], {
    cwd: new URL("..", import.meta.url), stdio: "ignore",
    env: {
      ...process.env, API_URL: urls[0], RPC_URL: base.config.RPC_URL, CHAIN_ID: "31337", HUB_ADDRESS: base.config.HUB_ADDRESS, USDC_ADDRESS: base.config.USDC_ADDRESS,
      ROBINHOOD_API_URL: urls[1], ROBINHOOD_RPC_URL: robinhood.config.RPC_URL, ROBINHOOD_HUB_ADDRESS: robinhood.config.HUB_ADDRESS, ROBINHOOD_USDC_ADDRESS: robinhood.config.USDC_ADDRESS,
    },
  });
  for (let i = 0; !(await fetch(origin).then((r) => r.ok, () => false)); i++) {
    assert.ok(i < 120, "the site did not start");
    await new Promise((r) => setTimeout(r, 500));
  }
  // An idle test chain makes no blocks, and an index that stands still counts as behind.
  loop = setInterval(() => {
    looping = looping.then(async () => {
      for (const m of [base, robinhood]) {
        if (now() - (await m.db.query("SELECT synced_time FROM chain_state")).rows[0].synced_time > 30) await m.client.mine({ blocks: 1 });
        await m.sync();
      }
    }).catch(() => {});
  }, 1_000);
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? "msedge" });
}, { timeout: 500_000 });

after(async () => {
  await browser?.close();
  site?.kill();
  clearInterval(loop);
  await looping;
  for (const api of apis) await api.close();
  for (const m of Object.values(markets)) await m.stop();
});

/** A wallet that starts on another network and has never heard of Robinhood's. */
async function visitor(account: PrivateKeyAccount, width = 1280) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, locale: "en-GB" });
  const wallet = { chainId: 1, known: [1, 31337], added: [] as any[], sent: [] as number[], connected: false, refuse: 0, refused: 0 };
  await context.exposeFunction("walletRequest", async ({ method, params }: { method: string; params?: any[] }) => {
    try {
      switch (method) {
        case "eth_requestAccounts": wallet.connected = true; return { result: [account.address] };
        case "eth_accounts": return { result: wallet.connected ? [account.address] : [] };
        case "eth_chainId": return { result: `0x${wallet.chainId.toString(16)}` };
        case "wallet_switchEthereumChain": {
          const id = Number(params![0].chainId);
          if (!wallet.known.includes(id)) throw Object.assign(new Error("Unrecognized chain"), { code: 4902 });
          wallet.chainId = id;
          return { result: null };
        }
        case "wallet_addEthereumChain":
          wallet.added.push(params![0]);
          wallet.known.push(Number(params![0].chainId));
          wallet.chainId = Number(params![0].chainId);
          wallet.refuse = 2;
          return { result: null };
        case "personal_sign": return { result: await account.signMessage({ message: { raw: params![0] as Hex } }) };
        case "wallet_requestPermissions": return { result: [{ parentCapability: "eth_accounts" }] };
        case "eth_sendTransaction": {
          if (wallet.refuse > 0) {
            wallet.refuse--;
            wallet.refused++;
            throw Object.assign(new Error("The requested account and/or method has not been authorized by the user."), { code: 4100 });
          }
          assert.equal(Number(params![0].chainId), wallet.chainId);
          const market = Object.values(markets).find((m) => m.config.CHAIN_ID === wallet.chainId)!;
          wallet.sent.push(wallet.chainId);
          return { result: (await market.send(account, { to: params![0].to, data: params![0].data })).transactionHash };
        }
        default: throw Object.assign(new Error(`unsupported ${method}`), { code: 4200 });
      }
    } catch (err: any) {
      return { error: { message: err.message, code: err.code } };
    }
  });
  await context.addInitScript(() => {
    const provider = {
      request: async (args: unknown) => {
        const { result, error } = await (window as any).walletRequest(args);
        if (error) throw Object.assign(new Error(error.message), { code: error.code });
        return result;
      },
    };
    const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: { info: { rdns: "test.wallet", name: "Test Wallet" }, provider } }));
    window.addEventListener("eip6963:requestProvider", announce);
    announce();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  page.on("pageerror", (e) => problems.push(`page error: ${e.message}`));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) problems.push(m.text()); });
  return { page, wallet, context };
}

const finished = async (page: Page, title: string, step: RegExp) => {
  const box = page.locator(".activity", { hasText: title }).and(page.locator(".done, .failed"));
  await box.waitFor();
  assert.match(await box.innerText(), step);
  await box.getByRole("button", { name: "Close" }).click();
};
const network = (page: Page) => page.getByRole("combobox", { name: "Network" });
const shown = (page: Page) => network(page).evaluate((s) => (s as HTMLSelectElement).selectedOptions[0]!.text);
const shot = (page: Page, name: string) => page.screenshot({ path: fileURLToPath(new URL(`${name}.png`, shots)), fullPage: true });
const fits = async (page: Page, name: string) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name} scrolls sideways`);

test("one website, two networks", { timeout: 300_000 }, async (t) => {
  const { page, wallet, context } = await visitor(buyer);

  await t.test("the visitor starts on Base and can switch, and the choice stays", async () => {
    await page.goto(origin);
    await page.getByText("RTX 4090").waitFor();
    assert.equal(await shown(page), "Base Sepolia");
    assert.equal(await page.getByText("RTX 5090").count(), 0);
    await network(page).selectOption("robinhood");
    await page.getByText("RTX 5090").waitFor();
    assert.equal(await page.getByText("RTX 4090").count(), 0);
    await page.reload();
    await page.getByText("RTX 5090").waitFor();
    assert.equal(await shown(page), "Robinhood Chain Testnet");
    await shot(page, "networks-market");
  });

  await t.test("a purchase on Robinhood adds the network to the wallet and pays there only", async () => {
    await page.getByRole("banner").getByRole("button", { name: "Connect wallet" }).click();
    await page.getByRole("button", { name: "Test Wallet" }).click();
    await finished(page, "Connect Test Wallet", /signed in/);
    await page.getByRole("link", { name: "My rentals" }).click();
    await page.getByRole("button", { name: "Get 100 test USDC" }).click();
    await finished(page, "Get test USDC", /Done/);
    assert.deepEqual([wallet.refused, wallet.sent.length], [2, 1]); // refused twice, then sent once
    assert.deepEqual([wallet.added.length, wallet.added[0].chainId, wallet.added[0].chainName], [1, "0xb626", "Robinhood Chain Testnet"]);
    assert.deepEqual(wallet.added[0].blockExplorerUrls, ["https://explorer.testnet.chain.robinhood.com"]);
    await page.getByRole("link", { name: "Market", exact: true }).click();
    await page.getByRole("link", { name: /RTX 5090/ }).click();
    await page.waitForURL(/\/offers\/robinhood-1$/);
    await page.getByRole("button", { name: "Reserve for 1 USDC" }).click();
    await finished(page, "Reserve offer 1", /Done/);
    assert.deepEqual([...new Set(wallet.sent)], [46630]);
    const offers = await Promise.all([markets.base, markets.robinhood].map((m) => m.chain.getOffer(1n)));
    assert.deepEqual(offers.map((o) => o.state), ["Open", "Reserved"]);
    assert.match(await page.getByRole("link", { name: "View transaction" }).first().getAttribute("href") ?? "", /^https:\/\/explorer\.testnet\.chain\.robinhood\.com\/tx\/0x/);
    await shot(page, "networks-offer");
  });

  await t.test("a link to a Base offer opens on Base, with its own sign-in", async () => {
    await page.goto(`${origin}/offers/1`);
    await page.getByRole("heading", { name: "RTX 4090" }).waitFor();
    assert.equal(await shown(page), "Base Sepolia");
    await page.getByRole("button", { name: "Sign in to continue" }).waitFor();
    await page.goto(`${origin}/about`); // the next page stays on the offer's network
    assert.equal(await shown(page), "Base Sepolia");
    const contracts = await page.locator("main dl a").evaluateAll((all) => all.map((a) => a.getAttribute("title")));
    assert.deepEqual(contracts, [markets.base, markets.robinhood].flatMap((m) => [m.config.HUB_ADDRESS, m.config.USDC_ADDRESS]));
    await shot(page, "networks-about");
    await page.goto(`${origin}/offers/robinhood-1`);
    await page.getByRole("button", { name: "Pay 10 USDC" }).waitFor(); // still signed in there
  });

  await t.test("a GPU reserved on one network cannot be reserved on the other", async () => {
    const { robinhood, base } = markets;
    await robinhood.mint(buyer.address, 10_000_000n);
    await robinhood.sendAll(buyer, await robinhood.call("POST", "/v1/offers/2/reserve", await robinhood.signIn(buyer)));
    const sent = wallet.sent.length;
    await page.goto(`${origin}/offers/2`);
    await page.getByRole("button", { name: "Sign in to continue" }).click();
    await finished(page, "Sign in", /signed in/);
    await page.getByRole("button", { name: "Reserve for 1 USDC" }).click();
    await finished(page, "Reserve offer 2", /already booked at that time on another network/);
    assert.equal(wallet.sent.length, sent); // nothing was paid
    assert.equal((await base.chain.getOffer(2n)).state, "Open");
  });

  await t.test("an unknown network's offer is not found, and disconnecting signs out everywhere", async () => {
    assert.equal((await fetch(`${origin}/offers/mainnet-1`)).status, 404);
    await page.getByRole("banner").getByRole("button").click();
    await page.getByRole("button", { name: "Disconnect" }).click();
    await page.getByRole("banner").getByRole("button", { name: "Connect wallet" }).waitFor();
    assert.equal(await page.evaluate(() => sessionStorage.length + localStorage.length), 0);
  });
  await context.close();

  await t.test("the network can be switched on a phone", async () => {
    const phone = await visitor(buyer, 375);
    await phone.page.goto(origin);
    await network(phone.page).selectOption("robinhood");
    await phone.page.getByText("RTX 5090").or(phone.page.getByText("RTX A6000")).or(phone.page.getByText(/No GPU time/)).first().waitFor();
    assert.equal(await shown(phone.page), "Robinhood Chain Testnet");
    await fits(phone.page, "market");
    await shot(phone.page, "networks-phone");
    await phone.context.close();
  });

  await t.test("the browser reported no script errors or blocked content", () => assert.deepEqual(problems, []));
});
