import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { OfferPage } from "../../../components/offer.tsx";

type Props = { params: Promise<{ id: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return { title: `Offer ${(await params).id.slice(0, 12)}` };
}

export default async function Page({ params }: Props) {
  const { id } = await params;
  if (!/^[1-9]\d{0,30}$/.test(id)) notFound();
  return <OfferPage id={id} />;
}
