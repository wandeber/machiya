import { z } from "zod";

export const inboxWidgets = ["teams", "telegram"] as const;
const widget = z.enum(inboxWidgets);
const messageId = z.string().min(1).max(160);
export const widgetListPageSize = 12;

export const widgetOperationSchema = z.discriminatedUnion("operation", [
  z.object({ widget, operation: z.literal("list_pending"), offset: z.number().int().min(0).max(5000).optional() }).strict(),
  z.object({ widget, operation: z.literal("mark_seen"), message_id: messageId }).strict(),
  z.object({ widget, operation: z.literal("mark_all_seen") }).strict(),
]);
export type WidgetOperation = z.infer<typeof widgetOperationSchema>;

const pendingMessage = z.object({
  message_id: messageId,
  author: z.string().max(120),
  conversation: z.string().max(120),
  received_at: z.string().max(64)
}).strict();

export const widgetResultSchema = z.discriminatedUnion("operation", [
  z.object({ widget, operation: z.literal("list_pending"), pending: z.number().int().nonnegative(),
    messages: z.array(pendingMessage).max(widgetListPageSize), next_offset: z.number().int().positive().optional() }).strict(),
  z.object({ widget, operation: z.literal("mark_seen"), message_id: messageId }).strict(),
  z.object({ widget, operation: z.literal("mark_all_seen"), marked: z.number().int().nonnegative() }).strict(),
]);
export type WidgetResult = z.infer<typeof widgetResultSchema>;

export const widgetOperations = [
  { operation: "list_pending", description: "List up to 12 pending items per page with IDs and sender/conversation metadata." },
  { operation: "mark_seen", description: "Mark one pending item as seen in Machiya using its exact message_id." },
  { operation: "mark_all_seen", description: "Mark all pending items in this widget's loaded feed as seen in Machiya." }
] as const;
