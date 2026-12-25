/**
 * Who runs this site and where to reach them, shown to everyone. Fill these in here, or set variables with the same
 * names on the server. The Contact page and its links stay hidden until X_URL or TELEGRAM_URL is set.
 */
const DEFAULTS = {
  OWNER_NAME: "",
  X_URL: "", // https://x.com/your_name
  TELEGRAM_URL: "", // https://t.me/your_name
};

export interface Owner { name?: string; links: { label: string; name: string; href: string }[] }

export function loadOwner(env: Record<string, string | undefined> = process.env): Owner {
  const read = (key: keyof typeof DEFAULTS) => env[key]?.trim() || DEFAULTS[key];
  const link = (key: "X_URL" | "TELEGRAM_URL", label: string, host: string) => {
    const value = read(key);
    if (!value) return [];
    // Only a plain profile link on the real site, so a typo cannot send visitors to an impostor.
    const name = new RegExp(`^https://${host.replace(".", "\\.")}/(\\w{1,32})/?$`).exec(value)?.[1];
    if (!name) throw new Error(`${key} must look like https://${host}/your_name`);
    return [{ label, name: `@${name}`, href: `https://${host}/${name}` }];
  };
  return { name: read("OWNER_NAME") || undefined, links: [...link("X_URL", "X", "x.com"), ...link("TELEGRAM_URL", "Telegram", "t.me")] };
}
