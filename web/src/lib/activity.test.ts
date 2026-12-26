import { expect, it } from "vitest";
import { activitySourceLabel, activityTree, conversationFilter, type ActivityItem } from "./activity";

const root: ActivityItem = { id: "desktop", source: "codex", name: "Launch", project: "demo", updatedAt: 1, state: "completed" };
const child: ActivityItem = { ...root, id: "child", source: "pi", parentId: root.id };
const worker: ActivityItem = { ...root, id: "leaf", source: "openchamber", parentId: child.id, state: "working", updatedAt: 2 };

it("keeps the path to a matching active grandchild without double counting its completed parents", () => {
  const tree = activityTree([child, root, worker], "openchamber", "demo", "working");
  expect(tree).toMatchObject([{ active: 1, count: 1, latest: 2, matches: false,
    children: [{ matches: false, children: [{ item: worker, matches: true }] }] }]);
});

it("keeps every participant visible when independent sources form a cycle", () => {
  const tree = activityTree([{ ...root, parentId: worker.id }, worker, child], null, "");
  expect(tree).toMatchObject([{ active: 1, count: 3 }]);
});

it("labels and finds a CLI conversation by its configured profile", () => {
  const external: ActivityItem = { ...root, id: "external", source: "codex-cli", codexProfile: "Softec" };
  expect(activitySourceLabel(external)).toBe("Codex CLI · Softec");
  expect(activityTree([root, external], "codex-cli", "softec")).toMatchObject([{ item: external }]);
  expect(activityTree([root, external], null, "softec   external demo")).toMatchObject([{ item: external }]);
  expect(activityTree([root, external], null, "softec desktop")).toEqual([]);
});

it("finds the same managed conversation by its copied ID or its window key", () => {
  const review = { ...root, id: "codex:team:thread", agentId: "agent_42", codexProfile: "Team" };
  const duplicate = { ...root, id: "codex:other:thread", agentId: "agent_24" };
  for (const search of ["codex:team:thread", "control:agent_42", "agent_42  Completed", "Team launch demo"]) {
    expect([duplicate, review].filter(conversationFilter(search))).toEqual([review]);
  }
});

it("filters withdrawn conversations from active views without hiding their descendants", () => {
  const hidden: ActivityItem = { ...root, withdrawnAt: 2 };
  const visibleChild: ActivityItem = { ...root, id: "child", parentId: hidden.id, state: "working" };
  expect(activityTree([hidden, visibleChild], null, "").map(node => node.item.id)).toEqual(["child"]);
  expect(activityTree([hidden, visibleChild], null, "", undefined, true)[0].item).toBe(hidden);
});
