import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Minus, Plus, Scan, SlidersHorizontal } from "lucide-react";
import { useOfficePreferences, wheelAction } from "@/lib/office-preferences";
import { OfficeCamera } from "@/lib/office-camera";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import styles from "./office-viewport.module.css";

const directions = { left: ArrowLeft, right: ArrowRight, top: ArrowUp, bottom: ArrowDown };
type Direction = keyof typeof directions;
type Indicator = { direction: Direction; key: string; label: string; count: number };
type Point = { x: number; y: number };

type Gesture = Event & { scale: number; clientX?: number; clientY?: number };

const interactive = "button,a,input,textarea,select,[role=button],[contenteditable=true],[draggable=true],[role=separator],dialog,[data-office-widget]";
const tileSelector = "[data-office-tile]";

function offscreenTiles(view: DOMRect, world: HTMLDivElement): Indicator[] {
  const { width, height } = view;
  if (width <= 0 || height <= 0) return [];
  const groups = new Map<Direction, Indicator & { distance: number }>();
  for (const tile of world.querySelectorAll<HTMLElement>(tileSelector)) {
    const rect = tile.getBoundingClientRect();
    const x = rect.right <= view.left ? rect.right - view.left - 1
      : rect.left >= view.left + width ? rect.left - view.left - width + 1 : 0;
    const y = rect.bottom <= view.top ? rect.bottom - view.top - 1
      : rect.top >= view.top + height ? rect.top - view.top - height + 1 : 0;
    if (!x && !y) continue;
    const direction = Math.abs(x) / width > Math.abs(y) / height ? x < 0 ? "left" : "right" : y < 0 ? "top" : "bottom";
    const current = groups.get(direction);
    const distance = Math.hypot(x, y);
    const count = (current?.count ?? 0) + 1;
    if (!current || distance < current.distance) groups.set(direction, {
      direction, key: tile.dataset.officeTile!, label: tile.dataset.officeTileLabel || "Office", count, distance
    });
    else current.count = count;
  }
  return [...groups.values()];
}

type CanvasRef = RefObject<HTMLDivElement | null>;


function DashboardEdges({ world, viewport, camera }: { world: CanvasRef; viewport: CanvasRef; camera: OfficeCamera }) {
  const overlay = useRef<HTMLDivElement>(null);
  const [indicators, setIndicators] = useState<Indicator[]>([]);
  useEffect(() => {
    const scene = world.current!;
    const shell = scene.closest<HTMLElement>(".office-shell")!;
    const hud = shell.querySelector<HTMLElement>(".office-hud");
    const scroll = viewport.current!;
    const layer = overlay.current!;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const bounds = scroll.getBoundingClientRect();
      const container = layer.parentElement!.getBoundingClientRect();
      const top = Math.max(bounds.top, hud?.getBoundingClientRect().bottom ?? 0);
      const bottom = Math.min(bounds.top + scroll.clientHeight, shell.getBoundingClientRect().bottom);
      const view = new DOMRect(bounds.left, top, scroll.clientWidth, bottom - top);
      const next = offscreenTiles(view, scene);
      layer.style.top = Math.max(0, top - container.top) + "px";
      layer.style.bottom = Math.max(0, container.bottom - bottom) + "px";
      setIndicators(previous => previous.length === next.length && previous.every((item, index) => {
        const updated = next[index];
        return item.direction === updated.direction && item.key === updated.key && item.label === updated.label && item.count === updated.count;
      }) ? previous : next);
    };
    const update = () => { if (!frame) frame = requestAnimationFrame(measure); };
    const observer = new ResizeObserver(update);
    observer.observe(shell);
    observer.observe(scene);
    observer.observe(scroll);
    if (hud) observer.observe(hud);
    const layout = new MutationObserver(update);
    layout.observe(scene, { subtree: true, childList: true, attributeFilter: ["data-office-layout", "data-office-tile-label"] });
    scene.addEventListener("office-camera", update);
    update();
    return () => {
      observer.disconnect();
      layout.disconnect();
      scene.removeEventListener("office-camera", update);
      cancelAnimationFrame(frame);
    };
  }, [world, viewport]);

  const reveal = (indicator: Indicator, keyboard: boolean) => {
    const scene = world.current!;
    const tile = scene.querySelector<HTMLElement>('[data-office-tile="' + CSS.escape(indicator.key) + '"]');
    if (!tile) return;
    const scroll = viewport.current!;
    void camera.frame(tile, 520, true);
    if (keyboard) {
      const control = Array.from(tile.querySelectorAll<HTMLElement>("button:not(:disabled),a[href]")).find(node => !node.closest("[inert]"));
      (control ?? scroll).focus({ preventScroll: true });
    }
  };

  return <div ref={overlay} className={styles.edges}>
    {indicators.map(indicator => {
      const Arrow = directions[indicator.direction];
      const edge = indicator.direction === "top" ? "above" : indicator.direction === "bottom" ? "below" : "to the " + indicator.direction;
      const label = `Show ${indicator.label} ${edge}` + (indicator.count > 1 ? ` (${indicator.count} off screen)` : "");
      return <button type="button" key={indicator.direction} className={styles.edge} data-direction={indicator.direction}
        aria-label={label} title={label} onClick={event => reveal(indicator, event.detail === 0)}>
        <Arrow size={16} aria-hidden="true"/>{indicator.count > 1 && <span>{indicator.count}</span>}
      </button>;
    })}
  </div>;
}

