import type { Address, Hex } from "viem";
import { z } from "zod";
import type { Config } from "./config.ts";
import { ApiError } from "./errors.ts";

/** An index further behind than this could hide a new booking. */
const MAX_PEER_LAG = 120;
const TIMEOUT_MS = 6_000;

const zBookings = z.object({
  chainId: z.number(),
  indexLagSeconds: z.number(),
  bookings: z.array(z.object({ offerId: z.string(), state: z.enum(["Open", "Reserved", "Redeemed", "Active"]) })),
});

/**
 * Makes sure the same GPU is not promised at the same time on another network. A GPU id is made from the operator's
 * address and the hardware id, so it is the same on every network.
 *
 * `committed` ignores offers nobody has reserved yet: of two overlapping offers, the first one reserved wins.
 * An unreachable network stops the action, because selling a GPU twice is worse than waiting.
 */
export async function checkPeers(
  config: Pick<Config, "PEER_API_URLS">, want: { operator: Address; gpuId: Hex; from: number; to: number; committed: boolean },
): Promise<void> {
  const { operator, gpuId, from, to, committed } = want;
  await Promise.all(config.PEER_API_URLS.map(async (peer) => {
    const answer = await fetch(`${peer}/v1/gpus/${gpuId}/bookings?operator=${operator}&from=${from}&to=${to}`, { signal: AbortSignal.timeout(TIMEOUT_MS) })
      .then(async (r) => (r.ok ? zBookings.parse(await r.json()) : null), () => null)
      .catch(() => null);
    if (!answer || answer.indexLagSeconds > MAX_PEER_LAG) {
      throw new ApiError(503, "peer_unavailable", "Could not check this GPU's bookings on the other network. Try again shortly.");
    }
    const clash = answer.bookings.find((b) => !committed || b.state !== "Open");
    if (clash) {
      throw new ApiError(409, "gpu_booked_elsewhere", "This GPU is already booked at that time on another network.", { chainId: answer.chainId, offerId: clash.offerId });
    }
  }));
}
