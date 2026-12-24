import { BaseError, RpcRequestError } from "viem";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** A loggable description. viem's full messages include the RPC URL, which can contain a provider key. */
export function describe(err: unknown): string {
  if (err instanceof RpcRequestError) return `${err.name}: ${err.details}`; // the RPC server's own explanation
  if (err instanceof BaseError) return `${err.name}: ${err.shortMessage}`;
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}
