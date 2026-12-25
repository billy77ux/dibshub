"use client";

import { useState, type FormEvent } from "react";
import type { Gpu, Operator } from "../lib/api.ts";
import { duration, parseUsdc, percent, usdc, whenFull } from "../lib/format.ts";
import { useApi, useNow, useOffers } from "./hooks.ts";
import { OfferList } from "./offer-list.tsx";
import { useApp } from "./provider.tsx";
import { Payouts } from "./reservations.tsx";
import { Loading, PageHead, Problem, Section, SignedIn } from "./ui.tsx";

export function OperatorPage() {
  return (
    <>
      <PageHead title="Rent out your GPUs"><p>Offer the hours your machine sits idle. Buyers pay you to hold a time, then pay the rental before it starts.</p></PageHead>
      <div className="band"><SignedIn why="Sign in to apply as an operator or manage your offers."><Dashboard /></SignedIn></div>
    </>
  );
}

function Dashboard() {
  const { data, error } = useApi<Operator>("/v1/operators/application", true);
  const { address } = useApp();
  const gpus = useApi<{ gpus: Gpu[] }>("/v1/gpus", true);
  const offers = useOffers(`&reservable=false&operator=${address}`);
  const missing = error?.code === "application_not_found";
  if (!data && !missing) return error ? <Problem error={error} /> : <Loading what="your operator account" />;
  const approved = data?.status === "approved";
  return (
    <>
      <Payouts />
      {data?.status === "pending" && <div className="callout"><p><b>Your application is being reviewed.</b> You can create offers once the admin approves this wallet.</p></div>}
      {data?.status === "rejected" && <div className="callout bad"><p><b>Your application was not approved.</b> {data.rejectReason} You can apply again below.</p></div>}
      {data?.status === "revoked" && <div className="callout bad"><p><b>Your approval was withdrawn.</b> You cannot create new offers. Offers you already made continue as normal and still pay out.</p></div>}
      {!approved && data?.status !== "pending" && <Apply />}
      {approved && (
        <div className="two even">
          <CreateOffer gpus={gpus.data?.gpus ?? null} />
          <RegisterGpu gpus={gpus.data?.gpus ?? null} error={gpus.error} />
        </div>
      )}
      {(approved || !!offers.data?.length) && (
        <Section title="Your offers">
          <Problem error={offers.error} />
          {!offers.data ? !offers.error && <Loading what="your offers" />
            : offers.data.length ? <OfferList offers={[...offers.data].reverse()} />
            : <div className="empty"><p>You have no offers yet. Register a GPU, then create one.</p></div>}
        </Section>
      )}
    </>
  );
}

const field = (form: HTMLFormElement, name: string) => String(new FormData(form).get(name) ?? "").trim();

function Apply() {
  const { submit, busy } = useApp();
  const send = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = e.currentTarget;
    void submit("Apply as an operator", "/v1/operators/application", { name: field(f, "name"), contact: field(f, "contact"), details: field(f, "details") });
  };
  return (
    <Section title="Apply to become an operator" note="Only the admin sees these details. Don't include passwords or keys.">
      <form onSubmit={send} className="narrow">
        <label>Name or company<input id="apply-name" name="name" required maxLength={100} autoComplete="organization" /></label>
        <label>How to contact you<input id="apply-contact" name="contact" required maxLength={200} /></label>
        <label>Your hardware and where it runs<textarea id="apply-details" name="details" rows={4} required maxLength={2000} /></label>
        <button className="button" disabled={busy}>Send application</button>
      </form>
    </Section>
  );
}

