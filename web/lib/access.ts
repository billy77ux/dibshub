import type { Hex } from "viem";
import type { AppConfig } from "./config.ts";

/** Keeps "type base64" and drops the comment. The agent checks the key fully. */
export function cleanPublicKey(text: string): string {
  const line = text.trim();
  if (/PRIVATE KEY/.test(line)) throw new Error("That is a private key. Never paste it anywhere. Use the file that ends in .pub.");
  const match = /^(ssh-ed25519|ecdsa-sha2-nistp256|ssh-rsa) ([A-Za-z0-9+/]{40,1400}={0,2})(?: [^\r\n]*)?$/.exec(line);
  if (!match) throw new Error("Paste the one line from your .pub file. It starts with ssh-ed25519, ecdsa-sha2-nistp256 or ssh-rsa.");
  return `${match[1]} ${match[2]}`;
}

/** Must match accessMessage in agent/src/access.ts. */
export const accessMessage = (c: Pick<AppConfig, "chainId" | "hub">, offerId: string, key: string, issuedAt: number) =>
  `DibsHub SSH access | chain ${c.chainId} | contract ${c.hub} | offer ${offerId} | key ${key} | issued ${issuedAt}`;

export function checkAgentUrl(text: string): string {
  const value = text.trim().replace(/\/+$/, "");
  // Also keeps quotes and $ out of the PowerShell command.
  const match = /^(https?):\/\/([a-z0-9.-]+)(:\d{1,5})?(\/[\w./-]*)?$/i.exec(value);
  if (!match) throw new Error("Enter the agent's address, such as https://gpu.example.com");
  if (match[1]!.toLowerCase() === "http" && !["127.0.0.1", "localhost"].includes(match[2]!.toLowerCase())) {
    throw new Error("An agent on another computer must use https.");
  }
  return value.endsWith("/access") ? value : `${value}/access`;
}

export function accessCommand(agentUrl: string, request: { offerId: string; sshPublicKey: string; issuedAt: number; signature: Hex }): string {
  // Every value is digits, hex or base64, so the JSON holds no single quote.
  return `$request = '${JSON.stringify(request)}'; $access = Invoke-RestMethod '${agentUrl}' -Method Post -ContentType "application/json" -Body $request; $access`;
}

export const KEYGEN_COMMAND = `ssh-keygen -q -t ed25519 -N '""' -C "dibshub" -f "$HOME\\.ssh\\dibshub"; Get-Content "$HOME\\.ssh\\dibshub.pub"`;
export const CONNECT_COMMAND = `"[$($access.ssh.host)]:$($access.ssh.port) $($access.ssh.hostKey)" | Out-File "$HOME\\.ssh\\dibshub_known_hosts" -Encoding ascii; ssh -p $access.ssh.port -i "$HOME\\.ssh\\dibshub" -o "UserKnownHostsFile=$HOME\\.ssh\\dibshub_known_hosts" "$($access.ssh.user)@$($access.ssh.host)"`;
