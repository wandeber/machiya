import { parse } from "smol-toml";
import { expect, test } from "vitest";
import { migrateCodexIdentity } from "../../../scripts/migrate-codex-identity.mjs";

const config = `# Existing configuration
model = "fixture-model"

[plugins."agent-control@agent-control"]
enabled = true # legacy

[plugins."agent-control@agent-control".mcp_servers.agent_control.tools.flow_get]
approval_mode = "approve"

[plugins."agent-control@agent-control".mcp_servers.agent_control.tools.flow_packages]
approval_mode = "prompt"

[plugins."unrelated@fixture"]
enabled = false

[plugins."machiya@machiya"]
enabled = true
`;

test("switches new Codex conversations while preserving exact legacy permissions and unrelated configuration", () => {
  const updated = migrateCodexIdentity(config);
  const value = parse(updated) as any;
  const before = parse(config) as any;
  expect(value.plugins["agent-control@agent-control"]).toEqual({ ...before.plugins["agent-control@agent-control"], enabled: false });
  expect(value.plugins["machiya@machiya"]).toEqual(before.plugins["agent-control@agent-control"]);
  expect(value.plugins["unrelated@fixture"]).toEqual(before.plugins["unrelated@fixture"]);
  expect(updated).toContain('# Existing configuration\nmodel = "fixture-model"');
  expect(migrateCodexIdentity(updated)).toBe(updated);
  const rollback = parse(migrateCodexIdentity(updated, "rollback")) as any;
  expect(rollback.plugins["agent-control@agent-control"]).toEqual(before.plugins["agent-control@agent-control"]);
  expect(rollback.plugins["machiya@machiya"].enabled).toBe(false);
});

test("refuses to merge a different existing canonical permission policy", () => {
  const conflict = config + '\n[plugins."machiya@machiya".mcp_servers.agent_control.tools.flow_get]\napproval_mode = "prompt"\n';
  expect(() => migrateCodexIdentity(conflict)).toThrow("different policy");
});

test("preserves disabled status while transferring existing approval policy", () => {
  const before = parse(config) as any;
  const updated = parse(migrateCodexIdentity(config, "activate", false)) as any;
  expect(updated.plugins["machiya@machiya"]).toEqual({ ...before.plugins["agent-control@agent-control"], enabled: false });
  expect(updated.plugins["agent-control@agent-control"].enabled).toBe(false);
});
