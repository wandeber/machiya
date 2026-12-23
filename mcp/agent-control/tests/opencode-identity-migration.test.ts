import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { migrateOpenCodeConfig } from "../../../scripts/migrate-opencode-identity.mjs";

const launcher = "/fixture/.local/bin/machiya-mcp";
const cwd = "/fixture/.config/opencode";
const config = `{
  "provider": {"fixture": {"options": {"apiKey": "fixture-secret"}}},
  "mcp": {
    "agent_control": {
      "type": "local",
      "command": ["sh", "/frozen/plugins/cache/agent-control/agent-control/0.3.0/mcp/agent-control/run-agent-control-mcp.sh"],
      "cwd": "/frozen/plugins/cache/agent-control/agent-control/0.3.0",
      "environment": {"PATH":"fixture-path"},
      "timeout": 30000
    },
    "other": {"type": "local", "command": ["other"]}
  }
}`;

test("redirects only the legacy MCP command to the stable Machiya launcher and supports rollback", () => {
  const original = JSON.parse(config);
  const next = migrateOpenCodeConfig(config, launcher, cwd);
  expect(JSON.parse(next)).toEqual({ ...original, mcp: { ...original.mcp, agent_control: { ...original.mcp.agent_control, command: ["sh", launcher], cwd } } });
  expect(next).toContain('"provider": {"fixture": {"options": {"apiKey": "fixture-secret"}}}');
  expect(migrateOpenCodeConfig(next, launcher, cwd)).toBe(next);
  expect(JSON.parse(migrateOpenCodeConfig(next, launcher, cwd, original.mcp.agent_control))).toEqual(original);
});

test("does not replace a customized MCP command", () => {
  const original = JSON.parse(config); original.mcp.agent_control.command = ["custom-command"];
  expect(() => migrateOpenCodeConfig(JSON.stringify(original), launcher, cwd)).toThrow("custom control MCP command");
});

test("preserves custom wrappers and additional MCP arguments even when they reference the legacy script", () => {
  const original = JSON.parse(config);
  original.mcp.agent_control.command.push("--custom");
  expect(() => migrateOpenCodeConfig(JSON.stringify(original), launcher, cwd)).toThrow("custom control MCP command");
  original.mcp.agent_control.command = ["my-wrapper", original.mcp.agent_control.command[1]];
  expect(() => migrateOpenCodeConfig(JSON.stringify(original), launcher, cwd)).toThrow("custom control MCP command");
});

test.skipIf(process.platform === "win32")("moves and rolls back a skills-only installation without rewriting unrelated preferences", () => {
  const home = mkdtempSync(join(tmpdir(), "machiya-skill-migration-"));
  const script = fileURLToPath(new URL("../../../scripts/migrate-opencode-identity.mjs", import.meta.url));
  const env = { ...process.env, XDG_CONFIG_HOME: home, MACHIYA_BIN_DIR: home, MACHIYA_SHARE_DIR: home };
  const start = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [script, ...args], { env, encoding: "utf8" }));
  try {
    const file = join(home, "opencode/opencode.json"), link = join(home, "opencode/skills/flow-author");
    const target = join(home, "skills/flow-author"), previous = "/fixture/plugins/cache/agent-control/agent-control/0.3.0/skills/flow-author";
    mkdirSync(join(home, "opencode/skills"), { recursive: true });
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "SKILL.md"), "fixture");
    writeFileSync(join(home, "machiya-mcp"), "");
    writeFileSync(file, '{ "provider": {} }');
    symlinkSync(previous, link);
    expect(start("plan")).toMatchObject({ needsConfigMigration: false, needsSkillsMigration: true });
    const record = start("activate");
    expect(readlinkSync(link)).toBe(target);
    start("rollback", record.rollbackRecord);
    expect(readlinkSync(link)).toBe(previous);
    expect(readFileSync(file, "utf8")).toBe('{ "provider": {} }');
  } finally { rmSync(home, { recursive: true, force: true }); }
});
