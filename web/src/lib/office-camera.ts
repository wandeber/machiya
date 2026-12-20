import { reduceCameraMotion as reducedMotion } from "./office-preferences";

export interface CameraPose { x: number; y: number; scale: number }
export interface CameraSize { width: number; height: number }
type Point = Pick<CameraPose, "x" | "y">;

export function zoomAt(origin: CameraPose, point: Point, scale: number): CameraPose {
  const ratio = scale / origin.scale;
  return { scale, x: point.x - (point.x - origin.x) * ratio, y: point.y - (point.y - origin.y) * ratio };
}

export function fitCamera(view: CameraSize, world: CameraSize, whole = true): CameraPose {
  const scale = Math.min(1, view.width / world.width, whole ? view.height / world.height : 1);
  return { scale, x: (view.width - world.width * scale) / 2, y: Math.max(0, (view.height - world.height * scale) / 2) };
}

export function boundCamera(pose: CameraPose, view: CameraSize, world: CameraSize): CameraPose {
  // Retain a strip of the world on each axis, even at the ends of a throw.
  const limit = (offset: number, extent: number, visible: number) => {
    const strip = Math.min(visible * .32, extent * pose.scale * .5);
    return Math.max(strip - extent * pose.scale, Math.min(visible - strip, offset));
  };
  return { ...pose, x: limit(pose.x, world.width, view.width), y: limit(pose.y, world.height, view.height) };
}

export function cameraPath(from: CameraPose, to: CameraPose, t: number, view: CameraSize, fly: boolean) {
  const progress = t * t * (3 - 2 * t);
  const mix = (a: number, b: number) => a + (b - a) * progress;
  const cx = view.width / 2, cy = view.height / 2;
  const start = { x: (cx - from.x) / from.scale, y: (cy - from.y) / from.scale };
  const end = { x: (cx - to.x) / to.scale, y: (cy - to.y) / to.scale };
  const distance = Math.hypot((start.x - end.x) / view.width, (start.y - end.y) / view.height);
  const arc = fly ? Math.min(3, Math.max(0, distance - .55)) * Math.sin(Math.PI * progress) : 0;
  const scale = mix(from.scale, to.scale) / (1 + arc);
  return { scale, x: cx - mix(start.x, end.x) * scale, y: cy - mix(start.y, end.y) * scale };
}

export { reducedMotion };

// One camera for the entire world. Its pose lives outside React so motion never
// causes an agent, grid or transcript to render on every animation frame.
export class OfficeCamera {
  private stage?: HTMLElement;
  private view = { width: 1, height: 1 };
  private world = { width: 1, height: 1 };
  private cancel?: () => void;
  private scaleLabel?: HTMLElement;
  private autoFit: "width" | "whole" | false = "width";
  private framed?: Element;
  pose: CameraPose = { x: 0, y: 0, scale: 1 };

