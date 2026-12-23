import { lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ensureMachiyaHomeAlias, installationHome, installationHomes, installationPath } from "../src/core/machiya-identity.js";

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "machiya-state-upgrade-")); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

test("resolves the requested new default name to an existing legacy installation before the alias is created", () => {
  const { canonical, legacy } = installationHomes(home);
  mkdirSync(legacy, { mode: 0o700 });

  expect(installationHome({ MACHIYA_HOME: canonical }, home)).toBe(legacy);
  expect(installationPath(join(canonical, "custom.sqlite"), home)).toBe(join(legacy, "custom.sqlite"));
  expect(lstatSync(canonical, { throwIfNoEntry: false })).toBeUndefined();
});

test("uses an existing fresh Machiya installation when an old default path is supplied", () => {
  const { canonical, legacy } = installationHomes(home);
  mkdirSync(canonical, { mode: 0o700 });

  expect(installationHome({ AGENT_CONTROL_HOME: legacy }, home)).toBe(canonical);
  expect(installationPath(join(legacy, "state.sqlite"), home)).toBe(join(canonical, "state.sqlite"));
  expect(ensureMachiyaHomeAlias(home)).toBe("fresh");
});

test("refuses to replace an unrelated canonical link during the upgrade", () => {
  const { canonical, legacy } = installationHomes(home);
  const unrelated = join(home, "unrelated");
  mkdirSync(legacy); mkdirSync(unrelated);
  symlinkSync(unrelated, canonical, process.platform === "win32" ? "junction" : "dir");
  const originalTarget = readlinkSync(canonical);

  expect(() => ensureMachiyaHomeAlias(home)).toThrow("state directories differ");
  expect(readlinkSync(canonical)).toBe(originalTarget);
  expect(installationHome({ AGENT_CONTROL_HOME: legacy }, home)).toBe(legacy);
  expect(installationPath(join(canonical, "state.sqlite"), home)).toBe(join(canonical, "state.sqlite"));
});

test("refuses a reverse alias instead of silently changing legacy credential namespaces", () => {
  const { canonical, legacy } = installationHomes(home);
  mkdirSync(canonical);
  symlinkSync(canonical, legacy, process.platform === "win32" ? "junction" : "dir");
  const originalTarget = readlinkSync(legacy);

  expect(() => installationHome({}, home)).toThrow("Both Machiya and legacy state directories exist");
  expect(() => ensureMachiyaHomeAlias(home)).toThrow("physical authority directory");
  expect(readlinkSync(legacy)).toBe(originalTarget);
});