function RegisterGpu({ gpus, error }: { gpus: Gpu[] | null; error: Error | null }) {
  const { submit, busy } = useApp();
  const send = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = e.currentTarget;
    const ok = await submit("Register GPU", "/v1/gpus", {
      hardwareId: field(f, "hardwareId"), model: field(f, "model"), memoryGb: Number(field(f, "memoryGb")), region: field(f, "region"),
    });
    if (ok) f.reset();
  };
  return (
    <Section title="Your GPUs">
      <Problem error={error} />
      {gpus && gpus.length > 0 && (
        <ul className="plain-list">
          {gpus.map((g) => <li key={g.gpuId}><b>{g.model}</b><small>{g.memoryGb} GB, {g.region}. Hardware ID {g.hardwareId}</small><details><summary>GPU ID for the agent</summary><code>{g.gpuId}</code></details></li>)}
        </ul>
      )}
      <details open={gpus?.length === 0}>
        <summary>Register a GPU</summary>
        <form onSubmit={(e) => void send(e)}>
          <label>Model<input id="gpu-model" name="model" required maxLength={100} placeholder="RTX 4090" /></label>
          <label>Memory in GB<input id="gpu-memory" name="memoryGb" type="number" min={1} max={100000} required /></label>
          <label>Region<input id="gpu-region" name="region" required maxLength={100} placeholder="Lagos" /></label>
          <label>Hardware ID, only you see it<input id="gpu-hardware" name="hardwareId" required maxLength={200} placeholder="The GPU UUID from nvidia-smi -L" spellCheck={false} /></label>
          <button className="button" disabled={busy}>Register GPU</button>
        </form>
      </details>
    </Section>
  );
}

function CreateOffer({ gpus }: { gpus: Gpu[] | null }) {
  const { transact, busy, hub } = useApp();
  const now = useNow();
  const [gpuId, setGpuId] = useState("");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [rental, setRental] = useState("");
  const [fee, setFee] = useState("");
  const gpu = gpuId || gpus?.[0]?.gpuId;
  const seconds = (v: string) => (v ? Math.floor(new Date(v).getTime() / 1000) : 0); // typed in the visitor's own time zone
  const [startTime, endTime] = [seconds(start), seconds(end)];
  const [rentalPrice, reservationFee] = [parseUsdc(rental), parseUsdc(fee)];
  const deposit = hub && rentalPrice !== null ? (rentalPrice * BigInt(hub.depositBps)) / 10_000n : null; // rounds down, like the contract

  const problem = rental && rentalPrice === null ? "Enter the rental as a positive amount with up to 6 decimals."
    : fee && reservationFee === null ? "Enter the fee as a positive amount with up to 6 decimals."
    : start && now !== null && startTime <= now ? "The start must be in the future."
    : start && end && endTime <= startTime ? "The end must be after the start." : null;
  const ready = !problem && gpu && startTime && endTime && rentalPrice !== null && reservationFee !== null && deposit !== null;

  const send = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    const ok = await transact("Create offer", "/v1/offers",
      { gpuId: gpu, rentalPrice: rentalPrice.toString(), reservationFee: reservationFee.toString(), startTime, endTime },
      { call: "createOffer", args: [gpu, rentalPrice, reservationFee, startTime, endTime], pay: deposit });
    if (ok) { setStart(""); setEnd(""); }
  };
  if (gpus?.length === 0) return <Section title="Create an offer"><p className="note">Register your first GPU to create an offer.</p></Section>;
  return (
    <Section title="Create an offer" note="Times are in your own time zone.">
      <form onSubmit={(e) => void send(e)}>
        <label>GPU
          <select id="offer-gpu" value={gpu ?? ""} onChange={(e) => setGpuId(e.target.value)} required>
            {gpus?.map((g) => <option key={g.gpuId} value={g.gpuId}>{g.model}, {g.region} ({g.hardwareId})</option>)}
          </select>
        </label>
        <div className="pair">
          <label>Start<input id="offer-start" type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} required /></label>
          <label>End<input id="offer-end" type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} required /></label>
        </div>
        <div className="pair">
          <label>Rental in USDC<input id="offer-rental" inputMode="decimal" value={rental} onChange={(e) => setRental(e.target.value)} required placeholder="10" /></label>
          <label>Reservation fee in USDC<input id="offer-fee" inputMode="decimal" value={fee} onChange={(e) => setFee(e.target.value)} required placeholder="1" /></label>
        </div>
        <Problem error={problem} />
        {ready && (
          <p className="summary">
            {duration(endTime - startTime)}, from {whenFull(startTime)}. You pay a <b>{usdc(deposit)} USDC deposit</b> now ({percent(hub!.depositBps)} of the rental).
            You get it back if you cancel before anyone reserves, if the buyer doesn't pay, or if the rental completes. You can lose it if the GPU isn't delivered or fails.
          </p>
        )}
        <p className="note">Your GPU agent must be running before the start time.</p>
        <button className="button" disabled={busy || !ready}>Create offer</button>
      </form>
    </Section>
  );
}
