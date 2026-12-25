import { createDecipheriv, scryptSync, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { bytesToHex, hexToBytes, keccak256, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";

const hex = z.string().regex(/^(0x)?([0-9a-fA-F]{2})+$/).transform((v) => hexToBytes((v.startsWith("0x") ? v : `0x${v}`) as Hex));
const schema = z.object({
  version: z.literal(3),
  crypto: z.object({
    cipher: z.literal("aes-128-ctr"),
    cipherparams: z.object({ iv: hex }),
    ciphertext: hex,
    kdf: z.literal("scrypt"),
    kdfparams: z.object({ n: z.number().int().max(2 ** 20), r: z.number().int().max(32), p: z.number().int().max(16), dklen: z.literal(32), salt: hex }),
    mac: hex,
  }),
});

/** Opens an encrypted keystore made by `cast wallet new`. The key stays in this process's memory. */
export function openKeystore(file: string, password: string) {
  let parsed;
  try {
    parsed = schema.safeParse(JSON.parse(readFileSync(file, "utf8")));
  } catch (err: any) {
    throw new Error(err.code === "ENOENT" ? `There is no keystore at ${file}. Create the agent's wallet first, as the README shows` : `Could not read the keystore ${file}`);
  }
  if (!parsed.success) throw new Error(`${file} is not a keystore made by cast`);
  const { cipherparams, ciphertext, kdfparams: k, mac } = parsed.data.crypto;
  const derived = scryptSync(password, k.salt, 32, { N: k.n, r: k.r, p: k.p, maxmem: 256 * k.n * k.r });
  const expected = hexToBytes(keccak256(Buffer.concat([derived.subarray(16, 32), ciphertext])));
  if (mac.length !== expected.length || !timingSafeEqual(mac, expected)) throw new Error("The keystore password is wrong");
  const decipher = createDecipheriv("aes-128-ctr", derived.subarray(0, 16), cipherparams.iv);
  return privateKeyToAccount(bytesToHex(Buffer.concat([decipher.update(ciphertext), decipher.final()])));
}

/** From a file for unattended use, otherwise typed in the terminal without showing it. */
export async function readPassword(file: string | undefined): Promise<string> {
  if (file) return readFileSync(file, "utf8").replace(/^\uFEFF/, "").replace(/\r?\n$/, "");
  const { stdin, stdout } = process;
  if (!stdin.isTTY) throw new Error("There is no terminal to type the keystore password in. Set KEYSTORE_PASSWORD_FILE");
  stdout.write("Password of the agent's keystore (not shown): ");
  stdin.setRawMode(true).setEncoding("utf8").resume();
  try {
    return await new Promise<string>((resolve, reject) => {
      let typed = "";
      const read = (chunk: string) => {
        for (const char of chunk) {
          if (char === "\r" || char === "\n") {
            stdin.off("data", read);
            return resolve(typed);
          }
          if (char === "\u0003") {
            stdin.off("data", read);
            return reject(new Error("Stopped"));
          }
          if (char === "\b" || char === "\u007F") typed = typed.slice(0, -1);
          else if (char >= " ") typed += char;
        }
      };
      stdin.on("data", read);
    });
  } finally {
    stdin.setRawMode(false).pause();
    stdout.write("\n");
  }
}
