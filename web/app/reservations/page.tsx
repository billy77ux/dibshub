import type { Metadata } from "next";
import { Reservations } from "../../components/reservations.tsx";

export const metadata: Metadata = { title: "My rentals" };

export default function Page() {
  return <Reservations />;
}
