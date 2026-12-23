import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { switchLaunchAgent } from "../runtime/launch-agent-migration.mjs";

let root: string | undefined;
afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  root = mkdtempSync(join(tmpdir(), "machiya-launch-agent-"));
  const from = "dev.agent-control.mcp", to = "dev.machiya.mcp";
  const fromPlist = join(root, `${from}.plist`), toPlist = join(root, `${to}.plist`);
  const backup = fromPlist + ".machiya-backup";
  writeFileSync(fromPlist, "original configuration");
  const active = new Set([from]);
  const options = { from, to, fromPlist, toPlist, backup, contents: "new configuration", registered: (label: string) => active.has(label),
    stop: async (label: string) => { active.delete(label); },
    start: async (plist: string) => { expect(active.size).toBe(0); active.add(plist === fromPlist ? from : to); },
    verify: async (label: string) => { expect(active.has(label)).toBe(true); } };
  return { options, active };
}

test("switches to the new service and preserves the exact previous configuration", async () => {
  const { options, active } = fixture();
  await switchLaunchAgent(options);
  expect([...active]).toEqual([options.to]);
  expect(existsSync(options.fromPlist)).toBe(false);
  expect(readFileSync(options.toPlist, "utf8")).toBe("new configuration");
  expect(readFileSync(options.backup, "utf8")).toBe("original configuration");
});

test("restores the original service if the replacement fails its startup verification", async () => {
  const { options, active } = fixture();
  await expect(switchLaunchAgent({ ...options, verify: async (label: string) => {
    if (label === options.to) throw new Error("replacement failed");
    expect(active.has(label)).toBe(true);
  } })).rejects.toThrow("replacement failed");
  expect([...active]).toEqual([options.from]);
  expect(readFileSync(options.fromPlist, "utf8")).toBe("original configuration");
  expect(existsSync(options.toPlist)).toBe(false);
});

test("leaves both jobs untouched when the new identity is already registered", async () => {
  const { options, active } = fixture();
  active.add(options.to);
  await expect(switchLaunchAgent(options)).rejects.toThrow("Conflicting Machiya service migration state");
  expect([...active]).toEqual([options.from, options.to]);
  expect(readFileSync(options.fromPlist, "utf8")).toBe("original configuration");
});

test("leaves the previous listener running when a session arrives before the switch", async () => {
  const { options, active } = fixture();
  await expect(switchLaunchAgent({ ...options, beforeStop: async () => { throw new Error("active session"); } })).rejects.toThrow("active session");
  expect([...active]).toEqual([options.from]);
  expect(readFileSync(options.fromPlist, "utf8")).toBe("original configuration");
  expect(existsSync(options.toPlist)).toBe(false);
  expect(existsSync(options.backup)).toBe(false);
});
