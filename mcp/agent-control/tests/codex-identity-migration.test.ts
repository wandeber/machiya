import { parse } from "smol-toml";
import { expect, test } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cachedLegacyPackage, migrateCodexIdentity, prepareCodexMarketplaces } from "../../../scripts/migrate-codex-identity.mjs";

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

test("resumes an offline marketplace migration with the original Git source and branch", () => {
  const codexHome = mkdtempSync(join(tmpdir(), "machiya-marketplace-"));
  try {
    const legacyVersion = "0.3.0", source = "https://example.test/machiya.git";
    const manifests = join(codexHome, "plugins/cache/agent-control/agent-control", legacyVersion, ".agents/plugins");
    mkdirSync(manifests, { recursive: true });
    writeFileSync(join(manifests, "marketplace.json"), '{"name":"agent-control"}');
    let offline = true;
    const entries = new Map([["agent-control", source]]);
    function codex(args: string[]) {
      const [, , action, location] = args;
      if (action === "list") return JSON.stringify({ marketplaces: [...entries].map(([name, source]) => ({ name, marketplaceSource: { source } })) });
      if (action === "remove") entries.delete(location);
      if (action === "add" && location === source) {
        expect(args.slice(4)).toEqual(["--ref", "stable"]);
        if (offline) throw new Error("offline");
        entries.set("machiya", location);
      } else if (action === "add") entries.set("agent-control", location);
      return "";
    }
    expect(() => prepareCodexMarketplaces({ codexHome, legacyVersion, source, ref: "stable", codex })).toThrow("offline");
    const frozen = entries.get("agent-control")!;
    expect(frozen).not.toBe(source);
    offline = false;
    expect(prepareCodexMarketplaces({ codexHome, legacyVersion, source: frozen, codex })).toBe(frozen);
    expect(entries.get("machiya")).toBe(source);
  } finally { rmSync(codexHome, { recursive: true, force: true }); }
});

test("a renamed checkout needs an explicitly configured plugin and one matching cached version", () => {
  const home = mkdtempSync(join(tmpdir(), "machiya-codex-cache-"));
  const config = { plugins: { "agent-control@agent-control": { enabled: true } }, marketplaces: { "agent-control": { source: "/local" } } };
  const cache = (version: string) => {
    const folder = join(home, "plugins/cache/agent-control/agent-control", version, ".codex-plugin");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "plugin.json"), JSON.stringify({ name: "agent-control", version }));
  };
  try {
    cache("0.3.0");
    expect(cachedLegacyPackage(home, {})).toBeUndefined();
    expect(cachedLegacyPackage(home, config)).toEqual({ version: "0.3.0", enabled: true, needsFreeze: true });
    cache("0.2.0");
    expect(() => cachedLegacyPackage(home, config)).toThrow("ambiguous");
  } finally { rmSync(home, { recursive: true, force: true }); }
});
