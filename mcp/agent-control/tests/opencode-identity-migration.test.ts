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
