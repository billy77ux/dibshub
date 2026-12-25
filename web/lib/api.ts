import type { Address } from "viem";

export interface Offer {
  offerId: string;
  state: "Open" | "Reserved" | "Redeemed" | "Active" | "Settled" | "Cancelled";
  outcome: "None" | "NotRedeemed" | "NotDelivered" | "FailedMidJob" | "Completed";
  reservable: boolean;
  operator: Address;
  operatorApproved: boolean;
  buyer: Address | null;
  gpu: { gpuId: string; registered: boolean; doubleBooked: boolean; model: string | null; memoryGb: number | null; region: string | null };
  rentalPrice: string;
  reservationFee: string;
  deposit: string;
  depositBps: number;
  startTime: number;
  endTime: number;
  deliveredAt: number | null;
  failedAt: number | null;
  payout: Record<"operatorFee" | "operatorRental" | "operatorDeposit" | "buyerFee" | "buyerRental" | "buyerDeposit", string> | null;
}
export interface OfferEvent { name: string; args: Record<string, unknown>; txHash: string; blockNumber: number; blockTime: number }
export interface OfferPage { offers: Offer[]; next: string | null }
export interface HubConfig {
  chainId: number; hub: Address; usdc: Address; owner: Address; reporter: Address; depositBps: number;
  deliveryWindowSeconds: number; reportGraceSeconds: number; syncedBlock: number;
}
export interface Gpu { gpuId: string; hardwareId: string; model: string; memoryGb: number; region: string }
export interface Operator {
  address: Address; name: string | null; contact: string | null; details: string | null; rejectReason: string | null;
  createdAt: string | null; status: "pending" | "approved" | "rejected" | "revoked";
}
export interface ReporterStatus {
  address: Address | null; ready: boolean; reason?: string;
  jobs: { jobId: string; offerId: string; action: string; status: string; txHash: string | null; error: string | null }[];
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const TIMEOUT_MS = 20_000;

export interface RequestOptions { method?: "GET" | "POST" | "DELETE"; token?: string; body?: unknown }

/**
 * Calls the marketplace API. Reads, and writes that carry an Idempotency-Key, are tried a second time when the
 * connection fails, because repeating them is safe.
 */
export async function callApi<T>(apiUrl: string, path: string, { method = "GET", token, body }: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  if (method === "POST" && token) headers["idempotency-key"] = crypto.randomUUID();
  const init = { method, headers, body: body === undefined ? undefined : JSON.stringify(body), cache: "no-store" as const };

  let response: Response | undefined;
  for (let attempts = method !== "POST" || token ? 2 : 1; attempts > 0 && !response; attempts--) {
    response = await fetch(apiUrl + path, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) }).catch(() => undefined);
  }
  if (!response) throw new ApiError(0, "unreachable", "The marketplace API could not be reached. Check your connection and try again.");
  if (response.status === 204) return undefined as T;
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new ApiError(response.status, data?.error?.code ?? "error", data?.error?.message ?? `The API answered with status ${response.status}.`);
  }
  return data as T;
}
