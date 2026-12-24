import { z } from "zod";

// The console sends identifiers and player state only. The operator's MCP
// resolves labels against pending records, never against editable DOM text.
const id = z.string().min(1).max(128);
const target = { view_id: z.string().uuid(), question_id: id };
export const selectTarget = { ...target, item_id: id, option_id: id };
export const dictateTarget = { ...target, item_id: id };
export const playTarget = { ...target, attachment_id: id.optional() };
export const inboxOperationSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("view") }).strict(),
  z.object({ op: z.literal("select"), ...selectTarget }).strict(),
  z.object({ op: z.literal("dictate"), ...dictateTarget }).strict(),
  z.object({ op: z.literal("play"), ...playTarget }).strict()
]);
export const inboxViewSchema = z.object({
  ...target,
  items: z.array(z.object({ id: id.nullable(), selected_option_ids: z.array(id).max(8) }).strict()).max(24),
  selected_attachment_id: id.optional(),
  dictation_item_id: id.optional(),
  audio: z.object({ playing: z.boolean(), current_time: z.number().finite().nonnegative() }).strict().optional()
}).strict();
export type InboxOperation = z.infer<typeof inboxOperationSchema>;
export type InboxView = z.infer<typeof inboxViewSchema>;
