import { mkdtempSync, realpathSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { launchDirectory } from "../src/core/launch-context.js";
import { withMcpCaller } from "../src/core/caller-context.js";
import { isOfficeProject } from "../src/activity/chat.js";
import type { AgentController } from "../src/core/controller.js";

it("requires a real launch project and keeps run and worktree boundaries", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "office-project-")));
  const project = join(root, "main"), worktree = join(root, "task");
  const controller = { getRun: () => ({ repo_dir: project }) } as unknown as AgentController;
  try {
    mkdirSync(project);
    const git = (...args: string[]) => execFileSync("git", ["-C", project, ...args], { stdio: "ignore" });
    git("init");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "Base");
    git("worktree", "add", "--detach", worktree);
    withMcpCaller({}, () => {
      expect(() => launchDirectory(controller, {})).toThrow(/absolute repo_dir/);
      expect(() => launchDirectory(controller, { repo_dir: "." })).toThrow(/absolute repo_dir/);
      expect(launchDirectory(controller, { run_id: "run" })).toBe(project);
      expect(launchDirectory(controller, { repo_dir: worktree })).toBe(worktree);
      expect(() => launchDirectory(controller, { run_id: "run", repo_dir: worktree })).toThrow(/existing run/);
    });
    expect(isOfficeProject(worktree, project)).toBe(true);
    expect(isOfficeProject(root, project)).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
