import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdapterRegistry } from "../src/adapters/registry.js";
import { ManualAdapter } from "../src/adapters/manual-adapter.js";
import { AgentDefinitionService } from "../src/agent-definitions.js";
import * as inventory from "../src/core/agent-definition-inventory.js";
import { AgentDefinitionCatalog, REQUIRED_AGENT_CONTROL_MCP, REQUIRED_AGENT_CONTROL_PLUGIN } from "../src/core/agent-definitions.js";
import { AgentController } from "../src/core/controller.js";
import type { AgentAdapter, AgentMessage, AgentStatus } from "../src/core/types.js";
import { GroupService, type OfficeLaunch } from "../src/groups.js";
import type { Company, Department } from "../src/office-types.js";
import { SqliteStore } from "../src/storage/sqlite-store.js";

type Session = { title: string; messages: AgentMessage[]; status: AgentStatus; pending?: string };
type Respond = (title: string, prompt: string, previous: AgentMessage[]) => string | null;

function localAdapter(respond: Respond, processQueue: () => boolean): AgentAdapter {
  const sessions = new Map<string, Session>();
  function turn(session: Session, prompt: string) {
    const reply = respond(session.title, prompt, session.messages);
    const created_at = new Date().toISOString();
    session.messages.push({ id: randomUUID(), role: "user", text: prompt, created_at });
    session.status = reply === null ? "running" : "completed";
    if (reply !== null) {
      session.messages.push({ id: randomUUID(), role: "assistant", text: reply, created_at });
    }
  }
  return {
    kind: "codex-cli",
    capabilities: () => ({ canStart: true, canSendMessage: true, canReadLatest: true,
      canStopGracefully: true, canForceStop: true, canStreamMessages: false,
      canInspectStatusCheaply: true, canAttachExisting: false }),
    start: async ({ agent, prompt }) => {
      const id = randomUUID();
      const session: Session = { title: agent.title, messages: [], status: "running" };
      sessions.set(id, session);
      turn(session, prompt!);
      return { backend: "codex-cli", id, data: { id } };
    },
    sendMessage: async (handle, { message }) => { turn(sessions.get(handle.id)!, message); },
    sendMessageWithReceipt: async (handle, { message }) => {
      const session = sessions.get(handle.id)!;
      session.pending = message;
      session.status = "queued";
      return { delivered: false, queued: true, message_id: randomUUID(), orchestrator_action: null };
    },
    getStatus: async (handle) => {
      const session = sessions.get(handle.id)!;
      const { pending } = session;
      if (pending !== undefined && processQueue()) {
        session.pending = undefined;
        turn(session, pending);
      }
      return { status: session.status };
    },
    readLatest: async (handle, { limit }) => sessions.get(handle.id)!.messages.slice(-limit),
    stop: async (handle) => {
      sessions.get(handle.id)!.status = "stopped";
      return { status: "stopped" };
    }
  };
}

