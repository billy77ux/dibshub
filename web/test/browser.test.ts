import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { chromium, type Browser, type Page } from "playwright-core";
import { hexToString, type Hex } from "viem";
import { start } from "../../api/test/harness.ts";
import { buildApp } from "../../api/src/app.ts";

// The production build in a real browser, against the real Step 2 API, Postgres and contract on a local chain. The
// wallet is a stand-in that signs with throwaway keys. Run `npm run build` first.

let h: Awaited<ReturnType<typeof start>>;
let api: Awaited<ReturnType<typeof buildApp>>;
let site: ChildProcess, browser: Browser, origin: string, rpc: string;
let loop: ReturnType<typeof setInterval>, looping: Promise<unknown> = Promise.resolve();
const problems: string[] = [];
const shots = new URL("./screenshots/", import.meta.url);

const freePort = () => new Promise<number>((resolve) => {
  const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address() as AddressInfo; s.close(() => resolve(port)); });
});

before(async () => {
  mkdirSync(shots, { recursive: true });
  h = await start();
  await h.sync();
  rpc = h.config.BASE_SEPOLIA_RPC_URL;
  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  api = await buildApp({ db: h.db, chain: h.chain, config: { ...h.config, PUBLIC_URL: origin, CORS_ORIGINS: [origin] } });
  await api.listen({ port: 0, host: "127.0.0.1" });
  const apiUrl = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
  site = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--port", String(port), "--hostname", "127.0.0.1"], {
    cwd: new URL("..", import.meta.url), stdio: "ignore",
    env: { ...process.env, API_URL: apiUrl, RPC_URL: rpc, CHAIN_ID: "31337", HUB_ADDRESS: h.config.HUB_ADDRESS, USDC_ADDRESS: h.config.USDC_ADDRESS, OWNER_NAME: "Test Owner", X_URL: "https://x.com/dibs_test", TELEGRAM_URL: "https://t.me/dibs_test" },
  });
  for (let i = 0; !(await fetch(origin).then((r) => r.ok, () => false)); i++) {
    assert.ok(i < 120, "the site did not start");
    await new Promise((r) => setTimeout(r, 500));
  }
  loop = setInterval(() => { looping = looping.then(() => h.sync()).then(() => h.tickReporter()).catch(() => {}); }, 700);
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? "msedge" });
}, { timeout: 300_000 });

after(async () => {
  await browser?.close();
  site?.kill();
  clearInterval(loop);
  await looping;
  await api?.close();
  await h?.stop();
});

/** A browser page with an installed wallet that approves everything, unless `reject` is set. */
async function visitor(account: typeof h.owner, options: { chainId?: number; width?: number } = {}) {
  const context = await browser.newContext({ viewport: { width: options.width ?? 1280, height: 900 }, locale: "en-GB", permissions: ["clipboard-read", "clipboard-write"] });
  const wallet = { chainId: options.chainId ?? 31337, reject: false, connected: false, sent: [] as Hex[], signed: [] as string[] };
  await context.exposeFunction("walletRequest", async ({ method, params }: { method: string; params?: any[] }) => {
    try {
      const refuse = () => { if (wallet.reject) throw Object.assign(new Error("User rejected"), { code: 4001 }); };
      switch (method) {
        case "eth_requestAccounts": refuse(); wallet.connected = true; return { result: [account.address.toLowerCase()] };
        case "eth_accounts": return { result: wallet.connected ? [account.address.toLowerCase()] : [] };
        case "eth_chainId": return { result: `0x${wallet.chainId.toString(16)}` };
        case "wallet_switchEthereumChain": wallet.chainId = Number(params![0].chainId); return { result: null };
        case "personal_sign": refuse(); wallet.signed.push(hexToString(params![0])); return { result: await account.signMessage({ message: { raw: params![0] } }) };
        case "eth_sendTransaction": {
          refuse();
          assert.equal(wallet.chainId, 31337);
          const { to, data } = params![0];
          const hash = (await h.send(account, { to, data })).transactionHash;
          wallet.sent.push(hash);
          return { result: hash };
        }
        default: throw new Error(`unexpected ${method}`);
      }
    } catch (err: any) {
      return { error: { message: err.message, code: err.code } };
    }
  });
  await context.addInitScript(() => {
    const provider = {
      async request(args: unknown) {
        const { result, error } = await (window as any).walletRequest(args);
        if (error) throw Object.assign(new Error(error.message), { code: error.code });
        return result;
      },
      on() {}, removeListener() {},
    };
    const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: { info: { uuid: "1", name: "Test Wallet", rdns: "test.wallet", icon: "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>" }, provider } }));
    window.addEventListener("eip6963:requestProvider", announce);
    announce();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  page.on("pageerror", (e) => problems.push(`page error: ${e.message}`));
  // Failed requests are part of some tests. Anything else on the console, such as a blocked script, is a bug.
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) problems.push(m.text()); });
  return { page, wallet, context };
}

