import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { QuestionCards, QuestionInbox } from "./user-questions";
import { ConsoleSelectionProvider } from "./console-selection";
import { Timeline } from "./timeline";
import { combineRunSnapshots } from "../lib/run-snapshots";
import type { DashboardSnapshot, UserQuestionRequest } from "../lib/types";
const date = (at: number) => new Date(at).toISOString();
const question = (agent: string): UserQuestionRequest => ({ question_id: agent, agent_id: agent, run_id: agent, agent_title: agent, run_title: `Room ${agent}`, state: "pending", answers: null, answered_at: null, created_at: date(0), request_key: agent, title: "Choose a direction", questions: [{ id: "style", prompt: "Which direction fits your portfolio?", options: [{ id: "light", label: "Light" }, { id: "dark", label: "Dark" }] }] });
it("pages pending rooms one at a time with no implied answer or selection", () => {
  const html = renderToStaticMarkup(<ConsoleSelectionProvider><QuestionInbox requests={[question("A"), question("B"), { ...question("C"), state: "answered" }]} expanded onExpandedChange={() => {}} onSelectAgent={() => {}} /></ConsoleSelectionProvider>);
  expect(html).toContain("Room A"); expect(html).toContain("Room B"); expect(html).not.toContain("Room C");
  expect(html).not.toContain("checked=");
  expect(html).toContain('aria-label="Question 1 of 2"');
  expect(html).toContain('aria-label="Question navigation"');
  expect(html).toContain('<div><form class="question-card" data-question-id="A"');
  expect(html).toContain('<div hidden=""><form class="question-card" data-question-id="B"');
  expect(html.match(/Send answer/g)).toHaveLength(2);
  expect(html.match(/<textarea/g)).toHaveLength(2);
});
it("shows native choices with a local draft and no managed answer form", () => {
  const native = [{ activityId: "codex:thread", source: "codex" as const, name: "Mira", project: "Studio",
    questions: [{ nativeId: `native_${"a".repeat(64)}`, prompt: "Which mix?", options: [{ label: "Dry", description: "Original" }, { label: "Wet" }] }] }];
  const inbox = renderToStaticMarkup(<ConsoleSelectionProvider><QuestionInbox requests={[question("A")]} native={native}
    expanded onExpandedChange={() => {}} onSelectAgent={() => {}} /></ConsoleSelectionProvider>);
  expect(inbox).toContain("Question 1 of 2");
  expect(inbox).toContain("Which mix?");
  expect(inbox.match(/Send answer/g)).toHaveLength(1);
  const chat = renderToStaticMarkup(<QuestionCards requests={[]} native={native}/>);
  for (const text of ["Mira", "Which mix?", "Dry", "Original", "Wet", "Answer in Codex Desktop"]) expect(chat).toContain(text);
  expect(chat).toContain("Custom answer draft");
  expect(chat).toContain("Copy draft");
  expect(chat).toContain("Machiya cannot submit this draft to Codex Desktop");
  expect(chat).toContain("original question allows a different answer");
  const anonymous = renderToStaticMarkup(<QuestionCards requests={[]} native={[{ ...native[0], questions: [
    { prompt: "Alternate?", options: [{ label: "Only suggestion" }] }, {}
  ] }]} />);
  expect(anonymous.match(/Custom answer draft/g)).toHaveLength(1);
  expect(anonymous).not.toContain("Send answer");
  expect(chat).not.toMatch(/<form|Send answer/);
});
it("offers explicit quoted replies only for verified Desktop questions and never resubmits an uncertain reply", () => {
  const native = [{ activityId: "codex:thread", source: "codex" as const, name: "Mira", project: "Studio",
    questions: [
      { nativeId: "first", prompt: "Which mix?", options: [{ id: "1", label: "Dry" }], messageReply: "available" as const },
      { nativeId: "second", prompt: "Next?", messageReply: "uncertain" as const }
    ] }];
  const chat = renderToStaticMarkup(<QuestionCards requests={[]} native={native}/>);
  expect(chat).toContain("Use “Dry” as draft");
  expect(chat.match(/Send as message/g)).toHaveLength(1);
  expect(chat).toContain("Delivery unconfirmed");
  expect(chat).not.toContain("Send answer");
});
it("offers copy and accept for existing notices and keeps reply fields only on questions", () => {
  const notice = {
    ...question("Mira"), question_id: "inbox_abcdef12345678901234", notice: true, title: "Ready to review",
    questions: [{ id: "reply", prompt: "https://example.com/a%20b?x=1&y=two", options: [{ id: "seen", label: "Got it" }] }]
  };
  const html = renderToStaticMarkup(<ConsoleSelectionProvider><QuestionInbox
    requests={[notice, { ...question("Sol"), question_id: "question_123abc45678901234567" }]}
    expanded onExpandedChange={() => {}} officePanel={{ id: "office-inbox", className: "hud", stale: false }} />
  </ConsoleSelectionProvider>);
  expect(html).toContain("https://example.com/a%20b?x=1&amp;y=two");
  expect(html).toMatch(/<textarea[^>]*readOnly=""[^>]*aria-label="Delivered link"/i);
  expect(html).toContain("#ABCDEF");
  expect(html).toContain("#123ABC");
  expect(html).toContain("Copy</button>");
  expect(html).toContain("Accept</button>");
  expect(html.match(/Written answer:/g)).toHaveLength(1);
});
it("keeps a saved written answer available to read and copy without an editable response", () => {
  const saved = { ...question("Ada"), state: "answered" as const, answers: { style: { option_ids: ["dark"], text: "Keep the warm lighting." } } };
  const html = renderToStaticMarkup(<ConsoleSelectionProvider><QuestionCards requests={[saved]}/></ConsoleSelectionProvider>);
  expect(html).toContain("Keep the warm lighting.");
  expect(html).not.toMatch(/<textarea|Send answer/);
});
function snapshot(agent: string, from: number, until: number, spans: Array<[number, number | null]>): DashboardSnapshot {
  return { generated_at: date(until), agents: [{ agent_id: agent, title: agent, status: "running" }], computed_agents: [], flow_instances: [], flow_steps: [], flows: [], latest_events: [], user_questions: [],
    agent_timeline: { started_at: date(from), ended_at: date(until), rows: [{ agent_id: agent, source: "native", coverage: "complete", segments: spans.map(([start, end], i) => ({ id: `${agent}:${i}`, started_at: date(start), ended_at: end === null ? null : date(end) })) }] } } as unknown as DashboardSnapshot;
}
it("uses common positions for concurrent agents and leaves a resumed gap", () => {
  const combined = combineRunSnapshots([snapshot("A", 0, 100, [[10, 30], [50, 70]]), snapshot("B", 0, 100, [[20, 40]])])!;
  const html = renderToStaticMarkup(<Timeline snapshot={combined} selectedStepInstanceId={null} />);
  expect(html).toContain('left:10%;width:20%'); expect(html).toContain('left:20%;width:20%'); expect(html).toContain('left:50%;width:20%');
  expect(html.match(/activity-timeline-bar/g)).toHaveLength(3);
});
it("combines timelines without extending an older open interval to another run's clock", () => {
  const combined = combineRunSnapshots([snapshot("A", 0, 100, [[20, null]]), snapshot("B", 50, 200, [[70, null]])])!;
  expect(combined.agent_timeline).toMatchObject({ started_at: date(0), ended_at: date(200), rows: [
    { agent_id: "A", segments: [{ ended_at: date(100) }] }, { agent_id: "B", segments: [{ ended_at: date(200) }] }
  ] });
});
