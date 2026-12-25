import type { Metadata } from "next";
import { Market } from "../components/market.tsx";

export const metadata: Metadata = { title: "Market" };

export default function Page() {
  return <Market />;
}
