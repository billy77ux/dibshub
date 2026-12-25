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

const networkName = (chainId: number) => (chainId === 84532 ? "Base Sepolia" : `Test chain ${chainId}`);

/** Moves the wallet to the test network, adding it if the wallet does not know it, and checks that it really moved. */
export async function ensureNetwork(provider: Provider, config: Pick<AppConfig, "chainId" | "rpcUrl">, explorer: string): Promise<void> {
  const current = async () => Number(await provider.request({ method: "eth_chainId" }));
  if ((await current()) === config.chainId) return;
  const chainId = `0x${config.chainId.toString(16)}`;
  try {
    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
  } catch (err: any) {
    if ((err?.data?.originalError?.code ?? err?.code) !== 4902) throw err;
    await provider.request({
      method: "wallet_addEthereumChain",
      params: [{
        chainId, chainName: networkName(config.chainId), rpcUrls: [config.rpcUrl], blockExplorerUrls: [explorer],
        nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      }],
    });
  }
  if ((await current()) !== config.chainId) throw new Error(`Switch your wallet to ${networkName(config.chainId)} and try again.`);
}

/** Wallets report errors in many shapes. */
export function walletMessage(err: any): string {
  if (err?.code === 4001 || err?.code === "ACTION_REJECTED") return "You cancelled this in your wallet. Nothing was sent.";
  if (err?.code === -32002) return "Your wallet already has a request open. Open the wallet to finish it.";
  return typeof err?.message === "string" && err.message ? err.message.split("\n")[0]!.slice(0, 300) : "Something went wrong. Try again.";
}