const go = (page: Page, path: string) => page.goto(origin + path);
const finished = async (page: Page, title: string, step = "Done") => {
  const box = page.locator(".activity", { hasText: title }).and(page.locator(".done, .failed"));
  await box.waitFor();
  assert.match(await box.innerText(), new RegExp(step));
  await box.getByRole("button", { name: "Close" }).click();
};
async function connect(page: Page) {
  await page.getByRole("banner").getByRole("button", { name: "Connect wallet" }).click();
  await page.getByRole("button", { name: "Test Wallet" }).click();
  await finished(page, "Connect Test Wallet", "signed in");
}
const shot = (page: Page, name: string) => page.screenshot({ path: new URL(`${name}.png`, shots).pathname.replace(/^\/(\w:)/, "$1"), fullPage: true });
/** Fails when a page is wider than the screen. */
const fits = async (page: Page, name: string) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name} scrolls sideways`);
const localInput = (page: Page, seconds: number) => page.evaluate((s) => {
  const d = new Date(s * 1000 - new Date().getTimezoneOffset() * 60_000);
  return d.toISOString().slice(0, 16);
}, seconds);

test("the whole marketplace, from application to settlement", { timeout: 240_000 }, async (t) => {
  const [operator, buyer] = await Promise.all([h.wallet(), h.wallet()]);
  await h.mint(operator.address, 50_000_000n);
  await h.sendAll(h.owner, await h.call("POST", "/v1/admin/reporter", await h.signIn(h.owner), { address: h.reporter.address }));
  const [op, own, buy] = await Promise.all([visitor(operator), visitor(h.owner), visitor(buyer)]);
  let startTime = 0;

  await t.test("a wallet connects, signs in and stays signed in after a reload", async () => {
    await go(op.page, "/");
    await op.page.getByText("No GPU time is on offer right now").waitFor();
    await shot(op.page, "market-empty");
    await connect(op.page);
    assert.match(op.wallet.signed[0]!, new RegExp(`^${origin.slice(7)} wants you to sign in`));
    await go(op.page, "/operator");
    await op.page.getByRole("heading", { name: "Apply to become an operator" }).waitFor();
    assert.equal(await op.page.getByRole("link", { name: "Admin" }).count(), 0);
  });

  await t.test("a person applies and the owner approves them on chain", async () => {
    await op.page.getByLabel("Name or company").fill("Night Shift GPUs <b>x</b>");
    await op.page.getByLabel("How to contact you").fill("ops@example.com");
    await op.page.getByLabel("Your hardware").fill("One RTX 4090 in a home rack");
    await op.page.getByRole("button", { name: "Send application" }).click();
    await finished(op.page, "Apply as an operator", "Saved");
    await op.page.getByText("Your application is being reviewed").waitFor();

    await go(own.page, "/admin");
    await own.page.getByRole("main").getByRole("button", { name: "Connect wallet" }).click();
    await own.page.getByRole("button", { name: "Test Wallet" }).click();
    await finished(own.page, "Connect Test Wallet", "signed in");
    await own.page.getByText("Night Shift GPUs <b>x</b>").waitFor(); // shown as text, not markup
    await own.page.getByRole("button", { name: "Approve", exact: true }).click();
    await finished(own.page, "Approve operator");
    assert.equal(await h.hubCall("approvedOperators", [operator.address]), true);
    await shot(own.page, "admin");
  });

  await t.test("the operator registers a GPU and creates an offer", async () => {
    await op.page.reload();
    await op.page.getByLabel("Model").fill("RTX 4090");
    await op.page.getByLabel("Memory in GB").fill("24");
    await op.page.getByLabel("Region").fill("Lagos");
    await op.page.getByLabel("Hardware ID").fill("GPU-1");
    await op.page.getByRole("button", { name: "Register GPU" }).click();
    await finished(op.page, "Register GPU", "Saved");
    startTime = Math.ceil((Date.now() / 1000 + 3600) / 60) * 60;
    await op.page.getByLabel("Start").fill(await localInput(op.page, startTime));
    await op.page.getByLabel("End", { exact: true }).fill(await localInput(op.page, startTime + 7200));
    await op.page.getByLabel("Rental in USDC").fill("12.50");
    await op.page.getByLabel("Reservation fee in USDC").fill("1.25");
    await op.page.getByText("2.50 USDC deposit").waitFor();
    await shot(op.page, "operator");
    await op.page.getByRole("button", { name: "Create offer" }).click();
    await finished(op.page, "Create offer");
    assert.equal(await h.usdcOf(h.config.HUB_ADDRESS), 2_500_000n);
    assert.equal(op.wallet.sent.length, 2); // approval, then the offer
  });

  await t.test("a buyer on another network reserves, after getting test USDC", async () => {
    await go(buy.page, "/");
    await buy.page.getByRole("link", { name: /RTX 4090/ }).waitFor();
    await shot(buy.page, "market");
    await buy.page.getByLabel("Search").fill("h100");
    await buy.page.getByText("No open offer matches").waitFor();
    await buy.page.getByLabel("Search").fill("4090 lagos");
    await connect(buy.page);
    await buy.page.getByRole("link", { name: /RTX 4090/ }).click();

    await buy.page.getByRole("button", { name: "Reserve for 1.25 USDC" }).click();
    await finished(buy.page, "Reserve offer 1", "does not hold enough test USDC");
    assert.equal(buy.wallet.sent.length, 0);
    await go(buy.page, "/reservations");
    buy.wallet.chainId = 1; // the app must move it to the test network first
    await buy.page.getByRole("button", { name: "Get 100 test USDC" }).click();
    await finished(buy.page, "Get test USDC");
    assert.equal(buy.wallet.chainId, 31337);

    await go(buy.page, "/offers/1");
    buy.wallet.reject = true;
    await buy.page.getByRole("button", { name: "Reserve for 1.25 USDC" }).click();
    await finished(buy.page, "Reserve offer 1", "You cancelled this in your wallet");
    buy.wallet.reject = false;
    await buy.page.getByRole("button", { name: "Reserve for 1.25 USDC" }).click();
    await finished(buy.page, "Reserve offer 1");
    assert.equal(await h.usdcOf(buyer.address), 98_750_000n);
  });

  await t.test("the buyer pays, and an outsider is not offered anything to press", async () => {
    await go(own.page, "/offers/1");
    await own.page.getByText("Reserved", { exact: true }).first().waitFor();
    assert.equal(await own.page.getByRole("button", { name: /Pay|Settle|Cancel/ }).count(), 0);
    await buy.page.getByRole("button", { name: "Pay 12.50 USDC" }).click();
    await finished(buy.page, "Pay for offer 1");
    assert.equal(await h.usdcOf(buyer.address), 86_250_000n);
  });

  await t.test("the buyer creates an access request", async () => {
    await buy.page.getByLabel("Public key").fill(`ssh-ed25519 ${"A".repeat(68)} me@pc`);
    await buy.page.getByRole("button", { name: "Sign access request" }).click();
    await buy.page.getByText("$request = '").waitFor();
    assert.match(buy.wallet.signed.at(-1)!, new RegExp(`^DibsHub SSH access \\| chain 31337 \\| contract ${h.config.HUB_ADDRESS} \\| offer 1 \\| key ssh-ed25519 A+ \\| issued \\d+$`));
    await shot(buy.page, "offer-paid");
  });

  await t.test("an undelivered rental is settled in full favour of the buyer", async () => {
    await looping;
    await h.warp(startTime + 601);
    await Promise.all([buy, own].map((v) => v.context.clock.install({ time: (startTime + 610) * 1000 })));
    await buy.page.reload();
    await buy.page.getByText("Not delivered", { exact: true }).waitFor();
    await buy.page.getByRole("button", { name: "Settle" }).click();
    await finished(buy.page, "Settle offer 1");
    await buy.page.getByText("16.25 USDC to the buyer").waitFor(); // 1.25 + 12.50 + the 2.50 deposit
    assert.equal(await h.usdcOf(buyer.address), 102_500_000n);
    assert.equal(await h.usdcOf(h.config.HUB_ADDRESS), 0n);
    await shot(buy.page, "offer-settled");
  });

  await t.test("revoking stops new offers and the admin can change the deposit", async () => {
    await go(own.page, "/admin");
    await own.page.getByLabel("New deposit").fill("12.5");
    await own.page.getByRole("button", { name: "Change deposit" }).click();
    await finished(own.page, "Change the deposit");
    assert.equal(await h.hubCall("depositBps", []), 1250);
    await own.page.getByRole("button", { name: "Revoke", exact: true }).click();
    await finished(own.page, "Revoke operator");
    await op.page.reload();
    await op.page.getByText("Your approval was withdrawn").waitFor();
    assert.equal(await op.page.getByRole("button", { name: "Create offer" }).count(), 0);
  });

  await t.test("a tampered API answer never reaches the wallet", async () => {
    const sent = own.wallet.sent.length;
    await own.page.route("**/approve", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      const response = await route.fetch();
      const body = await response.json();
      body.transactions[0].data = body.transactions[0].data.replace(operator.address.slice(2).toLowerCase(), "66".repeat(20));
      await route.fulfill({ response, json: body });
    });
    await own.page.getByRole("button", { name: "Approve", exact: true }).click();
    await finished(own.page, "Approve operator", "Stopped before opening your wallet");
    assert.equal(own.wallet.sent.length, sent);
  });

  await t.test("signing out ends the session, and every page fits a phone", async () => {
    await op.page.setViewportSize({ width: 360, height: 780 });
    for (const [path, name] of [["/operator", "phone-operator"], ["/offers/1", "phone-offer"], ["/", "phone-market"]] as const) {
      await go(op.page, path);
      await op.page.waitForLoadState("networkidle");
      await fits(op.page, name);
      await shot(op.page, name);
    }
    await op.page.setViewportSize({ width: 1280, height: 900 });
    await op.page.emulateMedia({ colorScheme: "dark" });
    await go(op.page, "/offers/1");
    await op.page.getByRole("heading", { name: "History" }).waitFor();
    await shot(op.page, "dark-offer");
    await op.page.getByRole("banner").getByRole("button").click();
    await op.page.getByRole("button", { name: "Disconnect" }).click();
    await go(op.page, "/reservations");
    await op.page.getByText("Sign in to see the GPU time you reserved").waitFor();
    assert.equal(await op.page.evaluate(() => sessionStorage.length + localStorage.length), 0);
  });

  await t.test("the browser reported no script errors or blocked content", () => assert.deepEqual(problems, []));
});

test("the About and Contact pages say who runs the site", async () => {
  for (const width of [1280, 375]) {
    const { page, context } = await visitor(await h.wallet(), { width });
    await go(page, "/");
    await page.getByRole("contentinfo").getByRole("link", { name: "About" }).click();
    await page.getByRole("heading", { name: "About DibsHub" }).waitFor();
    await page.getByText("It is run by Test Owner").waitFor();
    await fits(page, "about");
    await shot(page, `about-${width}`);
    await page.getByRole("link", { name: "Contact us" }).click();
    await page.getByRole("heading", { name: "Contact", exact: true }).waitFor();
    const links = page.getByRole("link", { name: "@dibs_test" });
    assert.deepEqual(await links.evaluateAll((all) => all.map((a) => a.getAttribute("href"))), ["https://x.com/dibs_test", "https://t.me/dibs_test"]);
    await fits(page, "contact");
    await shot(page, `contact-${width}`);
    await context.close();
  }
});

test("a site the API does not allow says what to change", async () => {
  const page = await browser.newPage();
  await page.goto(origin.replace("127.0.0.1", "localhost"));
  await page.getByText(/CORS_ORIGINS on the API contains http:\/\/localhost/).waitFor();
  await page.close();
});

test("security headers are set and other addresses are not found", async () => {
  const [a, b] = await Promise.all([fetch(origin), fetch(origin)]);
  const policy = a.headers.get("content-security-policy")!;
  assert.match(policy, /default-src 'none'.*frame-ancestors 'none'/);
  assert.doesNotMatch(policy, /unsafe/);
  assert.notEqual(policy, b.headers.get("content-security-policy"));
  assert.equal(a.headers.get("x-powered-by"), null);
  assert.equal((await fetch(`${origin}/offers/abc`)).status, 404);
  assert.equal((await fetch(`${origin}/nope`)).status, 404);
});
