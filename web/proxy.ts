import { NextResponse, type NextRequest } from "next/server";
import { loadNetworks, NETWORK_COOKIE, NETWORK_HEADER, pickNetwork } from "./lib/config.ts";

/** A Content Security Policy with a fresh nonce for every page: only our scripts run, and only the API and RPC can be called. */
export function proxy(request: NextRequest) {
  const chosen = request.cookies.get(NETWORK_COOKIE)?.value;
  const { key, apiUrl, rpcUrl } = pickNetwork(loadNetworks(), request.nextUrl.pathname, chosen);
  const nonce = btoa(crypto.randomUUID());
  const dev = process.env.NODE_ENV === "development";
  const csp = [
    "default-src 'none'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`,
    `style-src 'self' ${dev ? "'unsafe-inline'" : `'nonce-${nonce}'`}`,
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src 'self' ${new URL(apiUrl).origin} ${new URL(rpcUrl).origin}`,
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
  const headers = new Headers(request.headers);
  headers.set("x-nonce", nonce);
  headers.set(NETWORK_HEADER, key); // for the layout
  headers.set("content-security-policy", csp); // Next.js reads the nonce from here
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("content-security-policy", csp);
  // Someone who opens a link to an offer stays on that offer's network. Prefetches are not visits.
  if (key !== (chosen ?? "base") && request.headers.get("sec-fetch-dest") === "document") {
    response.cookies.set(NETWORK_COOKIE, key, { path: "/", maxAge: 31_536_000, sameSite: "lax", secure: request.nextUrl.protocol === "https:" });
  }
  return response;
}

export const config = { matcher: ["/((?!_next/static|_next/image|icon.svg).*)"] };
