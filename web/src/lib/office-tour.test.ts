import { expect, it } from "vitest";
import { OfficeTour, tourSnapshot } from "./office-tour";
import { boundCamera, cameraPath, fitCamera, zoomAt } from "./office-camera";
import type { ActivityItem } from "./activity";

const agent = (id: string, extra?: Partial<ActivityItem>): ActivityItem => ({
  id, source: "codex", name: id, project: id, state: "working", updatedAt: 1, ...extra
});
const snapshot = (...items: ActivityItem[]) => tourSnapshot(items, items, []);
const ask = (id: string) => agent(id, { questionPending: true });

it("starts at 15 seconds, groups events and makes one final pass through pending rooms", () => {
  const tour = new OfficeTour(0);
  tour.update(snapshot(agent("A"), agent("B")));
  expect(tour.next(15_000)).toBeUndefined();
  tour.update(snapshot(agent("A", { state: "completed" }), ask("B"), agent("C"), agent("d", { project: "C" })));
  expect(tour.next(14_999)).toBeUndefined();
  expect(tour.next(15_000)?.kind).toBe("construction");
  expect(tour.next(20_000)?.kind).toBe("completed");
  expect(tour.next(24_000)?.room).toBe("project/B");
  expect(tour.next(30_000, "project/B")).toBeUndefined();
  expect(tour.next(300_000)).toBeUndefined();
});

it("prioritizes the next office after a reply even for previously visited questions", () => {
  const tour = new OfficeTour(0);
  tour.update(snapshot(ask("A"), ask("B"), ask("C")));
  for (const id of ["A","B","C"]) expect(tour.next(15_000)?.agent).toBe(id);
  tour.interact(70_000);
  tour.update(snapshot(agent("A"), ask("B"), ask("C")));
  expect(tour.next(84_999, "project/A")).toBeUndefined();
  const next = tour.next(85_000, "project/A")!;
  expect(next.agent).toBe("B");
  tour.update(snapshot(agent("A"), agent("B"), ask("C")));
  expect(tour.valid(next)).toBe(false);
  tour.interact(86_000);
  expect(tour.next(101_000, "project/B")?.agent).toBe("C");
  expect(tour.next(110_000)).toBeUndefined();
});

it("waits for the configured idle interval before starting and after manual input", () => {
  const tour = new OfficeTour(0);
  tour.update(snapshot(ask("A"), ask("B")));
  expect(tour.next(15_000, "project/A", 30_000)).toBeUndefined();
  expect(tour.next(30_000, "project/A", 30_000)?.agent).toBe("B");
  tour.interact(32_000);
  expect(tour.next(61_999, "project/B", 30_000)).toBeUndefined();
  expect(tour.next(62_000, "project/B", 30_000)?.agent).toBe("A");
});

it("does not construct returning offices or make a second pass for quota", () => {
  const tour = new OfficeTour(0);
  tour.update(tourSnapshot([], [agent("A")], []));
  expect(tour.update(snapshot(agent("A", { state: "quota" })))).toEqual([]);
  expect(tour.next(15_000)?.kind).toBe("quota");
  expect(tour.next(25_000)).toBeUndefined();
  tour.update(snapshot(agent("A")));
  expect(tour.next(26_000)?.kind).toBe("resumed");
});

it("anchors zoom, frames a tall facade and continuously pulls back on long flights", () => {
  const view = { width: 900, height: 600 }, world = { width: 900, height: 2400 };
  const pose = fitCamera(view, world);
  expect(pose.scale).toBe(.25);
  const a = { x: 0, y: -100, scale: 1 }, b = { x: -300, y: -1700, scale: 1 };
  expect(zoomAt(a, { x: 30, y: 120 }, 2)).toEqual({ x: -30, y: -320, scale: 2 });
  expect(cameraPath(a, b, 0, view, true)).toEqual(a);
  expect(cameraPath(a, b, .5, view, true).scale).toBeLessThan(1);
  expect(cameraPath(a, b, 1, view, true).y).toBeCloseTo(b.y);
  expect(boundCamera({ ...a, x: -7200 }, view, world).x).toBeGreaterThan(-900);
});
