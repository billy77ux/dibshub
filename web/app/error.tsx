"use client";

import { PageHead } from "../components/ui.tsx";

export default function ErrorPage({ reset }: { reset: () => void }) {
  return (
    <PageHead title="This page stopped working">
      <p>Your reservations and funds are not affected.</p>
      <button className="button light" onClick={reset}>Try again</button>
    </PageHead>
  );
}