describe("Office assignments", () => {
  let directory: string;
  let store: SqliteStore;
  let controller: AgentController;
  let office: GroupService;
  let definitions: AgentDefinitionCatalog;
  let respond: Respond;
  let processQueue: boolean;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "agent-office-"));
    vi.stubEnv("AGENT_CONTROL_HOME", directory);
    vi.stubEnv("AGENT_CONTROL_ADMIN_KEY", "office-fixture");
    vi.spyOn(inventory, "loadAgentDefinitionInventory").mockResolvedValue({
      runtime: { executable: "/fixture/codex", version: "fixture", compatible: true },
      inventory_revision: "fixture", refreshed_at: new Date().toISOString(), inherited_developer_instructions: "",
      providers: [{ id: "local", available: true }],
      models: [{ id: "fixture", model_provider: "local", supported_reasoning_efforts: ["high"],
        available: true, catalog_available: true, run_validation_required: false }],
      plugins: [{ id: REQUIRED_AGENT_CONTROL_PLUGIN, name: "Agent Control", available: true, required: true,
        enabled_by_default: true, bundled_skills: [], bundled_mcp_servers: [], bundled_apps: [] }],
      mcp_servers: [{ name: REQUIRED_AGENT_CONTROL_MCP, available: true, required: true, enabled_by_default: true }],
      skills: [], apps: []
    });
    const adapters = new AdapterRegistry();
    adapters.register(new ManualAdapter());
    respond = (title) => `${title} completed.`;
    processQueue = true;
    adapters.register(localAdapter((...input) => respond(...input), () => processQueue));
    store = new SqliteStore(join(directory, "state.sqlite"));
    controller = new AgentController(store, adapters);
    definitions = new AgentDefinitionCatalog(join(directory, "catalog.json"), null);
    office = new GroupService(store, new AgentDefinitionService(controller, definitions));
  });

  afterEach(async () => {
    await office.close();
    await controller.dispose();
    store.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(directory, { force: true, recursive: true });
  });

  function member(name: string, stage = 1) {
    const { definition } = definitions.configure({ operation: "create", expected_revision: definitions.list().revision,
      patch: { name, description: "", instructions: "", harness: "codex", model: "fixture",
        model_provider: "local", reasoning_effort: "high", plugins: [], skills: [], mcp_servers: [] } });
    return { definitionId: definition.definition_id, stage, brief: `Perform the ${name} assignment.` };
  }

  function department(name: string, lead: ReturnType<typeof member>, ...specialists: ReturnType<typeof member>[]): Department {
    return { id: randomUUID(), name, goal: `${name} work`, leadId: lead.definitionId, members: [lead, ...specialists] };
  }

  function company(name: string, ...departments: Department[]) {
    return office.save({ name, repo: directory, goal: "Deliver the project", departments });
  }

  function launch(company: Company, department: Department, options: Partial<OfficeLaunch> = {}) {
    return office.launch({ id: company.id, revision: company.revision, departmentId: department.id,
      prompt: "Run the assignment.", sandbox: "workspace", context: "continue", mode: "team", ...options });
  }

  async function settled(company: Company, jobId: string) {
    await vi.waitFor(() => expect(office.result(company.id, jobId).status).not.toBe("running"), { interval: 20, timeout: 3000 });
    return office.result(company.id, jobId);
  }

  it("round-trips an extended sheet and rejects a non-square cell grid", () => {
    const { definitionId } = member("Animator");
    // Transparent 128 × 192 RGBA image with 32-pixel cells.
    const sprite = "iVBORw0KGgoAAAANSUhEUgAAAIAAAADACAYAAADMZmunAAAAdklEQVR4nO3BAQ0AAADCoPdPbQ8HFAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADwaAzwABtWTiUwAAAABJRU5ErkJggg==";
    const saved = office.setAppearance({ definitionId, sprite });
    expect(office.sprite(saved[definitionId]).png).toBe(sprite);
    const wrongHeight = Buffer.from(sprite, "base64");
    wrongHeight.writeUInt32BE(160, 20);
    expect(() => office.setAppearance({ definitionId, sprite: wrongHeight.toString("base64") })).toThrow(/4 × 6/);
  });

  it("reuses the saved worker transcript only within the same company and department", async () => {
    const lead = member("Lead");
    const design = department("Design", lead);
    const support = department("Support", lead);
    const studio = company("Studio", design, support);
    const partner = company("Partner", design);
    expect(office.list().companies).toEqual([studio, partner]);

    respond = (_title, _prompt, previous) => previous.some((message) => message.text.includes("Remember cobalt"))
      ? "Recalled cobalt from the previous turn." : "This is a new conversation.";
    const first = await launch(studio, design, { prompt: "Remember cobalt." });
    expect(await settled(studio, first.jobId)).toMatchObject({ status: "completed" });
    const agentId = office.state(studio.id).sessions[0].agentId;

    const continued = await launch(studio, design);
    expect(continued.runId).toBe(first.runId);
    expect(await settled(studio, continued.jobId)).toMatchObject({ status: "completed",
      results: [{ text: "Recalled cobalt from the previous turn." }] });
    expect(office.state(studio.id).jobs.find((job) => job.jobId === continued.jobId)?.members)
      .toMatchObject([{ agentId, resumed: true }]);

    const fresh = await launch(studio, design, { context: "fresh" });
    const otherDepartment = await launch(studio, support);
    const otherCompany = await launch(partner, design);
    for (const [owner, { jobId }] of [[studio, fresh], [studio, otherDepartment], [partner, otherCompany]] as const) {
      expect(await settled(owner, jobId)).toMatchObject({ status: "completed", results: [{ text: "This is a new conversation." }] });
      const [seat] = office.state(owner.id).jobs.find((job) => job.jobId === jobId)!.members;
      expect(seat).toMatchObject({ resumed: false });
      expect(seat.agentId).not.toBe(agentId);
    }
    expect(() => office.result(partner.id, first.jobId)).toThrow("Assignment not found.");
  });

  it("gives a later stage the public results from all members of the earlier stage", async () => {
    const research = department("Research", member("Lead", 2), member("Analyst"), member("Builder"));
    const studio = company("Studio", research);
    respond = (title, prompt) => title === "Lead"
      ? (prompt.includes("Analysis report.") && prompt.includes("Build report.") ? "Synthesized both reports." : "A report is missing.")
      : title === "Analyst" ? "Analysis report." : "Build report.";

    const { jobId } = await launch(studio, research);
    expect(await settled(studio, jobId)).toMatchObject({ status: "completed", results: expect.arrayContaining([
      { name: "Analyst", text: "Analysis report.", truncated: false },
      { name: "Builder", text: "Build report.", truncated: false },
      { name: "Lead", text: "Synthesized both reports.", truncated: false }
    ]) });
  });

  it("delegates to a selected specialist and returns to the lead's original session for review", async () => {
    const lead = member("Lead");
    const analyst = member("Analyst");
    const research = department("Research", lead, analyst, member("Builder"));
    const studio = company("Studio", research);
    respond = (title, prompt, previous) => {
      if (title === "Analyst") return prompt.includes("Check the figures") ? "Figures verified." : "The brief is missing.";
      if (!previous.length) return 'I will ask the analyst.\n@delegate [{"member":2,"stage":1,"brief":"Check the figures"}]';
      return prompt.includes("Figures verified.") ? "Reviewed the verified figures." : "The handoff is missing.";
    };

    const { jobId } = await launch(studio, research, { mode: "auto", memberIds: [lead.definitionId, analyst.definitionId] });
    expect(await settled(studio, jobId)).toMatchObject({ status: "completed", results: expect.arrayContaining([
      { name: "Analyst", text: "Figures verified.", truncated: false },
      { name: "Lead", text: "Reviewed the verified figures.", truncated: false }
    ]) });
    expect(office.state(studio.id).sessions.map((session) => session.definitionId).sort())
      .toEqual([lead.definitionId, analyst.definitionId].sort());
  });

  it("delivers a direct message only to the intended member, even across a stage handoff", async () => {
    const design = department("Design", member("Lead"), member("Artist", 2), member("Reviewer", 2));
    const studio = company("Studio", design);
    respond = (title, prompt) => {
      if (title === "Lead") return "@dm[Design/2] Check the cobalt sample.\nThe brief is ready.";
      return prompt.includes("Check the cobalt sample.") ? "Received personal note." : "Received public brief only.";
    };
    const { jobId } = await launch(studio, design);
    expect(await settled(studio, jobId)).toMatchObject({ status: "completed", results: expect.arrayContaining([
      { name:"Lead", text:"The brief is ready.", truncated:false },
      { name:"Artist", text:"Received personal note.", truncated:false },
      { name:"Reviewer", text:"Received public brief only.", truncated:false }
    ]) });
    const { threads, pendingMail } = office.state(studio.id);
    expect(threads).toMatchObject([{ author:"Lead", lead:true, recipientId:design.members[1].definitionId }]);
    expect(threads[0]).not.toHaveProperty("text");
    expect(pendingMail).toEqual([]);
  });

  it("clears only a seat's delivered mail and keeps queued and newly posted mail unread", async () => {
    const lead = member("Lead");
    const design = department("Design", lead);
    const support = department("Support", lead);
    const studio = company("Studio", design, support);
    const broadcast = office.post({ id: studio.id, from: support.id, to: "*", text: "Operator notice" });
    const teamPost = office.post({ id: studio.id, from: design.id, to: design.id, text: "Design notice" });
    const sameChannel = office.post({ id: studio.id, from: design.id, to: design.id, text: "Second design notice" });
    const { recentPosts } = office.state(studio.id);
    expect(recentPosts.map(post => post.id)).toEqual([broadcast.id, teamPost.id, sameChannel.id]);
    expect(recentPosts.every(post => !("text" in post))).toBe(true);

    const first = await launch(studio, design);
    expect(await settled(studio, first.jobId)).toMatchObject({ status: "completed" });
    const supportMail = { departmentId: support.id, definitionId: lead.definitionId, postId: broadcast.id, count: 1 };
    expect(office.state(studio.id).pendingMail).toEqual([supportMail]);

    const queued = office.post({ id: studio.id, from: design.id, to: design.id, text: "Check the queue" });
    processQueue = false;
    const continued = await launch(studio, design);
    await vi.waitFor(() => {
      expect(office.state(studio.id).jobs.find(job => job.jobId === continued.jobId)?.members[0].status).toBe("queued");
    }, { interval: 20, timeout: 3000 });
    expect(office.state(studio.id).pendingMail).toEqual(expect.arrayContaining([
      supportMail, { departmentId: design.id, definitionId: lead.definitionId, postId: queued.id, count: 1 }
    ]));
    const later = office.post({ id: studio.id, from: design.id, to: design.id, text: "After queue acceptance" });
    processQueue = true;
    expect(await settled(studio, continued.jobId)).toMatchObject({ status: "completed" });
    expect(office.state(studio.id).pendingMail).toEqual(expect.arrayContaining([
      supportMail, { departmentId: design.id, definitionId: lead.definitionId, postId: later.id, count: 1 }
    ]));
  });

  it("keeps mail pending when the runner has recorded the prompt but no agent activity", async () => {
    const design = department("Design", member("Lead"));
    const studio = company("Studio", design);
    const post = office.post({ id: studio.id, from: design.id, to: design.id, text: "Read when dispatched" });
    respond = () => null;
    const { jobId } = await launch(studio, design);
    await vi.waitFor(() => {
      expect(office.state(studio.id).jobs.find(job => job.jobId === jobId)?.members[0].status).toBe("running");
    }, { interval: 20, timeout: 3000 });

    expect(office.state(studio.id).pendingMail).toEqual([
      { departmentId: design.id, definitionId: design.leadId, postId: post.id, count: 1 }
    ]);
  });

  it("fails the whole delegation plan when it names a member outside the selected roster", async () => {
    const lead = member("Lead");
    const analyst = member("Analyst");
    const research = department("Research", lead, analyst, member("Builder"));
    const studio = company("Studio", research);
    respond = () => '@delegate [{"member":2,"stage":1,"brief":"Analyze"},{"member":3,"stage":1,"brief":"Build"}]';

    const { jobId } = await launch(studio, research, { mode: "auto", memberIds: [lead.definitionId, analyst.definitionId] });
    expect(await settled(studio, jobId)).toMatchObject({ status: "failed" });
    expect(office.state(studio.id).sessions.map((session) => session.definitionId)).toEqual([lead.definitionId]);
  });

  it("shares a single assignment receipt across concurrent requests and later retries", async () => {
    const design = department("Design", member("Lead"));
    const studio = company("Studio", design);
    const request = { id: studio.id, revision: studio.revision, departmentId: design.id,
      prompt: "Review this release", sandbox: "read_only", context: "continue", mode: "auto" };
    const [first, second] = await Promise.all([office.launch(request, "release/1"), office.launch(request, "release/1")]);
    expect(second).toEqual(first);
    await settled(studio, first.jobId);
    expect(await office.launch(request, "release/1")).toEqual(first);
    await expect(office.launch({ ...request, prompt: "Another assignment" }, "release/1")).rejects.toMatchObject({ reason: "conflict" });
    expect(office.state(studio.id).jobs).toHaveLength(1);
  });

  it("reserves a department once while another department can work concurrently", async () => {
    const lead = member("Lead");
    const design = department("Design", lead);
    const support = department("Support", lead);
    const studio = company("Studio", design, support);
    respond = (_title, prompt) => prompt.includes("Department: Design") ? null : "Support delivered.";

    const attempts = await Promise.allSettled([launch(studio, design), launch(studio, design), launch(studio, support)]);
    const designAttempts = attempts.slice(0, 2);
    expect(designAttempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
    expect(designAttempts).toContainEqual({ status: "rejected", reason: expect.objectContaining({ reason: "conflict" }) });
    expect(attempts[2]).toMatchObject({ status: "fulfilled" });
    const supportJob = attempts[2] as PromiseFulfilledResult<{ jobId: string }>;
    expect(await settled(studio, supportJob.value.jobId)).toMatchObject({ status: "completed" });
    expect(office.state(studio.id).jobs.filter((job) => job.departmentId === design.id))
      .toMatchObject([{ status: "running", members: [{ definitionId: lead.definitionId }] }]);
  });
});