export function OfficeViewport({ children, stage, camera, controls, scene }: {
  children: ReactNode; stage: CanvasRef; camera: OfficeCamera; controls: ReactNode; scene?: string;
}) {
  const { wheel: wheelMode, edges, streamerMode } = useOfficePreferences();
  const viewport = useRef<HTMLDivElement>(null);
  const label = useRef<HTMLSpanElement>(null);
  const pointers = useRef(new Map<number, Point>());
  const [panning, setPanning] = useState(false);
  useLayoutEffect(() => camera.attach(stage.current!, label.current!), [camera, stage]);
  useLayoutEffect(() => { camera.reset(); }, [scene, camera]);

  useEffect(() => {
    const node = viewport.current!;
    const point = (x: number, y: number) => {
      const rect = node.getBoundingClientRect();
      return { x: x - rect.left, y: y - rect.top };
    };
    const wheel = (event: WheelEvent) => {
      if ((event.target as Element).closest("dialog,input,textarea,select,[data-office-widget]")) return;
      event.preventDefault();
      const pinch = event.ctrlKey || event.metaKey;
      if (wheelAction(wheelMode, event) === "pan") {
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? node.clientHeight : 1;
        camera.pan(-event.deltaX * unit, -event.deltaY * unit);
      }
      else camera.zoom(Math.exp(-event.deltaY * (event.deltaMode ? .06 : pinch ? .008 : .002)),
        point(event.clientX, event.clientY));
    };
    let scale = 1;
    const start = (event: Event) => { event.preventDefault(); scale = camera.pose.scale; };
    const gesture = (event: Event) => {
      event.preventDefault();
      const { scale: ratio, clientX, clientY } = event as Gesture;
      if (pointers.current.size < 2 && Number.isFinite(ratio)) camera.zoom(scale * ratio / camera.pose.scale,
        clientX !== undefined && clientY !== undefined ? point(clientX, clientY) : undefined);
    };
    const reveal = (event: Event) => {
      const target = event.target as HTMLElement;
      const bounds = node.getBoundingClientRect(), box = target.getBoundingClientRect();
      if (box.left < bounds.left || box.right > bounds.right || box.top < bounds.top || box.bottom > bounds.bottom) {
        void camera.frame(target.closest(tileSelector + ",[data-department]") ?? target, 420);
      }
    };
    node.addEventListener("wheel", wheel, { passive: false });
    node.addEventListener("gesturestart", start);
    node.addEventListener("gesturechange", gesture);
    node.addEventListener("office-reveal", reveal);
    node.addEventListener("focusin", reveal);
    return () => {
      node.removeEventListener("wheel", wheel);
      node.removeEventListener("gesturestart", start);
      node.removeEventListener("gesturechange", gesture);
      node.removeEventListener("office-reveal", reveal);
      node.removeEventListener("focusin", reveal);
    };
  }, [camera, wheelMode]);

  const finish = (event: React.PointerEvent) => {
    pointers.current.delete(event.pointerId);
    if (!pointers.current.size) setPanning(false);
  };
  return <div className={styles.frame} data-office-viewport data-panning={panning}>
    <div ref={viewport} className={styles.viewport} role="region" aria-label="Office canvas" tabIndex={0}
      onKeyDown={event => {
        if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || (event.target as Element).closest(interactive)) return;
        const offsets: Record<string, [number, number]> = {
          w: [0, 100], arrowup: [0, 100], a: [100, 0], arrowleft: [100, 0],
          s: [0, -100], arrowdown: [0, -100], d: [-100, 0], arrowright: [-100, 0]
        };
        const delta = offsets[event.key.toLowerCase()];
        if (delta) camera.pan(...delta, event.repeat ? 0 : 160);
        else if (event.key === "0") void camera.fit();
        else if (["+", "=", "-"].includes(event.key)) camera.zoom(event.key === "-" ? .8 : 1.25, undefined, 180);
        else return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onPointerDown={event => {
        if (event.button !== 0 || (event.target as Element).closest(interactive)) return;
        camera.stop();
        pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
        event.currentTarget.setPointerCapture(event.pointerId);
        event.currentTarget.focus({ preventScroll: true });
        setPanning(true);
      }}
      onPointerMove={event => {
        const previous = pointers.current.get(event.pointerId);
        if (!previous) return;
        const other = [...pointers.current.values()].find(p => p !== previous);
        const x = event.clientX, y = event.clientY;
        if (other) {
          const old = Math.hypot(previous.x - other.x, previous.y - other.y);
          const next = Math.hypot(x - other.x, y - other.y);
          const rect = event.currentTarget.getBoundingClientRect();
          if (old && next) camera.zoom(next / old, { x: other.x - rect.left, y: other.y - rect.top });
        } else camera.pan(x - previous.x, y - previous.y);
        pointers.current.set(event.pointerId, { x, y });
      }} onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}>
      <div className="office-content" ref={stage}>{children}</div>
    </div>
    <div className={styles.controls} role="group" aria-label="Office zoom">
      {controls}
      <button type="button" aria-label="Zoom out on the office canvas" onClick={() => camera.zoom(.8, undefined, 200)}><Minus size={16}/></button>
      <button type="button" aria-label="Fit office canvas to window" title="Fit to window (0)" onClick={() => void camera.fit()}>
        <Scan size={14} aria-hidden="true"/><span ref={label}/>
      </button>
      <button type="button" aria-label="Zoom in on the office canvas" onClick={() => camera.zoom(1.25, undefined, 200)}><Plus size={16}/></button>
      <a className={styles.settings} href="#/settings" aria-label="Camera and tour settings" title="Camera and tour settings">
        <SlidersHorizontal size={15} aria-hidden="true"/>
      </a>
    </div>
    {edges && <DashboardEdges key={String(streamerMode)} world={stage} viewport={viewport} camera={camera}/>}
  </div>;
}
