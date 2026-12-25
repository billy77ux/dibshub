"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { BaseError, createPublicClient, encodeFunctionData, http, type Address, type Hex, type PublicClient } from "viem";
import { parseSiweMessage } from "viem/siwe";
import { usdcAbi } from "../lib/abi.ts";
import { ApiError, callApi, type HubConfig, type RequestOptions } from "../lib/api.ts";
import { NETWORK_COOKIE, type AppConfig, type NetworkKey } from "../lib/config.ts";
import { checkTransactions, contractReason, type Expected, type UnsignedTx } from "../lib/transactions.ts";
import { accountOf, discoverWallets, ensureNetwork, sendTransaction, signMessage, walletMessage, type Wallet } from "../lib/wallet.ts";

interface Session { token: string; address: Address; expiresAt: string }
export interface Activity { title: string; step: string; status: "running" | "done" | "failed"; txs: Hex[] }

export interface Network { key: NetworkKey; name: string }

interface Context {
  config: AppConfig;
  networks: Network[];
  switchNetwork(key: NetworkKey): void;
  client: PublicClient;
  hub: HubConfig | null;
  hubError: string | null;
  wallets: Wallet[];
  wallet: Wallet | null;
  address: Address | null;
  session: Session | null;
  isOwner: boolean;
  activity: Activity | null;
  busy: boolean;
  /** Goes up after every action, so lists load again. */
  version: number;
  connect(wallet: Wallet): Promise<void>;
  signIn(): Promise<void>;
  disconnect(): Promise<void>;
  api<T>(path: string, options?: RequestOptions): Promise<T>;
  /** Asks the API to prepare transactions, checks them, sends them from the wallet and waits until the API has seen them. */
  transact(title: string, path: string, body: unknown, expected: Expected): Promise<boolean>;
  /** An API change that needs no transaction. */
  submit(title: string, path: string, body: unknown): Promise<boolean>;
  mintTestUsdc(amount: bigint): Promise<boolean>;
  sign(message: string): Promise<Hex>;
  dismiss(): void;
}

const AppContext = createContext<Context | null>(null);
export const useApp = () => useContext(AppContext)!;

/** Each network has its own marketplace API, so a visitor signs in to each one. */
const SESSION = "dibshub.session.";
const forgetSessions = () => {
  for (const key of Object.keys(sessionStorage)) if (key.startsWith("dibshub.session")) sessionStorage.removeItem(key);
};
const WALLET = "dibshub.wallet";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function readSession(network: NetworkKey, address: Address): Session | null {
  try {
    const s = JSON.parse(sessionStorage.getItem(SESSION + network) ?? "null") as Session | null;
    return s && s.address === address && Date.parse(s.expiresAt) > Date.now() ? s : null;
  } catch {
    return null;
  }
}

