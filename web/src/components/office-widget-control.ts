import { widgetListPageSize, type WidgetOperation, type WidgetResult } from "../../../mcp/agent-control/src/office-widget-protocol";

type PendingMetadata = { id: string; author: string; conversation: string; receivedAt: string };
type WidgetInbox<T> = {
  pending: readonly T[];
  metadata: (message: T) => PendingMetadata;
  markSeen: (items: T[]) => void;
  markAllSeen: () => void;
};

function label(text: string) {
  return text.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 120);
}

export function applyWidgetOperation<T>(action: WidgetOperation, inbox: WidgetInbox<T>, streamerMode = false): WidgetResult {
  const { widget, operation } = action;
  if (operation === "list_pending") {
    const offset = action.offset ?? 0;
    const end = offset + widgetListPageSize;
    const messages = inbox.pending.slice(offset, end).map(item => {
      const { id, author, conversation, receivedAt } = inbox.metadata(item);
      if (streamerMode) return { message_id: id, author: "", conversation: "", received_at: "" };
      return { message_id: id, author: label(author), conversation: label(conversation), received_at: receivedAt };
    });
    return { widget, operation, pending: inbox.pending.length, messages, next_offset: end < inbox.pending.length ? end : undefined };
  }
  if (operation === "mark_seen") {
    const match = inbox.pending.find(message => inbox.metadata(message).id === action.message_id);
    if (!match) throw new Error("That item is no longer pending in the widget. List pending items again.");
    inbox.markSeen([match]);
    return { widget, operation, message_id: action.message_id };
  }
  const marked = inbox.pending.length;
  inbox.markAllSeen();
  return { widget, operation, marked };
}
