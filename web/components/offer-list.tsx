"use client";

import Link from "next/link";
import type { Offer } from "../lib/api.ts";
import { offerPath } from "../lib/config.ts";
import { duration, usdc, when } from "../lib/format.ts";
import { gpuName, status } from "../lib/rules.ts";
import { useNow } from "./hooks.ts";
import { useApp } from "./provider.tsx";
import { Badge } from "./ui.tsx";

export function OfferList({ offers }: { offers: Offer[] }) {
  const { hub, config } = useApp();
  const now = useNow();
  if (!hub || now === null) return null;
  return (
    <ul className="offers">
      {offers.map((o) => {
        const s = status(o, hub, now);
        return (
          <li key={o.offerId}>
            <Link href={offerPath(config.key, o.offerId)}>
              <span><b>{gpuName(o)}</b><small>Offer {o.offerId}, starts {when(o.startTime)} for {duration(o.endTime - o.startTime)}</small></span>
              <span className="money"><b>{usdc(o.rentalPrice)} USDC</b><small>{usdc(o.reservationFee)} fee</small></span>
              <Badge status={s} />
              <small className="detail">{s.detail}</small>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
