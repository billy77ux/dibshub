"use client";

import Link from "next/link";
import { useState } from "react";
import { offerPath } from "../lib/config.ts";
import { duration, usdc, when } from "../lib/format.ts";
import { gpuName } from "../lib/rules.ts";
import { useNow, useOffers } from "./hooks.ts";
import { useApp } from "./provider.tsx";

export function Market() {
  const { data, error } = useOffers("");
  const { config } = useApp();
  const now = useNow();
  const [search, setSearch] = useState("");
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const upcoming = (data ?? []).filter((o) => now !== null && o.startTime > now).sort((a, b) => a.startTime - b.startTime);
  const shown = upcoming.filter((o) => {
    const text = `${o.gpu.model} ${o.gpu.memoryGb} gb ${o.gpu.region}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
  return (
    <>
      <div className="band market">
        <div className="market-head">
          <div>
            <h1>Reserve GPU time before it starts</h1>
            <p>Pay a small fee to hold a machine. Pay the rental before the start time, or walk away and lose only the fee.</p>
          </div>
          <label className="search">Search by GPU or region
            <input id="search" type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="RTX 4090" />
          </label>
        </div>
        <div className="board">
          <div className="board-row board-labels" aria-hidden="true">
            <span>Starts</span><span>GPU</span><span>Length</span><span>Fee to reserve</span><span>Rental</span><span />
          </div>
          {shown.map((o) => (
            <Link key={o.offerId} href={offerPath(config.key, o.offerId)} className="board-row">
              <span className="start"><b>{when(o.startTime)}</b><small>in {duration(o.startTime - now!)}</small></span>
              <span className="gpu"><b>{gpuName(o)}</b><small>{o.gpu.memoryGb} GB, {o.gpu.region}</small></span>
              <span data-l="Length">{duration(o.endTime - o.startTime)}</span>
              <span data-l="Fee to reserve">{usdc(o.reservationFee)} USDC</span>
              <span data-l="Rental">{usdc(o.rentalPrice)} USDC</span>
              <span className="go">View</span>
            </Link>
          ))}
          {shown.length === 0 && (
            <p className="board-empty" role="status">
              {error && !data ? error.message : !data || now === null ? "Loading offers…"
                : upcoming.length ? "No open offer matches your search."
                : `No GPU time is on offer right now on ${config.name}. New offers appear here as soon as an operator adds one.`}
            </p>
          )}
        </div>
      </div>
      <div className="band">
        <h2>What happens to your money</h2>
        <ol className="outcomes">
          <li><b>You don't pay the rental in time</b><span>You lose the reservation fee and nothing else.</span></li>
          <li><b>The GPU isn't delivered within 10 minutes</b><span>You get the fee and rental back, plus the operator's deposit.</span></li>
          <li><b>The GPU fails during the rental</b><span>You get the fee back, plus the unused share of the rental and of the deposit.</span></li>
          <li><b>The rental runs to the end</b><span>The operator is paid and gets the deposit back.</span></li>
        </ol>
        <p className="note">A contract on the test network holds the money and applies these rules. DibsHub's reporter wallet tells it whether the GPU was delivered and kept working.</p>
      </div>
    </>
  );
}
