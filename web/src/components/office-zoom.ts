import { getPreference, setPreference } from "../lib/machiya-storage";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { OfficeCamera, reducedMotion } from "@/lib/office-camera";

function initialView(key: string | undefined, count: number) {
  const saved = key && getPreference(localStorage, key);
  return { key, outside: saved ? saved === "outside" : count > 6 };
}

export function useOfficeZoom(id: string | undefined, count: number, paused: boolean,
  onZoom: (out: boolean, target: string | undefined, automatic: boolean) => void) {
  const stage = useRef<HTMLDivElement>(null);
  const [camera] = useState(() => new OfficeCamera());
  const key = id && "machiya.office.zoom." + id;
  const [view, setView] = useState(() => initialView(key, count));
  const lastTarget = useRef<string>(undefined);
  const changing = useRef<AbortController | null>(null);
  const state = useRef({ onZoom, outside: view.outside });
  useLayoutEffect(() => { state.current = { onZoom, outside: view.outside }; });
  useLayoutEffect(() => () => { changing.current?.abort(); camera.stop(); }, [key, camera]);
  if (view.key !== key) setView(initialView(key, count));

  const showOutside = useCallback((out: boolean) => {
    changing.current?.abort();
    if (key) setPreference(localStorage, key, out ? "outside" : "inside");
    setView(current => current.key === key && current.outside === out ? current : { key, outside: out });
  }, [key]);

  const zoom = useCallback(async (out: boolean, requested?: string, signal?: AbortSignal) => {
    const scene = stage.current;
    if (!scene || signal?.aborted || changing.current) return false;
    if (state.current.outside === out) return true;
    const controller = new AbortController();
    changing.current = controller;
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    const targets = () => Array.from(scene.querySelectorAll<HTMLElement>("[data-department]:not([inert])"));
    const bounds = scene.parentElement!.getBoundingClientRect();
    const rank = (node: HTMLElement) => {
      const rect = node.getBoundingClientRect();
      if (node.dataset.department === lastTarget.current && rect.bottom > bounds.top && rect.top < bounds.bottom &&
          rect.right > bounds.left && rect.left < bounds.right) return -1;
      return Math.hypot(rect.left + rect.width / 2 - bounds.left - bounds.width / 2,
        rect.top + rect.height / 2 - bounds.top - bounds.height / 2);
    };
    const rooms = targets();
    const from = rooms.find(room => room.dataset.department === requested) ??
      rooms.map(node => ({ node, rank: rank(node) })).sort((a,b) => a.rank - b.rank)[0]?.node;
    const department = from?.dataset.department;
    lastTarget.current = department;
    let to: HTMLElement | undefined;
    const update = () => {
      if (controller.signal.aborted || stage.current !== scene) return;
      flushSync(() => {
        state.current.onZoom(out, requested ?? (department === "general" ? undefined : department), !!signal);
        setView({ key, outside: out });
      });
      if (!signal && key) setPreference(localStorage, key, out ? "outside" : "inside");
      camera.reset();
      to = targets().find(room => room.dataset.department === department);
      if (to) void camera.frame(to, 0);
      if (!signal) (out ? to : to?.querySelector<HTMLButtonElement>(".office-sign > button"))?.focus({ preventScroll: true });
    };
    try {
      if (!from || reducedMotion()) update();
      else if (document.startViewTransition) {
        from.style.viewTransitionName = "office-target";
        const transition = document.startViewTransition(() => {
          update();
          if (to) to.style.viewTransitionName = "office-target";
        });
        controller.signal.addEventListener("abort", () => transition.skipTransition(), { once: true });
        await transition.finished;
      } else {
        const fade = async (entering: boolean) => {
          const motion = scene.animate([{ opacity: 1 }, { opacity: 0 }],
            { duration: 220, direction: entering ? "reverse" : "normal", easing: "ease-in-out" });
          controller.signal.addEventListener("abort", () => motion.cancel(), { once: true });
          await motion.finished.catch(() => {});
        };
        await fade(false);
        update();
        if (!controller.signal.aborted) await fade(true);
      }
      return !controller.signal.aborted;
    } finally {
      if (from) from.style.viewTransitionName = "";
      if (to) to.style.viewTransitionName = "";
      signal?.removeEventListener("abort", abort);
      changing.current = null;
    }
  }, [key, camera]);

  useEffect(() => {
    if (paused) return;
    const keys = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented || event.repeat ||
          (event.target as Element)?.closest?.("input,textarea,select,[contenteditable=true],.office-popover,.question-inbox,dialog")) return;
      if (event.key === "Escape") {
        if (changing.current) changing.current.abort();
        else if (!state.current.outside) void zoom(true);
        else void camera.fit();
      } else if (["-", "+", "="].includes(event.key)) {
        event.preventDefault();
        void zoom(event.key === "-");
      }
    };
    document.addEventListener("keydown", keys);
    return () => document.removeEventListener("keydown", keys);
  }, [paused, zoom, camera]);
  return { stage, outside: view.outside, zoom, showOutside, camera, changing };
}
