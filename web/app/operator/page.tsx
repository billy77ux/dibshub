import type { Metadata } from "next";
import { OperatorPage } from "../../components/operator.tsx";

export const metadata: Metadata = { title: "Operator" };

export default function Page() {
  return <OperatorPage />;
}
