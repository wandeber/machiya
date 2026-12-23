import { getPreference, setPreference } from "../lib/machiya-storage";
import { useQuery } from "@tanstack/react-query";
import { Activity, Settings } from "lucide-react";
import { useId, useState } from "react";
import { roomRequest } from "@/lib/room-request";
import type { SystemCapacity, SystemSnapshot } from "../../../mcp/agent-control/src/rooms/system-stats";
import styles from "./system-room.module.css";

type Refresh = { mode: "live" | "interval"; seconds: number };

const updateKey = "machiya.widgets.system.refresh";
const defaultRefresh: Refresh = { mode: "interval", seconds: 5 };
const gibibytes = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

function validInterval(seconds: unknown): seconds is number {
  return typeof seconds === "number" && Number.isInteger(seconds) && seconds >= 2 && seconds <= 3600;
}

function readRefresh(): Refresh {
  try {
    const saved = JSON.parse(getPreference(localStorage, updateKey) ?? "null");
    if (validInterval(saved?.seconds) && (saved.mode === "live" || saved.mode === "interval")) return saved;
  } catch { /* The widget can use its default without storage. */ }
  return defaultRefresh;
}

function inGiB(value: number) {
  return gibibytes.format(value / 2 ** 30);
}

function usagePercent(capacity: SystemCapacity) {
  return Math.round((1 - capacity.availableBytes / capacity.totalBytes) * 100);
}

function Metric({ label, percent, display, description }: {
  label: string; percent: number | null; display?: string; description?: string;
}) {
  return <div className={styles.metric}>
    <div className={styles.reading}><span>{label}</span><strong title={description}>{display ?? "—"}</strong></div>
    {percent === null ? <div className={styles.track} aria-hidden="true" /> : <div className={styles.track} role="meter"
      aria-label={`${label} usage`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-valuetext={description ?? `${percent}% used`}>
      <i data-level={percent >= 95 ? "high" : percent >= 85 ? "elevated" : undefined} style={{ width: `${percent}%` }} />
    </div>}
  </div>;
}

export function SystemRoomPreview() {
  const [refresh, setRefresh] = useState(readRefresh);
  const [settings, setSettings] = useState(false);
  const settingsId = useId();
  const interval = refresh.mode === "live" ? 1000 : refresh.seconds * 1000;
  const query = useQuery({
    queryKey: ["desktop", "system-stats"],
    queryFn: ({ signal }) => roomRequest<SystemSnapshot>("system", "", "GET", undefined, signal),
    staleTime: interval,
    refetchInterval: interval,
    refetchIntervalInBackground: false,
    retry: false,
  });

  function changeRefresh(next: Refresh) {
    setRefresh(next);
    try { setPreference(localStorage, updateKey, JSON.stringify(next)); }
    catch { /* Apply the selection for the current widget even without storage. */ }
  }

  const cpu = query.data?.cpuPercent ?? null;
  const ram = query.data?.ram;
  const disk = query.data?.disk;
  const usedRam = ram && inGiB(ram.totalBytes - ram.availableBytes);
  const freeDisk = disk && inGiB(disk.availableBytes);
  const unavailable = query.isError || (query.data && cpu === null && !ram && !disk);
  return <section className={styles.preview} aria-label="System monitor">
    <header className={styles.heading}>
      <Activity size={17} aria-hidden="true" />
      <strong>System</strong>
      <button type="button" className={styles.settingsButton} aria-label="System widget settings" title="System widget settings"
        aria-expanded={settings} aria-controls={settings ? settingsId : undefined} onClick={() => setSettings(open => !open)}>
        <Settings size={15} aria-hidden="true" />
      </button>
    </header>
    {settings && <div id={settingsId} className={styles.settings}>
      <label>Refresh mode
        <select value={refresh.mode} onChange={event => changeRefresh({
          ...refresh, mode: event.currentTarget.value === "live" ? "live" : "interval",
        })}>
          <option value="live">Live (1 second)</option>
          <option value="interval">Custom interval</option>
        </select>
      </label>
      {refresh.mode === "interval" && <form onSubmit={event => {
        event.preventDefault();
        const seconds = Number(new FormData(event.currentTarget).get("seconds"));
        if (validInterval(seconds)) changeRefresh({ mode: "interval", seconds });
      }}>
        <label>Interval in seconds<input name="seconds" type="number" min="2" max="3600" required defaultValue={refresh.seconds} /></label>
        <button type="submit">Apply</button>
      </form>}
    </div>}
    <div className={styles.metrics}>
      <Metric label="CPU" percent={cpu} display={cpu === null ? undefined : `${cpu}%`} />
      <Metric label="RAM" percent={ram ? usagePercent(ram) : null}
        display={ram ? `${usedRam} / ${inGiB(ram.totalBytes)} GiB` : undefined}
        description={ram ? `${usedRam} GiB used of ${inGiB(ram.totalBytes)} GiB` : undefined} />
      <Metric label="Disk" percent={disk ? usagePercent(disk) : null}
        display={disk ? `${freeDisk} GiB free` : undefined}
        description={disk ? `${freeDisk} GiB available of ${inGiB(disk.totalBytes)} GiB on the home volume` : undefined} />
      {unavailable && <p className={styles.status} role="status">{query.isError && query.data ? "Last available reading" : "System metrics unavailable"}</p>}
    </div>
  </section>;
}
