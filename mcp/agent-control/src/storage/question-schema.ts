import type Database from "better-sqlite3";

// A host thread can address the user without manufacturing a run or an agent.
// Keep its lifetime independent of run cleanup and preserve existing foreign keys.
const managed = { requests: "user_questions", media: "question_media" };
const direct = { requests: "inbox_questions", media: "inbox_media" };

export function questionTables(id: string) {
  return id.startsWith("inbox_") ? direct : managed;
}

export function initializeQuestionSchema(db: Database.Database): void {
  for (const { requests, media } of [managed, direct]) {
    const owner = requests === managed.requests
      ? `run_id text not null references runs(run_id) on delete cascade,
         agent_id text not null references agents(agent_id) on delete cascade`
      : "run_id text not null, agent_id text not null";
    db.exec(`create table if not exists ${requests} (
      question_id text primary key, ${owner},
      generation integer not null, request_key text not null, record_json text not null,
      state text not null check(state in ('pending','answered','cancelled')),
      answers_json text, created_at text not null, answered_at text,
      unique(agent_id,generation,request_key)
    );
    create index if not exists ${requests}_pending on ${requests}(state,run_id,created_at);
    create table if not exists ${media} (
      question_id text not null references ${requests}(question_id) on delete cascade,
      id text primary key, source text not null, mime text not null, body blob not null
    );
    create index if not exists ${media}_owner on ${media}(question_id);`);
  }
  db.exec(`create table if not exists codex_native_answer_receipts (
    native_id text primary key, activity_id text not null,
    binding_json text not null, prompt text not null, answer_json text not null,
    recorded_at text not null, confirmed_at text
  );
  create index if not exists codex_native_answer_receipts_pending on codex_native_answer_receipts(recorded_at)
    where confirmed_at is null;
  create table if not exists codex_question_messages (
    native_id text primary key, message_id text unique not null,
    status text not null check(status in ('uncertain','queued','sent')), created_at text not null
  );`);
}
