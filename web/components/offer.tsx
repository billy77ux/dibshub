"use client";

import type { Offer, OfferEvent } from "../lib/api.ts";
import { offerPath } from "../lib/config.ts";
import { duration, percent, usdc, whenFull } from "../lib/format.ts";
import { gpuName, payoutTotals, settlement, status } from "../lib/rules.ts";
import { Access } from "./access.tsx";
import { useApi, useNow } from "./hooks.ts";
import { useApp, type Network } from "./provider.tsx";
import { AddressLink, Badge, Loading, openWallets, PageHead, Problem, Section, TxLink } from "./ui.tsx";

const EVENTS: Record<string, string> = {
  OfferCreated: "Offer created and deposit paid", OfferReserved: "Reserved", OfferRedeemed: "Rental paid", DeliveryConfirmed: "Delivery confirmed",
  FailureReported: "Failure reported", OfferSettled: "Settled", OfferCancelled: "Cancelled", PayoutSent: "Payout sent", PayoutCredited: "Payout held for withdrawal",
};

export function OfferPage({ id, network }: { id: string; network: Network }) {
  const { config } = useApp();
  // The rest of the page is set up for one network. A full page load moves all of it to this offer's network.
  if (config.key !== network.key) {
    return <PageHead title={`Offer ${id}`}><p>This offer is on {network.name}. <a href={offerPath(network.key, id)}>Open it there</a></p></PageHead>;
  }
  return <OfferDetails id={id} />;
}

function OfferDetails({ id }: { id: string }) {
  const { data: offer, error } = useApi<Offer & { events: OfferEvent[] }>(`/v1/offers/${id}`);
  const { hub, address, config } = useApp();
  const now = useNow();
  if (!offer || !hub || now === null) {
    return <PageHead title={`Offer ${id}`}>{error ? <Problem error={error} /> : <p role="status">Loading…</p>}</PageHead>;
  }
  const s = status(offer, hub, now);
  const totals = payoutTotals(offer);
  const isBuyer = offer.buyer === address;
  const isOperator = offer.operator === address;
  return (
    <>
      <PageHead title={gpuName(offer)}>
        <p>{offer.gpu.registered && `${offer.gpu.memoryGb} GB, ${offer.gpu.region}. `}Offer {offer.offerId}.</p>
        <p className="state"><Badge status={s} /> {s.detail}</p>
      </PageHead>
      <div className="band two">
        <div>
          <Section title="Terms">
            <dl className="facts">
              <dt>Network</dt><dd>{config.name}</dd>
              <dt>Starts</dt><dd>{whenFull(offer.startTime)}{now < offer.startTime && <small>in {duration(offer.startTime - now)}</small>}</dd>
              <dt>Ends</dt><dd>{whenFull(offer.endTime)}<small>{duration(offer.endTime - offer.startTime)} in total</small></dd>
              <dt>Fee to reserve</dt><dd>{usdc(offer.reservationFee)} USDC</dd>
              <dt>Rental</dt><dd>{usdc(offer.rentalPrice)} USDC<small>due before the start</small></dd>
              <dt>Total</dt><dd><b>{usdc(BigInt(offer.reservationFee) + BigInt(offer.rentalPrice))} USDC</b></dd>
              <dt>Operator's deposit</dt><dd>{usdc(offer.deposit)} USDC<small>{percent(offer.depositBps)} of the rental</small></dd>
              <dt>Operator</dt><dd><AddressLink address={offer.operator} you={isOperator} />{!offer.operatorApproved && <small>no longer approved for new offers; this offer still counts</small>}</dd>
              {offer.buyer && <><dt>Buyer</dt><dd><AddressLink address={offer.buyer} you={isBuyer} /></dd></>}
              {offer.failedAt && <><dt>Failed at</dt><dd>{whenFull(offer.failedAt)}</dd></>}
              {totals && <><dt>Paid out</dt><dd>{totals.operator} USDC to the operator<small>{totals.buyer} USDC to the buyer</small></dd></>}
            </dl>
          </Section>
          <Section title="History">
            <ol className="history">
              {offer.events.map((e, i) => (
                <li key={i}><span>{EVENTS[e.name] ?? e.name}</span><small>{whenFull(e.blockTime)}</small><TxLink hash={e.txHash}>View transaction</TxLink></li>
              ))}
            </ol>
          </Section>
        </div>
        <div>
          <Actions offer={offer} now={now} />
          {isBuyer && (offer.state === "Redeemed" || offer.state === "Active") && now < offer.endTime && <Access offerId={offer.offerId} startTime={offer.startTime} now={now} />}
        </div>
      </div>
    </>
  );
}

function Actions({ offer, now }: { offer: Offer; now: number }) {
  const { address, session, signIn, transact, busy, hub } = useApp();
  const id = offer.offerId;
  const isBuyer = offer.buyer === address;
  const isOperator = offer.operator === address;
  const due = settlement(offer, hub!);

  let action: { title: string; text: string; button: string; run: () => Promise<boolean> } | null = null;
  if (offer.state === "Open" && isOperator) {
    action = {
      title: "Cancel this offer", text: `Nobody has reserved it. Cancelling returns your ${usdc(offer.deposit)} USDC deposit.`, button: "Cancel offer",
      run: () => transact(`Cancel offer ${id}`, `/v1/offers/${id}/cancel`, {}, { call: "cancelOffer", args: [id] }),
    };
  } else if (offer.state === "Open" && offer.reservable && now < offer.startTime) {
    action = {
      title: "Reserve this time",
      text: `Pay ${usdc(offer.reservationFee)} USDC now to hold it. Then pay ${usdc(offer.rentalPrice)} USDC before ${whenFull(offer.startTime)}. The fee is not returned if you change your mind.`,
      button: `Reserve for ${usdc(offer.reservationFee)} USDC`,
      run: () => transact(`Reserve offer ${id}`, `/v1/offers/${id}/reserve`, {}, { call: "reserve", args: [id], pay: BigInt(offer.reservationFee) }),
    };
  } else if (offer.state === "Reserved" && now < offer.startTime && isBuyer) {
    action = {
      title: "Pay the rental", text: `You have ${duration(offer.startTime - now)} left. If you don't pay in time, the operator keeps your ${usdc(offer.reservationFee)} USDC fee.`,
      button: `Pay ${usdc(offer.rentalPrice)} USDC`,
      run: () => transact(`Pay for offer ${id}`, `/v1/offers/${id}/redeem`, {}, { call: "redeem", args: [id], pay: BigInt(offer.rentalPrice) }),
    };
  } else if (due && now >= due.from) {
    action = {
      title: "Settle this offer", text: "A deadline has passed, so the contract can now pay out by its rules. Anyone may send this transaction, and the money goes to the buyer and operator only.",
      button: "Settle", run: () => transact(`Settle offer ${id}`, `/v1/offers/${id}/settle`, {}, { call: due.call, args: [id] }),
    };
  }
  if (!action) return null;
  return (
    <div className="action">
      <h2>{action.title}</h2>
      <p>{action.text}</p>
      {!address ? <button className="button" onClick={openWallets}>Connect wallet</button>
        : !session ? <button className="button" disabled={busy} onClick={() => void signIn()}>Sign in to continue</button>
        : <button className="button" disabled={busy} onClick={() => void action.run()}>{action.button}</button>}
    </div>
  );
}
