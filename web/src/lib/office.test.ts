import { expect, it } from "vitest";
import type { ActivityItem } from "./activity";
import { commonOffice, departmentSignal, projectDirectory, projectFolderName } from "./office";

it("keeps the absolute project path for chat and displays only its last folder", () => {
  for (const path of ["C:\\Work\\My Game\\", "D:/Work/My Game", "\\\\studio\\art\\My Game", "/work/My Game"]) {
    expect(projectDirectory(path)).toBe(path);
    expect(projectFolderName(path)).toBe("My Game");
  }
  expect(projectDirectory("C:relative")).toBe("");
  expect(projectDirectory("work/game")).toBe("");
});

const session: ActivityItem = {
  id: "art", name: "Painter", project: "Game", source: "codex", state: "working", updatedAt: 1,
};

it("shows standalone sessions and their children without duplicating department work", () => {
  const floor = commonOffice([
    { ...session, inOffice: true, definitionId: "artist" },
    { ...session, id: "assigned-child", parentId: "art", source: "pi" },
    { ...session, id: "standalone", definitionId: "artist", projectId: "game-folder", source: "codex-cli" },
    { ...session, id: "child", parentId: "standalone", project: "", source: "openchamber" },
  ], 2);
  expect(floor.sessions.map(s => s.id)).toEqual(["standalone", "child"]);
  expect(floor.projects).toEqual([{ id: "game-folder", name: "Game", states: ["working", "working"] }]);
  expect(floor.present.find(m => m.item.id === "child")?.parent).toBe("Painter");
});

it("distinguishes paused sessions, explicit dismissal and ordinary history", () => {
  const floor = commonOffice([
    session,
    { ...session, id: "waiting", state: "waiting" },
    { ...session, id: "paused", state: "paused", updatedAt: 880_000 },
    { ...session, id: "break", state: "completed", updatedAt: 895_000 },
    { ...session, id: "past", state: "completed" },
    { ...session, id: "dismissed", state: "paused", updatedAt: 900_000, withdrawnAt: 900_100 },
  ], 905_000);
  expect(floor.present.map(member => member.item.id).sort()).toEqual(["art", "break", "paused", "waiting"]);
  expect(floor.sessions).toHaveLength(6);
});

it("keeps an active descendant visible when its parent leaves the office", () => {
  const floor = commonOffice([
    { ...session, state: "completed", withdrawnAt: 2 },
    { ...session, id: "child", parentId: session.id, state: "working" },
  ], 3);
  expect(floor.present.map(member => member.item.id)).toEqual(["child"]);
  expect(floor.present[0]?.parent).toBeUndefined();
});

it("keeps the light on while a teammate needs input", () => {
  expect(departmentSignal(["working", "waiting", "idle"])).toMatchObject({ working: 1, waiting: true });
});

it("marks only the project with a subagent question even when its activity signal ages out", () => {
  const floor = commonOffice([
    session,
    { ...session, id: "child", parentId: session.id, project: "", state: "unknown", questionPending: true },
    { ...session, id: "other", project: "Other", state: "waiting" },
  ], 905_000);
  expect(floor.present.find(member => member.item.id === "child")?.item.questionPending).toBe(true);
  expect(floor.projects.filter(project => project.questionPending).map(project => project.name)).toEqual(["Game"]);
});

it("counts work that continues after the department assignment finishes", () => {
  expect(departmentSignal(["completed", "working"], "completed")).toMatchObject({ status: "working", working: 1 });
});

it("distinguishes queued work from a lit window", () => {
  expect(departmentSignal(["queued", "completed"], "running")).toMatchObject({ status: "queued", working: 0 });
});

it("labels an explicit pause without turning it into generic input waiting", () => {
  expect(departmentSignal(["paused"])).toMatchObject({ status: "paused", caption: "Paused", waiting: false });
  expect(departmentSignal(["waiting"])).toMatchObject({ status: "waiting", caption: "Waiting for input" });
});

it("drops stale light and input indicators when the office disconnects", () => {
  expect(departmentSignal(["working", "waiting"], "running", true)).toMatchObject({
    status: "unknown", working: 0, waiting: false,
  });
});

it("keeps a quota wait visible without asking for input", () => {
  const floor = commonOffice([{ ...session, state: "quota" }], 999_999);
  expect(floor.present).toHaveLength(1);
  expect(departmentSignal(floor.projects[0].states)).toMatchObject({ waiting: false, caption: "Waiting for quota" });
  expect(departmentSignal(["quota", "waiting"]).waiting).toBe(true);
});
