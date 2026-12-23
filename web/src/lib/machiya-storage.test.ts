import { expect, test } from "vitest";
import { getPreference, removePreference, setPreference } from "./machiya-storage";

test("lazily migrates existing preferences and preserves their rollback values", () => {
  const saved = new Map([["agent-control:widget", "old"]]);
  const storage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value), removeItem: (key: string) => saved.delete(key) } as unknown as Storage;
  expect(getPreference(storage, "machiya:widget")).toBe("old");
  expect(saved.get("machiya:widget")).toBe("old");
  setPreference(storage, "machiya:widget", "new");
  expect(saved.get("agent-control:widget")).toBe("new");
  setPreference(storage, "machiya:fresh", "fresh");
  expect(saved.has("agent-control:fresh")).toBe(false);
  removePreference(storage, "machiya:widget");
  expect(getPreference(storage, "machiya:widget")).toBeNull();
});
