import type { ActivitySource, ActivityState } from "@/lib/activity";

/** Only the working pose types. Other poses remain legible with motion disabled. */
export function ActivityBot({ source, state }: { source: ActivitySource; state: ActivityState }) {
  return <svg viewBox="0 0 64 54" className="activity-bot" data-source={source} data-state={state} aria-hidden="true">
    <ellipse cx="32" cy="49" rx="27" ry="3" fill="currentColor" opacity=".12" />
    <g className="bot-head">
      <path d="M32 13V6" stroke="currentColor" strokeWidth="2.5" />
      {source === "pi" ? <path d="M26 3h12l-2 5h-8Z" fill="currentColor" />
        : <circle cx="32" cy="5" r="3.5" fill="currentColor" />}
      <rect x="7" y="19" width="50" height="12" rx="4" fill="currentColor" />
      <rect x="11" y="10" width="42" height="28" rx="10" fill="currentColor" />
      <rect x="13" y="12" width="38" height="24" rx="8" fill="white" opacity=".26" />
      <rect x="16" y="15" width="32" height="18" rx="6" fill="#192839" />
      <path d="M20 18h14" stroke="white" strokeLinecap="round" opacity=".13" />
      <g fill="none" stroke="#dcfff8" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" className="bot-eyes">
        {state === "completed" ? <path d="m22 26 3-3 3 3m8 0 3-3 3 3" />
          : state === "failed" ? <path d="m23 22 4 4m0-4-4 4m14-4 4 4m0-4-4 4" />
          : state === "stopped" || state === "paused" || state === "unknown" ? <path d="M23 25h5m8 0h5" />
          : <path d="M25 22.5v4m14-4v4" />}
      </g>
    </g>
    <rect x="18" y="37" width="28" height="9" rx="4" fill="currentColor" />
    <path d="M9 42h46l4 6H5Z" fill="#43536b" stroke="#43536b" strokeWidth="2" strokeLinejoin="round" />
    <path d="M11 45h42" stroke="#c1ccdc" strokeWidth="2" strokeDasharray="4 2" />
    <g stroke="currentColor" strokeWidth="2.3" fill="var(--bot-hand)">
      <rect className="bot-left" x="11" y="36" width="13" height="8" rx="4" />
      <rect className="bot-right" x="40" y="36" width="13" height="8" rx="4" />
    </g>
  </svg>;
}
