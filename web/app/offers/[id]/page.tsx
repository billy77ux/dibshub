import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { loadNetworks, parseOfferSlug } from "../../../lib/config.ts";
import { OfferPage } from "../../../components/offer.tsx";

type Props = { params: Promise<{ id: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return { title: `Offer ${parseOfferSlug((await params).id)?.offerId.slice(0, 12) ?? ""}` };
}

export default async function Page({ params }: Props) {
  const offer = parseOfferSlug((await params).id);
  const network = offer && loadNetworks().find((n) => n.key === offer.network);
  if (!network) notFound();
  return <OfferPage id={offer.offerId} network={{ key: network.key, name: network.name }} />;
}
