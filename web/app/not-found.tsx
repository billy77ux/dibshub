import Link from "next/link";
import { PageHead } from "../components/ui.tsx";

export default function NotFound() {
  return <PageHead title="Page not found"><p>This address does not exist. <Link href="/">Go to the market</Link></p></PageHead>;
}
