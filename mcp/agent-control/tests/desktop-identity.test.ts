import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { LEGACY_BUNDLE_ID, MACHIYA_BUNDLE_ID, selectDesktopIdentity } from "../../../desktop/scripts/desktop-identity.mjs";
import { copyWebKitProfile } from "../../../desktop/scripts/migrate-macos-profile.mjs";

let root: string | undefined;
afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); });

test("uses the canonical macOS identity by default and keeps an explicit rollback build", () => {
  expect(selectDesktopIdentity({ platform: "darwin", requested: "legacy" })).toBe(LEGACY_BUNDLE_ID);
  expect(selectDesktopIdentity({ platform: "darwin", requested: "canonical" })).toBe(MACHIYA_BUNDLE_ID);
  expect(selectDesktopIdentity({ platform: "darwin" })).toBe(MACHIYA_BUNDLE_ID);
  expect(selectDesktopIdentity({ platform: "win32" })).toBe(LEGACY_BUNDLE_ID);
});

test("copies a stopped app's WebKit profile without changing the rollback source", () => {
  root = mkdtempSync(join(tmpdir(), "machiya-webkit-"));
  const source = join(root, LEGACY_BUNDLE_ID), destination = join(root, MACHIYA_BUNDLE_ID);
  mkdirSync(join(source, "WebsiteData"), { recursive: true });
  const preference = "existing private setting";
  writeFileSync(join(source, "WebsiteData", "storage"), preference, { mode: 0o600 });
  expect(copyWebKitProfile(source, destination, () => undefined)).toBe("prepared");
  expect(readFileSync(join(destination, "WebsiteData", "storage"), "utf8")).toBe(preference);
  expect(readFileSync(join(source, "WebsiteData", "storage"), "utf8")).toBe(preference);
  // A later launch preserves changes made under the new identity.
  writeFileSync(join(destination, "WebsiteData", "storage"), "updated preference");
  expect(copyWebKitProfile(source, destination, () => undefined)).toBe("already-prepared");
  expect(readFileSync(join(destination, "WebsiteData", "storage"), "utf8")).toBe("updated preference");
  expect(readFileSync(join(source, "WebsiteData", "storage"), "utf8")).toBe(preference);
});

test("does not create the new profile when an existing application is still active", () => {
  root = mkdtempSync(join(tmpdir(), "machiya-webkit-"));
  const source = join(root, LEGACY_BUNDLE_ID), destination = join(root, MACHIYA_BUNDLE_ID);
  mkdirSync(source);
  expect(() => copyWebKitProfile(source, destination, () => { throw new Error("app active"); })).toThrow("app active");
  expect(existsSync(destination)).toBe(false);
});

test("adopts an identical manual copy and refuses to overwrite an independent profile", () => {
  root = mkdtempSync(join(tmpdir(), "machiya-webkit-"));
  const source = join(root, LEGACY_BUNDLE_ID), destination = join(root, MACHIYA_BUNDLE_ID);
  mkdirSync(source);
  mkdirSync(destination);
  writeFileSync(join(source, "storage"), "legacy preference");
  writeFileSync(join(destination, "storage"), "canonical preference");
  expect(() => copyWebKitProfile(source, destination, () => undefined)).toThrow("different contents");
  expect(readFileSync(join(destination, "storage"), "utf8")).toBe("canonical preference");
  expect(readFileSync(join(source, "storage"), "utf8")).toBe("legacy preference");
  writeFileSync(join(destination, "storage"), "legacy preference");
  expect(copyWebKitProfile(source, destination, () => undefined)).toBe("prepared");
  expect(copyWebKitProfile(source, destination, () => undefined)).toBe("already-prepared");
});

test("archives a smoke-test profile only for verified temporary origins and a real legacy workspace", () => {
  root = mkdtempSync(join(tmpdir(), "machiya-webkit-"));
  const source = join(root, LEGACY_BUNDLE_ID), destination = join(root, MACHIYA_BUNDLE_ID);
  const origin = "WebsiteData/Default/saltHash/saltHash/origin";
  function profile(path: string, port: number) {
    mkdirSync(join(path, "WebsiteData/Default/saltHash/saltHash"), { recursive: true });
    const bytes = Buffer.from("04000000016874747009000000016c6f63616c686f7374010000", "hex");
    bytes.writeUInt16LE(port, 24);
    writeFileSync(join(path, origin), Buffer.concat([bytes, bytes]));
  }
  profile(source, 3776);
  profile(destination, 3876);
  expect(() => copyWebKitProfile(source, destination, () => {})).toThrow("different contents");
  profile(destination, 51631);
  expect(() => copyWebKitProfile(source, destination, () => {}, 51631)).toThrow("different contents");
  const before = readFileSync(join(destination, origin));
  expect(copyWebKitProfile(source, destination, () => {})).toBe("prepared");
  const saved = readdirSync(root).find(name => name.startsWith(MACHIYA_BUNDLE_ID + ".before-migration-"));
  expect(readFileSync(join(root, saved!, origin))).toEqual(before);
  expect(readFileSync(join(destination, origin))).toEqual(readFileSync(join(source, origin)));
  expect(copyWebKitProfile(source, destination, () => {})).toBe("already-prepared");
});
