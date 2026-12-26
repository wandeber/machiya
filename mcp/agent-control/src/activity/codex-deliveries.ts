import type Database from "../storage/database.js";
import { DELIVERY_WINDOW_MS, type ActivityDelivery } from "./types.js";

// A sender's tool can return an accepted turn before the forwarded input
// reaches it. The recipient projection supplies the delivered item and time.
const ACK_WINDOW_MS = 10 * 60_000;
const MAX_RECENT_ORDINALS = 2_048;
const delegatedBy = /^<codex_delegation>\s+<source_thread_id>([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})<\/source_thread_id>\s+<input>/i;

interface Incoming {
  thread_id: string;
  turn_id: string;
  item_id: string;
  created_at_ms: number;
  header: string | null;
}

interface Acknowledgement {
  item_id: string;
  target: string;
  turn: string;
  started_at_ms: number;
  completed_at_ms: number;
}

export function codexDeliveries(
  db: Database.Database, now: number, knownThreads: ReadonlySet<string>, recentThreads: Iterable<string>, namespace = ""
): ActivityDelivery[] {
  // Use the thread index to bound projection reads, even on large histories.
  const recent = `thread_id=@thread and rollout_ordinal >= coalesce((
    select max(rollout_ordinal) from thread_items where thread_id=@thread
  ), 0) - ${MAX_RECENT_ORDINALS}`;
  const output = "json_extract(item_json, '$.output')";
  const inputOffset = `instr(${output}, '<input>')`;
  const inbound = db.prepare(`select thread_id, turn_id, item_id, created_at_ms,
      case when ${inputOffset} between 96 and 104 then substr(${output}, 1, ${inputOffset} + 6) end as header
    from thread_items where ${recent} and item_type='functionCallOutput'
      and created_at_ms between @since and @until
      and json_extract(item_json, '$.namespace')='codex_app'
      and json_extract(item_json, '$.name')='send_message_to_thread'
    order by created_at_ms, rollout_ordinal`);
  const direct = db.prepare(`select item_id, created_at_ms from thread_items
    where ${recent} and item_type='userMessage' and created_at_ms between @since and @until
      and json_extract(item_json, '$.type')='userMessage' and json_extract(item_json, '$.id')=item_id
      and coalesce(json_extract(item_json, '$.clientId'), '') not glob 'agent-control-*'`);
  const outbound = db.prepare(`select item_id, started_at_ms, completed_at_ms, target,
      json_extract(ack, '$.turnId') as turn
    from (select item_id, started_at_ms, completed_at_ms,
        json_extract(item_json, '$.arguments.threadId') as target,
        json_extract(item_json, '$.result.content[0].text') as ack
      from thread_items where ${recent} and item_type='mcpToolCall'
        and completed_at_ms >= @since and started_at_ms is not null
        and json_extract(item_json, '$.server')='codex_app'
        and json_extract(item_json, '$.pluginId')='codex-app-tools@openai-bundled'
        and json_extract(item_json, '$.tool')='send_message_to_thread'
        and (json_type(item_json, '$.arguments.hostId') is null or json_extract(item_json, '$.arguments.hostId')='local')
        and json_extract(item_json, '$.status')='completed'
        and coalesce(json_extract(item_json, '$.result.isError'), 0)=0)
    where case when json_valid(ack) then json_extract(ack, '$.threadId')=target
      and coalesce(json_extract(ack, '$.queued'), 0)=0 end
    order by completed_at_ms, item_id`);
  const deliveries: ActivityDelivery[] = [];
  const acknowledgements = new Map<string, Acknowledgement[]>();
  for (const to of recentThreads) {
    // This is the native UserInput item, separate from a tool output or an
    // internal rollout message. It carries no independently verified sender.
    const directInputs = direct.all({ thread: to, since: now - DELIVERY_WINDOW_MS, until: now }) as
      { item_id: string; created_at_ms: number }[];
    for (const row of directInputs) deliveries.push({ id: `codex-input:${namespace}${to}:${row.item_id}`,
      to: `codex:${namespace}${to}`, observedAt: row.created_at_ms });
    const received = inbound.all({ thread: to, since: now - ACK_WINDOW_MS, until: now }) as Incoming[];
    for (const row of received) {
      const from = row.header && delegatedBy.exec(row.header)?.[1];
      if (!from || from === to || !knownThreads.has(from)) continue;
      let receipts = acknowledgements.get(from);
      if (!receipts) {
        receipts = outbound.all({ thread: from, since: now - 2 * ACK_WINDOW_MS }) as Acknowledgement[];
        acknowledgements.set(from, receipts);
      }
      const match = receipts.findIndex(receipt => receipt.target === to && receipt.turn === row.turn_id
        && receipt.started_at_ms <= row.created_at_ms && receipt.completed_at_ms >= row.created_at_ms - ACK_WINDOW_MS);
      if (match < 0) continue;
      // Each accepted send can corroborate at most one received item, even if
      // several sends land in the same running turn.
      receipts.splice(match, 1);
      if (row.created_at_ms < now - DELIVERY_WINDOW_MS) continue;
      deliveries.push({ id: `codex-delivery:${namespace}${to}:${row.item_id}`,
        from: `codex:${namespace}${from}`, to: `codex:${namespace}${to}`, observedAt: row.created_at_ms });
    }
  }
  return deliveries;
}
