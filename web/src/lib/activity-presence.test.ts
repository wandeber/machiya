import { expect, it } from "vitest";
import type { ActivityItem } from "./activity";
import { activityDismissAction } from "./activity-presence";

const paused: ActivityItem = { id: "agent", source: "codex", name: "Agent", project: "Demo", state: "paused", updatedAt: 1 };

it("offers retirement only for inactive conversations without pending work", () => {
  expect(activityDismissAction(paused)).toMatchObject({ enabled: true, label: "Dismiss from office" });
  expect(activityDismissAction({ ...paused, state: "working" })).toMatchObject({ enabled: false, label: "Interrupt first" });
  expect(activityDismissAction({ ...paused, state: "waiting" })).toMatchObject({ enabled: false, label: "Resolve pending work first" });
  expect(activityDismissAction({ ...paused, questionPending: true })).toMatchObject({ enabled: false, label: "Resolve pending work first" });
  expect(activityDismissAction({ ...paused, state: "unknown" })).toMatchObject({ enabled: false, label: "Wait for a settled state" });
});

it("keeps withdrawn conversations in history with a clear return condition", () => {
  expect(activityDismissAction({ ...paused, withdrawnAt: 2 })).toMatchObject({
    enabled: false, label: "Dismissed from office", description: expect.stringContaining("New work")
  });
});
