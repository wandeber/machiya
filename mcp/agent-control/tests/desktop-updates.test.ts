import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createUpdateChecker, newerVersion } from "../../../desktop/scripts/updates.mjs";

let home: string, cache: string;
const week = 7 * 24 * 60 * 60 * 1000;
const release = { tag_name: "version-0.1.14", draft: false, prerelease: false, published_at: "2026-12-21T00:00:00Z" };
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "machiya-updates-"));
  cache = join(home, "desktop-updates.json");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

test("compares all three components numerically and rejects unexpected versions", () => {
  for (const next of ["0.1.14", "0.2.0", "0.10.1", "1.0.0"]) expect(newerVersion(next, "0.1.13")).toBe(true);
  for (const next of ["0.1.9", "0.1.13", "0.0.99", "0.1.14-beta", "0.01.14", "2.1", "2.0.1/redirect", "9007199254740992.1.0"]) {
    expect(newerVersion(next, "0.1.13")).toBe(false);
  }
});

test("coalesces requests, caches a weekly check across launches and supports manual refresh", async () => {
  const request = vi.fn(async () => Response.json(release)), report = vi.fn();
  let time = 100;
  const options = { current: "0.1.13", cache, report, request, now: () => time };
  const check = createUpdateChecker(options);
  await Promise.all([check(), check(true)]);
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith("https://api.github.com/repos/wandeber/machiya/releases/latest",
    expect.objectContaining({ credentials: "omit", redirect: "error" }));
  expect(report).toHaveBeenLastCalledWith("checked", "0.1.14");
  expect(JSON.parse(readFileSync(cache, "utf8"))).toEqual({ version: "0.1.14", checkedAt: 100 });
  time += week - 1;
  const restart = createUpdateChecker(options);
  await restart();
  expect(report).toHaveBeenLastCalledWith("idle", "0.1.14");
  expect(request).toHaveBeenCalledTimes(1);
  time++;
  await restart();
  await restart(true);
  expect(request).toHaveBeenCalledTimes(3);
  await createUpdateChecker({ ...options, current: "0.1.14" })();
  expect(report).toHaveBeenLastCalledWith("idle", "");
});

test("ignores drafts, prereleases, unpublished or malformed tags and reports manual errors only", async () => {
  const report = vi.fn();
  const request = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(new Response(null, { status: 403 }));
  writeFileSync(cache, "broken");
  const check = createUpdateChecker({ current: "0.1.13", cache, report, request });
  await check();
  await check();
  expect(request).toHaveBeenCalledTimes(1);
  expect(report).toHaveBeenLastCalledWith("idle", "");
  await check(true);
  expect(report).toHaveBeenLastCalledWith("error", "");
  for (const bad of [{ draft: true }, { prerelease: true }, { published_at: null }, { published_at: "bad" }, { tag_name: "v1.0.0" }, { tag_name: "version-1.0.0-rc" }]) {
    request.mockResolvedValueOnce(Response.json({ ...release, ...bad }));
    await check(true);
    expect(report).toHaveBeenLastCalledWith("error", "");
  }
  request.mockResolvedValueOnce(Response.json(release)).mockRejectedValueOnce(new Error("timeout"));
  await check(true);
  await check(true);
  expect(report).toHaveBeenLastCalledWith("error", "0.1.14");
  request.mockResolvedValueOnce(Response.json({ ...release, tag_name: "version-0.1.13" }));
  await check(true);
  expect(report).toHaveBeenLastCalledWith("checked", "");
});
