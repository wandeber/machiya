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

interface ActiveVisit {
  visit: Visit;
  controller: AbortController;
  returning: boolean;
}

export function useOfficeTour(input: TourState) {
  const { paused: pinned, idle, pace, reduce } = useOfficePreferences();
  const [notice, setNotice] = useState<{ visit: Visit; room?: string }>();
  const live = useRef(input);
  const tour = useMemo(() => new OfficeTour(Date.now()), [input.scope]);
  const active = useRef<ActiveVisit | null>(null);
  useLayoutEffect(() => { live.current = input; });
  useLayoutEffect(() => {
    if (!input.snapshot) return;
    const created = tour.update(input.snapshot);
    const current = active.current;
    if (current && !tour.valid(current.visit)) current.controller.abort();
    else if (current?.returning && tour.needsAttention(current.visit)) input.camera.stop();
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
  }, [input.snapshot, input.stage, input.camera, tour]);

  useEffect(() => {
    const manual = () => {
      active.current?.controller.abort();
      live.current.autoNavigating.current = false;
      tour.interact(Date.now());
    };
    const events = ["pointerdown", "pointermove", "wheel", "keydown", "input", "touchstart", "gesturestart", "gesturechange", "visibilitychange"];
    events.forEach(name => document.addEventListener(name, manual, { capture: true, passive: true }));
    const suspended = () => {
      const { stage, paused, snapshot } = live.current;
      const scene = stage.current;
      return document.hidden || !scene || !snapshot || paused || pinned ||
        document.activeElement?.closest("input,textarea,select,[contenteditable=true]") ||
        document.querySelector("dialog[open],.office-popover,[aria-modal=true]") || getComputedStyle(scene).visibility === "hidden";
    };
    const visit = async (stop: ActiveVisit) => {
      const { visit: target, controller: { signal } } = stop;
      const { stage, camera, zoom, outside, room } = live.current;
      const find = () => stage.current?.querySelector<HTMLElement>('[data-department="' + CSS.escape(target.room) + '"]:not([inert])');
      const findAgent = () => {
        const id = tour.subject(target)?.id;
        return id && find()?.querySelector<HTMLElement>('[data-office-conversation="' + CSS.escape(id) + '"]');
      };
      const wait = (ms: number) => delay(reducedMotion() ? 0 : ms, signal);
      const highlight = async (targetNode: HTMLElement) => {
        if (reducedMotion()) return !signal.aborted;
        // Mark only the character, never a desk, visiting guest or focusable button.
        const sprite = targetNode.querySelector<HTMLElement>("[data-office-sprite]");
        const node = sprite ?? targetNode;
        node.dataset.tourTarget = sprite ? target.kind === "question" ? "waiting" : "greet" : "window";
        try { return await wait(sprite ? 1120 : 600); }
        finally { delete node.dataset.tourTarget; }
      };
      setNotice({ visit: target, room: live.current.snapshot?.rooms.get(target.room) });
      if (outside || room !== target.room || target.kind === "construction") {
        if (!outside && !await zoom(true, room, signal)) return;
        if (!await wait(600)) return;
        const window = find();
        if (!window || !await camera.frame(window, undefined, true, signal)) return;
        if (target.kind !== "construction" && (!await highlight(window) || !await zoom(false, target.room, signal))) return;
      }
      const destination = find();
      if (!destination || signal.aborted) return;
      const construction = target.kind === "construction";
      const focus = construction ? destination : findAgent();
      if (!construction && !await camera.frame(focus || destination, 460, false, signal)) return;

      // The highlight is part of the close-up. Travel time is not.
      const centered = performance.now();
      const { focusMs, stopMs } = tourPace[pace];
      if (focus && !await highlight(focus)) return;
      const adjustment = target.kind === "question" ? 1000 : construction ? 0 : -1000;
      const end = centered + stopMs + adjustment;
      if (target.kind !== "question") {
        if (!await delay(Math.max(0, centered + focusMs - performance.now()), signal) || suspended()) return;
        if (!tour.needsAttention(target)) {
          stop.returning = true;
          const fitted = await camera.fit(700, signal);
          stop.returning = false;
          if (!fitted && !signal.aborted && tour.needsAttention(target)) {
            // A request for input arrived during the pullback.
            const agent = findAgent();
            if (agent) await camera.frame(agent, 360, false, signal);
          }
        }
      }
      await delay(Math.max(0, end - performance.now()), signal);
    };

    const tick = () => {
      const { changing, outside, room } = live.current;
      if (suspended()) {
        active.current?.controller.abort();
        return;
      }
      if (active.current || changing.current) return;
      const target = tour.next(Date.now(), outside ? undefined : room, idle * 1000);
      if (!target) return;
      const controller = new AbortController();
      active.current = { controller, visit: target, returning: false };
      void visit(active.current).finally(() => {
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
