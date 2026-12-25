import { getAddress, stringToHex, type Address, type Hex } from "viem";
import type { AppConfig } from "./config.ts";

export interface Provider {
  request(args: { method: string; params?: unknown[] }): Promise<any>;
  on?(event: string, listener: (arg: any) => void): void;
  removeListener?(event: string, listener: (arg: any) => void): void;
}
export interface Wallet { id: string; name: string; icon: string | null; provider: Provider }

/** Finds installed wallets (EIP-6963), with window.ethereum as the fallback for older wallets and wallet apps on phones. */
export function discoverWallets(onChange: (wallets: Wallet[]) => void): () => void {
  const found = new Map<string, Wallet>();
  const announce = (event: Event) => {
    const { info, provider } = (event as CustomEvent).detail ?? {};
    if (typeof info?.rdns !== "string" || typeof provider?.request !== "function") return;
    const icon = typeof info.icon === "string" && info.icon.startsWith("data:image/") ? info.icon : null;
    found.delete("injected");
    found.set(info.rdns, { id: info.rdns, name: String(info.name), icon, provider });
    onChange([...found.values()]);
  };
  window.addEventListener("eip6963:announceProvider", announce);
  window.dispatchEvent(new Event("eip6963:requestProvider"));
  const timer = setTimeout(() => {
    const provider = (window as any).ethereum as Provider | undefined;
    if (found.size || !provider) return;
    found.set("injected", { id: "injected", name: "Browser wallet", icon: null, provider });
    onChange([...found.values()]);
  }, 500);
  return () => {
    clearTimeout(timer);
    window.removeEventListener("eip6963:announceProvider", announce);
  };
}

export async function accountOf(provider: Provider, ask: boolean): Promise<Address | null> {
  const accounts = await provider.request({ method: ask ? "eth_requestAccounts" : "eth_accounts" });
  return accounts?.[0] ? getAddress(accounts[0]) : null;
}

export const signMessage = (provider: Provider, address: Address, message: string): Promise<Hex> =>
  provider.request({ method: "personal_sign", params: [stringToHex(message), address] });

/** Moves the wallet to the test network, adding it if the wallet does not know it, and checks that it really moved. */
export async function ensureNetwork(provider: Provider, config: Pick<AppConfig, "chainId" | "rpcUrl" | "name" | "explorer">): Promise<void> {
  const current = async () => Number(await provider.request({ method: "eth_chainId" }));
  if ((await current()) === config.chainId) return;
  const chainId = `0x${config.chainId.toString(16)}`;
  try {
    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
  } catch (err: any) {
    if (codeOf(err) !== 4902) throw err;
    await provider.request({
      method: "wallet_addEthereumChain",
      params: [{
        chainId, chainName: config.name, rpcUrls: [config.rpcUrl], blockExplorerUrls: [config.explorer],
        nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      }],
    });
  }
  if ((await current()) !== config.chainId) throw new Error(`Switch your wallet to ${config.name} and try again.`);
}

const codeOf = (err: any) => err?.data?.originalError?.code ?? err?.code;

/**
 * Asks the wallet to send one transaction. A wallet can refuse with code 4100, before it shows or sends anything, when it
 * has not linked the account to this site on a network it only just added. Then this asks for access and tries again.
 */
export async function sendTransaction(
  provider: Provider, config: Parameters<typeof ensureNetwork>[1], from: Address, tx: { to: Address; data: Hex },
  { onAsk = () => {}, pause = 1_000 }: { onAsk?: () => void; pause?: number } = {},
): Promise<Hex> {
  // The contracts can have the same address on two networks, so the transaction names its network.
  const params = [{ from, to: tx.to, data: tx.data, value: "0x0", chainId: `0x${config.chainId.toString(16)}` }];
  const fixes = [
    () => new Promise((resolve) => setTimeout(resolve, pause)),
    () => provider.request({ method: "wallet_requestPermissions", params: [{ eth_accounts: {} }] }),
  ];
  for (const fix of [...fixes, null]) {
    try {
      return await provider.request({ method: "eth_sendTransaction", params });
    } catch (err) {
      if (codeOf(err) !== 4100) throw err;
    }
    if (!fix) break;
    onAsk();
    try {
      await fix();
    } catch (err) {
      if (codeOf(err) === 4001) throw err;
      break; // this wallet cannot be asked
    }
    // Access may have been given to another account, or the wallet may have moved.
    if ((await accountOf(provider, true)) !== from) throw new Error("Your wallet switched accounts. Check the account and try again.");
    await ensureNetwork(provider, config);
  }
  throw new Error(`Your wallet does not let this site use your account on ${config.name} yet. Nothing was sent. In your wallet, disconnect this site. Then connect again here and allow ${config.name}.`);
}

/** Wallets report errors in many shapes. */
export function walletMessage(err: any): string {
  if (err?.code === 4001 || err?.code === "ACTION_REJECTED") return "You cancelled this in your wallet. Nothing was sent.";
  if (err?.code === -32002) return "Your wallet already has a request open. Open the wallet to finish it.";
  return typeof err?.message === "string" && err.message ? err.message.split("\n")[0]!.slice(0, 300) : "Something went wrong. Try again.";
}
