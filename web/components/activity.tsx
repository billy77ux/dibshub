"use client";

import { useApp } from "./provider.tsx";
import { TxLink } from "./ui.tsx";

export function Activity() {
  const { activity, dismiss } = useApp();
  return (
    <div className="activity-slot" role="status" aria-live="polite">
      {activity && (
        <div className={`activity ${activity.status}`}>
          <div>
            <strong>{activity.title}</strong>
            <p>{activity.step}{activity.status === "running" && "…"}</p>
            {activity.txs.length > 0 && <p className="links">{activity.txs.map((h, i) => <TxLink key={h} hash={h}>Transaction {i + 1}</TxLink>)}</p>}
          </div>
          {activity.status !== "running" && <button className="button small" onClick={dismiss}>Close</button>}
        </div>
      )}
    </div>
  );
}
