import { expect, test } from "vitest";
import { widgetResultSchema } from "../../../mcp/agent-control/src/office-widget-protocol";
import { applyWidgetOperation } from "./office-widget-control";

test("lists pending widget metadata and marks only an exact pending item", () => {
  const pending = [
    { id: "one", author: "Kai", conversation: "Design", receivedAt: "2026-12-17T10:00:00Z", privateBody: "not shared" },
    { id: "two", author: "Rin", conversation: "Audio", receivedAt: "2026-12-17T09:00:00Z", privateBody: "not shared" }
  ];
  const inbox = {
    pending, metadata: (value: typeof pending[number]) => value,
    markSeen: (items: typeof pending) => { pending.splice(pending.indexOf(items[0]), 1); },
    markAllSeen: () => { pending.length = 0; }
  };
  const list = applyWidgetOperation({ widget: "teams", operation: "list_pending" }, inbox);
  expect(list).toMatchObject({ pending: 2, messages: [{ message_id: "one", author: "Kai", conversation: "Design" }, { message_id: "two" }] });
  expect(JSON.stringify(list)).not.toContain("privateBody");
  for (const widget of ["teams", "telegram"] as const) {
    const masked = applyWidgetOperation({ widget, operation: "list_pending", offset: 1 }, inbox, true);
    expect(widgetResultSchema.parse(masked)).toEqual({ widget, operation: "list_pending", pending: 2,
      messages: [{ message_id: "two", author: "", conversation: "", received_at: "" }] });
  }
  expect(() => applyWidgetOperation({ widget: "teams", operation: "mark_seen", message_id: "other" }, inbox)).toThrow("no longer pending");
  applyWidgetOperation({ widget: "teams", operation: "mark_seen", message_id: "one" }, inbox, true);
  expect(pending.map(message => message.id)).toEqual(["two"]);
  expect(applyWidgetOperation({ widget: "teams", operation: "mark_all_seen" }, inbox)).toMatchObject({ marked: 1 });
  expect(pending).toEqual([]);
});