  attach(stage: HTMLElement, label: HTMLElement) {
    this.stage = stage;
    this.scaleLabel = label;
    const measure = () => {
      const area = stage.parentElement!;
      if (!area.clientWidth || !area.clientHeight || !stage.offsetHeight) return;
      const resized = this.view.width !== area.clientWidth || this.view.height !== area.clientHeight;
      const before = this.view;
      this.view = { width: area.clientWidth, height: area.clientHeight };
      this.world = { width: stage.offsetWidth, height: stage.offsetHeight };
      if (resized && !this.autoFit && !this.cancel) {
        if (this.framed && stage.contains(this.framed)) {
          void this.frame(this.framed, 0);
          return;
        }
        this.pose = { ...this.pose, x: this.pose.x + (this.view.width - before.width) / 2,
          y: this.pose.y + (this.view.height - before.height) / 2 };
      }
      this.render(this.autoFit ? fitCamera(this.view, this.world, this.autoFit === "whole") : this.pose);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(stage.parentElement!);
    observer.observe(stage);
    measure();
    return () => { observer.disconnect(); this.stop(); this.stage = undefined; this.scaleLabel = undefined; };
  }

  private render(pose: CameraPose) {
    const stage = this.stage;
    if (!stage) return;
    this.pose = boundCamera(pose, this.view, this.world);
    const { x, y, scale } = this.pose;
    stage.style.transform = "translate3d(" + x + "px," + y + "px,0) scale(" + scale + ")";
    const label = Math.round(scale * 100) + "%";
    if (this.scaleLabel && this.scaleLabel.textContent !== label) this.scaleLabel.textContent = label;
    stage.dispatchEvent(new Event("office-camera"));
  }

  stop() { this.cancel?.(); }

  private move(to: CameraPose, duration = 0, fly = false, signal?: AbortSignal): Promise<boolean> {
    this.stop();
    if (signal?.aborted || !this.stage) return Promise.resolve(false);
    this.autoFit = false;
    this.framed = undefined;
    if (!duration || reducedMotion()) {
      this.render(to);
      return Promise.resolve(true);
    }
    const from = this.pose;
    return new Promise(resolve => {
      let frame = 0;
      const finish = (completed: boolean) => {
        cancelAnimationFrame(frame);
        this.cancel = undefined;
        signal?.removeEventListener("abort", cancel);
        resolve(completed);
      };
      const cancel = () => finish(false);
      this.cancel = cancel;
      signal?.addEventListener("abort", cancel, { once: true });
      const start = performance.now();
      const step = (now: number) => {
        const t = Math.min(1, Math.max(0, (now - start) / duration));
        this.render(cameraPath(from, to, t, this.view, fly));
        if (t === 1) finish(true);
        else frame = requestAnimationFrame(step);
      };
      frame = requestAnimationFrame(step);
    });
  }

  restore(pose: CameraPose) {
    if ([pose.scale, pose.x, pose.y].every(Number.isFinite) && pose.scale > 0 && pose.scale <= 3) void this.move(pose);
  }

  pan(x: number, y: number, duration = 0) {
    void this.move({ ...this.pose, x: this.pose.x + x, y: this.pose.y + y }, duration);
  }

  zoom(ratio: number, point?: Point, duration = 0) {
    const min = Math.min(.35, fitCamera(this.view, this.world).scale);
    const scale = Math.min(3, Math.max(min, this.pose.scale * ratio));
    void this.move(zoomAt(this.pose, point ?? { x: this.view.width / 2, y: this.view.height / 2 }, scale), duration);
  }

  reset() {
    this.stop();
    this.autoFit = "width";
    this.framed = undefined;
    const stage = this.stage;
    if (!stage) return;
    this.world = { width: stage.offsetWidth || 1, height: stage.offsetHeight || 1 };
    this.render(fitCamera(this.view, this.world, false));
  }

  async fit(duration = 480, signal?: AbortSignal) {
    if (signal?.aborted) return false;
    const { view, world } = this;
    const done = await this.move(fitCamera(view, world), duration, false, signal);
    // Keep an automatic overview fitted as widgets load or the window resizes.
    // The next pan, zoom or visit takes control again through move().
    if (done && signal && !signal.aborted) {
      this.autoFit = "whole";
      if (view !== this.view || world !== this.world) this.render(fitCamera(this.view, this.world));
    }
    return done;
  }

  frame(node: Element, duration?: number, fly = false, signal?: AbortSignal) {
    if (!this.stage?.contains(node)) return Promise.resolve(false);
    const world = this.stage.getBoundingClientRect();
    const rect = node.getBoundingClientRect();
    const x = (rect.left + rect.width / 2 - world.left) / this.pose.scale;
    const y = (rect.top + rect.height / 2 - world.top) / this.pose.scale;
    const { width, height } = this.view;
    const scale = Math.min(fly ? 1.45 : 1.12, width * .92 * this.pose.scale / Math.max(1, rect.width),
      height * .88 * this.pose.scale / Math.max(1, rect.height));
    const target = { x: width / 2 - x * scale, y: height / 2 - y * scale, scale };
    const distance = Math.hypot(this.pose.x - target.x, this.pose.y - target.y);
    const flight = this.move(target, duration ?? Math.min(1800, 600 + distance * .45), fly, signal);
    this.framed = node;
    return flight;
  }
}