export function AppProvider({ config, networks, children }: { config: AppConfig; networks: Network[]; children: ReactNode }) {
  const client = useMemo(() => createPublicClient({ transport: http(config.rpcUrl, { timeout: 15_000 }), pollingInterval: 2_000 }) as PublicClient, [config.rpcUrl]);
  const [hub, setHub] = useState<HubConfig | null>(null);
  const [hubError, setHubError] = useState<string | null>(null);
  const [wallets, setWallets] = useState<Wallet[]>([]);
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [address, setAddress] = useState<Address | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [activity, setActivity] = useState<Activity | null>(null);
  const [version, setVersion] = useState(0);
  const running = useRef(false);

  useEffect(() => discoverWallets(setWallets), []);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const c = await callApi<HubConfig>(config.apiUrl, "/v1/config");
        if (!live) return;
        const matches = c.chainId === config.chainId && c.hub === config.hub && c.usdc === config.usdc;
        setHub(matches ? c : null);
        setHubError(matches ? null : "The API uses a different contract, token or network than this app. Payments are switched off.");
      } catch (err) {
        if (!live) return;
        setHubError(err instanceof ApiError && err.code === "unreachable"
          ? `The marketplace API cannot be reached from this site. If you run DibsHub, check that CORS_ORIGINS on the API contains ${location.origin}.`
          : (err as Error).message);
        timer = setTimeout(load, 10_000);
      }
    };
    void load();
    return () => { live = false; clearTimeout(timer); };
  }, [config, version]);

  const adopt = useCallback((next: Address | null) => {
    setAddress(next);
    setSession(next ? readSession(config.key, next) : null);
  }, [config.key]);

  // Reconnects quietly to the wallet used last time. eth_accounts never opens a wallet window.
  useEffect(() => {
    if (wallet) return;
    const last = wallets.find((w) => w.id === localStorage.getItem(WALLET));
    if (!last) return;
    let live = true;
    accountOf(last.provider, false).then((a) => {
      if (!live || !a) return;
      setWallet(last);
      adopt(a);
    }).catch(() => {});
    return () => { live = false; };
  }, [wallets, wallet, adopt]);

  useEffect(() => {
    if (!wallet) return;
    const changed = () => void accountOf(wallet.provider, false).then(adopt).catch(() => adopt(null));
    wallet.provider.on?.("accountsChanged", changed);
    return () => wallet.provider.removeListener?.("accountsChanged", changed);
  }, [wallet, adopt]);

  const api = useCallback(async <T,>(path: string, options: RequestOptions = {}): Promise<T> => {
    try {
      return await callApi<T>(config.apiUrl, path, options);
    } catch (err) {
      if (options.token && err instanceof ApiError && err.status === 401) {
        sessionStorage.removeItem(SESSION + config.key);
        setSession(null);
        throw new ApiError(401, "session_expired", "Your sign-in has expired. Sign in again.");
      }
      throw err;
    }
  }, [config]);

  /** Runs one action at a time and shows its progress. */
  const run = useCallback(async (title: string, work: (step: (s: string) => void, sent: (h: Hex) => void) => Promise<string>): Promise<boolean> => {
    if (running.current) return false;
    running.current = true;
    setActivity({ title, step: "Preparing", status: "running", txs: [] });
    const update = (change: Partial<Activity>) => setActivity((a) => (a ? { ...a, ...change } : a));
    try {
      const done = await work((step) => update({ step }), (hash) => setActivity((a) => (a ? { ...a, txs: [...a.txs, hash] } : a)));
      update({ step: done, status: "done" });
      return true;
    } catch (err) {
      update({ step: err instanceof ApiError ? err.message : walletMessage(err), status: "failed" });
      return false;
    } finally {
      running.current = false;
      setVersion((v) => v + 1);
    }
  }, []);

  const signInWith = useCallback(async (w: Wallet, who: Address, step: (s: string) => void) => {
    const { challengeId, message } = await callApi<{ challengeId: string; message: string }>(config.apiUrl, "/v1/auth/challenge", { method: "POST", body: { address: who } });
    const siwe = parseSiweMessage(message);
    if (siwe.address !== who || siwe.chainId !== config.chainId) throw new Error("The API sent a sign-in message for another wallet or network.");
    // On a real site the message must name this site. Wallets warn about a mismatch, and people should not learn to ignore that.
    if (siwe.domain !== location.host && location.hostname !== "localhost") {
      throw new Error(`The API is set up for ${siwe.domain}, not ${location.host}. Set PUBLIC_URL on the API to ${location.origin}.`);
    }
    step("Sign the message in your wallet. It is free and sends no transaction");
    const signature = await signMessage(w.provider, who, message);
    const s = await callApi<Session>(config.apiUrl, "/v1/auth/session", { method: "POST", body: { challengeId, signature } });
    if (s.address !== who) throw new Error("The API signed in another wallet.");
    sessionStorage.setItem(SESSION + config.key, JSON.stringify(s));
    setSession(s);
    return "You are signed in";
  }, [config]);

  const connect = async (w: Wallet) => {
    await run(`Connect ${w.name}`, async (step) => {
      step("Approve the connection in your wallet");
      const a = await accountOf(w.provider, true);
      if (!a) throw new Error("The wallet did not share an account.");
      setWallet(w);
      adopt(a);
      localStorage.setItem(WALLET, w.id);
      return readSession(config.key, a) ? "Connected" : signInWith(w, a, step);
    });
  };
  const signIn = async () => {
    if (wallet && address) await run("Sign in", (step) => signInWith(wallet, address, step));
  };
  const disconnect = async () => {
    if (session) void callApi(config.apiUrl, "/v1/auth/session", { method: "DELETE", token: session.token }).catch(() => {});
    forgetSessions();
    localStorage.removeItem(WALLET);
    setSession(null);
    setAddress(null);
    setWallet(null);
  };

  /** Tries the call without sending it, so problems show here and not as a failed transaction. */
  const rehearse = async (from: Address, to: Address, data: Hex) => {
    for (let attempt = 1; ; attempt++) {
      try {
        await client.call({ account: from, to, data });
        return;
      } catch (err) {
        const revert = err instanceof BaseError ? err.walk((e) => typeof (e as any).data === "string" || typeof (e as any).data?.data === "string") as any : null;
        const reason = contractReason(typeof revert?.data === "string" ? revert.data : revert?.data?.data);
        // A public RPC node can be a block behind the one that confirmed the approval.
        if (attempt === 3) throw new Error(reason ?? "The network could not check this transaction. Try again in a moment.");
        await sleep(2_000);
      }
    }
  };

  const send = async (txs: Pick<UnsignedTx, "description" | "to" | "data">[], step: (s: string) => void, sent: (h: Hex) => void) => {
    if (!wallet || !address) throw new Error("Connect your wallet first.");
    if ((await accountOf(wallet.provider, false)) !== address) throw new Error("Your wallet switched accounts. Check the account and try again.");
    step("Checking the network");
    await ensureNetwork(wallet.provider, config);
    if ((await client.getBalance({ address })) === 0n) throw new Error(`This wallet has no test ETH on ${config.name} to pay the network fee. Get some from a faucet first.`);
    let block = 0n;
    for (const [i, tx] of txs.entries()) {
      const count = txs.length > 1 ? ` (${i + 1} of ${txs.length})` : "";
      step(`Checking${count}`);
      await rehearse(address, tx.to, tx.data);
      step(`Confirm in your wallet${count}: ${tx.description}`);
      const hash: Hex = await sendTransaction(wallet.provider, config, address, tx, { onAsk: () => step(`Allow this site to use ${config.name} in your wallet${count}`) });
      sent(hash);
      step(`Waiting for the network${count}`);
      let replaced = "";
      const receipt = await client.waitForTransactionReceipt({ hash, timeout: 180_000, onReplaced: (r) => { replaced = r.reason; } });
      if (replaced === "cancelled" || replaced === "replaced") throw new Error("You replaced this transaction in your wallet, so it did not run.");
      if (receipt.status !== "success") throw new Error("The transaction failed on the network. Only the network fee was spent.");
      block = receipt.blockNumber;
    }
    return block;
  };

  const transact: Context["transact"] = (title, path, body, expected) => run(title, async (step, sent) => {
    if (!session) throw new Error("Sign in first.");
    if (!hub) throw new Error(hubError ?? "Still loading. Try again in a moment.");
    const { transactions } = await api<{ transactions: UnsignedTx[] }>(path, { method: "POST", token: session.token, body: body ?? {} });
    checkTransactions(transactions, expected, config);
    const block = await send(transactions, step, sent);
    step("Confirmed. Waiting for the marketplace to show it");
    for (let i = 0; i < 45; i++) {
      const { syncedBlock } = await callApi<{ syncedBlock: number }>(config.apiUrl, "/health").catch(() => ({ syncedBlock: 0 }));
      if (BigInt(syncedBlock) >= block) return "Done";
      await sleep(2_000);
    }
    return "Confirmed on the network. The marketplace will show it shortly";
  });

  const submit: Context["submit"] = (title, path, body) => run(title, async (step) => {
    if (!session) throw new Error("Sign in first.");
    step("Saving");
    await api(path, { method: "POST", token: session.token, body });
    return "Saved";
  });

  const mintTestUsdc: Context["mintTestUsdc"] = (amount) => run("Get test USDC", async (step, sent) => {
    if (!address) throw new Error("Connect your wallet first.");
    const data = encodeFunctionData({ abi: usdcAbi, functionName: "mint", args: [address, amount] });
    await send([{ description: "Mint test USDC", to: config.usdc, data }], step, sent);
    return "Done";
  });

  const switchNetwork = (key: NetworkKey) => {
    document.cookie = `${NETWORK_COOKIE}=${key}; path=/; max-age=31536000; samesite=lax${location.protocol === "https:" ? "; secure" : ""}`;
    // A full page load, because the security policy, the API and the contract all change.
    if (location.pathname.startsWith("/offers/")) location.assign("/");
    else location.reload();
  };

  const sign = async (message: string) => {
    if (!wallet || !address) throw new Error("Connect your wallet first.");
    return signMessage(wallet.provider, address, message);
  };

  return (
    <AppContext.Provider value={{
      config, networks, switchNetwork, client, hub, hubError, wallets, wallet, address, session, isOwner: !!hub && hub.owner === address,
      activity, busy: activity?.status === "running", version, connect, signIn, disconnect, api, transact, submit, mintTestUsdc, sign,
      dismiss: () => setActivity(null),
    }}>
      {children}
    </AppContext.Provider>
  );
}
