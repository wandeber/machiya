import { expect, it } from "vitest";
import { reconcileOfficePresence } from "./office-presence";

const id = (item: { id: string }) => item.id;

it("keeps a withdrawn actor through the exit and removes it after the walk", () => {
  const actor = { id: "native-child" };
  expect(reconcileOfficePresence([], [actor], id)).toEqual([actor]);
  expect(reconcileOfficePresence([], [], id)).toEqual([]);
});

it("shows the same conversation again when new work arrives", () => {
  const actor = { id: "native-child" };
  expect(reconcileOfficePresence([actor], [], id)).toEqual([actor]);
});
