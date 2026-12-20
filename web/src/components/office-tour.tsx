import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { CircleHelp, Clock3, MapPin, Pause, Play } from "lucide-react";
import { idleLabel, setOfficePreference, tourPace, useOfficePreferences } from "@/lib/office-preferences";
import { reducedMotion, type OfficeCamera } from "@/lib/office-camera";
import { OfficeTour, type TourSnapshot, type Visit } from "@/lib/office-tour";

function delay(ms: number, signal: AbortSignal) {
  return new Promise<boolean>(resolve => {
    if (signal.aborted) return resolve(false);
    const cancel = () => { clearTimeout(timer); resolve(false); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", cancel); resolve(true); }, ms);
    signal.addEventListener("abort", cancel, { once: true });
  });
}

interface TourState {
  scope: string;
  paused: boolean;
  snapshot?: TourSnapshot;
  room?: string;
  outside: boolean;
  stage: RefObject<HTMLDivElement | null>;
  camera: OfficeCamera;
  changing: RefObject<AbortController | null>;
  zoom: (out: boolean, requested?: string, signal?: AbortSignal) => Promise<boolean>;
  autoNavigating: RefObject<boolean>;
}

export function useOfficeTour(input: TourState) {
  const { paused: pinned, idle, pace, reduce } = useOfficePreferences();
  const [notice, setNotice] = useState<{ visit: Visit; room?: string }>();
  const live = useRef(input);
  const tour = useMemo(() => new OfficeTour(Date.now()), [input.scope]);
  const active = useRef<{ visit: Visit; controller: AbortController } | null>(null);
  useLayoutEffect(() => { live.current = input; });
  useLayoutEffect(() => {
    if (!input.snapshot) return;
    const created = tour.update(input.snapshot);
    const current = active.current;
    if (current && !tour.valid(current.visit)) current.controller.abort();
    if (reducedMotion()) return;
    for (const id of created) {
      const room = input.stage.current?.querySelector<HTMLElement>('[data-department="' + CSS.escape(id) + '"]');
      if (!room) continue;
      const build = room.animate([
        { clipPath: "inset(96% 0 0)", filter: "brightness(.55)" },
        { clipPath: "inset(55% 0 0)", filter: "brightness(.85)" },
        { clipPath: "inset(0)", filter: "brightness(1.5)" },
        { clipPath: "inset(0)", filter: "brightness(1)" }
      ], { duration: 1300, easing: "steps(12, end)" });
      build.finished.catch(() => {});
    }
  }, [input.snapshot, input.stage, tour]);

  useEffect(() => {
    const manual = () => {
      active.current?.controller.abort();
      live.current.autoNavigating.current = false;
      tour.interact(Date.now());
    };
    const events = ["pointerdown", "pointermove", "wheel", "keydown", "input", "touchstart", "visibilitychange"];
    events.forEach(name => document.addEventListener(name, manual, { capture: true, passive: true }));
    const visit = async (target: Visit, signal: AbortSignal) => {
      const { stage, camera, zoom, outside, room } = live.current;
      const find = () => stage.current?.querySelector<HTMLElement>('[data-department="' + CSS.escape(target.room) + '"]:not([inert])');
      const wait = (ms: number) => delay(reducedMotion() ? 0 : ms, signal);
      const highlight = async (node: HTMLElement) => {
        node.dataset.tourTarget = "true";
        try { return await wait(480); }
        finally { delete node.dataset.tourTarget; }
      };
      setNotice({ visit: target, room: live.current.snapshot?.rooms.get(target.room) });
      if (outside || room !== target.room || target.kind === "construction") {
        if (!outside && !await zoom(true, room, signal)) return;
        if (!await wait(600)) return;
        const window = find();
        if (!window || !await camera.frame(window, undefined, true, signal) || !await highlight(window)) return;
        if (target.kind !== "construction" && !await zoom(false, target.room, signal)) return;
      }
      const destination = find();
      if (!destination || signal.aborted) return;
      if (target.kind !== "construction") {
        const agent = target.agent && destination.querySelector<HTMLElement>('[data-office-conversation="' + CSS.escape(target.agent) + '"]');
        if (!await camera.frame(agent || destination, 460, false, signal)) return;
        if (agent && !await highlight(agent)) return;
      }
      const adjustment = target.kind === "question" ? 1000 : target.kind === "construction" ? 0 : -1000;
      await delay(tourPace[pace] + adjustment, signal);
    };

    const tick = () => {
      const { stage, changing, paused, snapshot, outside, room } = live.current;
      const scene = stage.current;
      if (document.hidden || !scene || !snapshot || paused || pinned ||
          document.activeElement?.closest("input,textarea,select,[contenteditable=true]") ||
          document.querySelector("dialog[open],.office-popover,[aria-modal=true]") || getComputedStyle(scene).visibility === "hidden") {
        active.current?.controller.abort();
        return;
      }
      if (active.current || changing.current) return;
      const target = tour.next(Date.now(), outside ? undefined : room, idle * 1000);
      if (!target) return;
      const controller = new AbortController();
      active.current = { controller, visit: target };
      void visit(target, controller.signal).finally(() => {
        if (active.current?.controller === controller) {
          active.current = null;
          setNotice(undefined);
        }
      });
    };
    const timer = setInterval(tick, 200);
    return () => {
      clearInterval(timer);
      active.current?.controller.abort();
      events.forEach(name => document.removeEventListener(name, manual, true));
    };
  }, [tour, pinned, idle, pace, reduce]);

  const title = pinned ? "Resume automatic tour" : "Pause automatic tour";
  const Icon = notice?.visit.kind === "question" ? CircleHelp : notice?.visit.kind === "quota" ? Clock3 : MapPin;
  return {
    notice: notice && <div className="office-tour-notice" data-kind={notice.visit.kind} role="status">
      <Icon size={18} aria-hidden="true"/>
      <span>{notice.room && <strong>{notice.room}</strong>}{notice.visit.caption}</span>
    </div>,
    control: <button type="button" className="office-tour-toggle"
      title={title + (pinned ? "" : " · Starts after " + idleLabel(idle) + " of inactivity")} aria-label={title} aria-pressed={pinned}
      onClick={() => setOfficePreference("paused", !pinned)}>
      {pinned ? <Play size={15}/> : <Pause size={15}/>}<span>{pinned ? "Paused" : notice ? "Touring" : "Tour on"}</span>
    </button>
  };
}
