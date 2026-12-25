"use client";

import { useState } from "react";
import { accessCommand, accessMessage, checkAgentUrl, cleanPublicKey, CONNECT_COMMAND, KEYGEN_COMMAND } from "../lib/access.ts";
import { whenFull } from "../lib/format.ts";
import { walletMessage } from "../lib/wallet.ts";
import { useApp } from "./provider.tsx";
import { Command, Problem } from "./ui.tsx";

/** The GPU machine only answers its own access address, so the buyer signs here and sends the request from PowerShell. */
export function Access({ offerId, startTime, now }: { offerId: string; startTime: number; now: number }) {
  const { config, sign } = useApp();
  const [key, setKey] = useState("");
  const [agent, setAgent] = useState("http://127.0.0.1:8787");
  const [error, setError] = useState<string | null>(null);
  const [command, setCommand] = useState<{ text: string; until: number } | null>(null);

  const create = async () => {
    setError(null);
    setCommand(null);
    try {
      const sshPublicKey = cleanPublicKey(key);
      const url = checkAgentUrl(agent);
      const issuedAt = Math.floor(Date.now() / 1000);
      const signature = await sign(accessMessage(config, offerId, sshPublicKey, issuedAt));
      if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) throw new Error("The GPU agent does not support smart-contract wallets yet. Use a normal wallet account to rent.");
      setCommand({ text: accessCommand(url, { offerId, sshPublicKey, issuedAt, signature }), until: issuedAt + 600 });
    } catch (err) {
      setError(walletMessage(err));
    }
  };

  return (
    <div className="action quiet">
      <h2>Log in to the GPU</h2>
      <p>{now < startTime ? `Access opens at ${whenFull(startTime)}. You can prepare now, and ask for access in the last 10 minutes.` : "Access is open while the rental runs."} The commands are for Windows PowerShell.</p>
      <h3>1. Create an SSH key</h3>
      <Command label="Command that creates an SSH key" text={KEYGEN_COMMAND} />
      <h3>2. Sign your request</h3>
      <form onSubmit={(e) => { e.preventDefault(); void create(); }}>
        <label>Public key, the line that command printed
          <textarea id="ssh-key" rows={3} value={key} onChange={(e) => setKey(e.target.value)} placeholder="ssh-ed25519 AAAA…" required spellCheck={false} />
        </label>
        <label>Agent address, from the operator
          <input id="agent-url" value={agent} onChange={(e) => setAgent(e.target.value)} required spellCheck={false} />
        </label>
        <button className="button">Sign access request</button>
      </form>
      <Problem error={error} />
      {command && (
        <>
          <h3>3. Send it until the status is open</h3>
          {now < command.until ? <p className="note">Works until {whenFull(command.until)}.</p> : <Problem error="This request has expired. Sign a new one." />}
          <Command label="Command that asks for access" text={command.text} />
          <h3>4. Connect</h3>
          <Command label="Command that connects over SSH" text={CONNECT_COMMAND} />
        </>
      )}
    </div>
  );
}
