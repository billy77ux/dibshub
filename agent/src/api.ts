import { randomUUID } from "node:crypto";

export interface Offer {
  offerId: string;
  state: "Open" | "Reserved" | "Redeemed" | "Active" | "Settled" | "Cancelled";
  outcome: string | null;
  operator: string;
  buyer: string | null;
  gpu: { gpuId: string; model: string | null };
  startTime: number;
  endTime: number;
}
export interface Report {
  action: string;
  status: "queued" | "sent" | "confirmed" | "failed";
  txHash: string | null;
  error: string | null;
}
export interface HubConfig { chainId: number; hub: string; deliveryWindowSeconds: number; reportGraceSeconds: number }

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** The part of the marketplace API that the agent uses. */
export interface Api {
  config(): Promise<HubConfig>;
  offers(operator: string, after: string): Promise<{ offers: Offer[]; next: string | null }>;
  offer(id: string): Promise<Offer>;
  /** Safe to repeat: the API returns the existing report, with its current status. */
  report(id: string, kind: "delivery" | "completion"): Promise<Report>;
  report(id: string, kind: "failure", failedAt: number): Promise<Report>;
  reports(id: string): Promise<Report[]>;
  /** How far this computer's clock is ahead of the API's, in seconds. Known after the first call. */
  clockSkew(): number;
}

export function createApi(baseUrl: string, apiKey: string): Api {
  let skew = 0;

  async function call(method: "GET" | "POST", path: string, options: { auth?: boolean; body?: unknown } = {}): Promise<any> {
    const res = await fetch(baseUrl + path, {
      method,
      redirect: "error", // never send the key to another address
      signal: AbortSignal.timeout(10_000),
      headers: {
        ...(options.auth && { authorization: `Bearer ${apiKey}` }),
        // A new key each time: repeating an old one would return the report's old status.
        ...(method === "POST" && { "idempotency-key": randomUUID() }),
        ...(options.body !== undefined && { "content-type": "application/json" }),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    }).catch((err) => {
      throw new ApiError(0, "unreachable", `The API could not be reached: ${err.cause?.code ?? err.name}`);
    });
    const date = Date.parse(res.headers.get("date") ?? "");
    if (date) skew = Math.round((Date.now() - date) / 1000);
    const body: any = await res.json().catch(() => null);
    if (!res.ok || !body) throw new ApiError(res.status, body?.error?.code ?? "http_error", body?.error?.message ?? `HTTP ${res.status}`);
    return body;
  }

  return {
    config: () => call("GET", "/v1/config"),
    offers: (operator, after) => call("GET", `/v1/offers?reservable=false&limit=100&operator=${operator}&after=${after}`),
    offer: (id) => call("GET", `/v1/offers/${id}`),
    report: (id: string, kind: string, failedAt?: number) =>
      call("POST", `/v1/offers/${id}/reports/${kind}`, { auth: true, body: failedAt === undefined ? undefined : { failedAt } }),
    reports: async (id) => (await call("GET", `/v1/offers/${id}/reports`, { auth: true })).reports,
    clockSkew: () => skew,
  };
}
