import { randomUUID, createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { compileAgentConfiguration, loadAgentDefinitionInventory } from "./core/agent-definition-inventory.js";
import { ControllerError } from "./core/errors.js";
import { definitionHarness, getHarness } from "./core/harnesses.js";
import { resolveAdminKey } from "./core/identity.js";
import { OfficeChannels } from "./office-channels.js";
import { coordinateOffice } from "./office-dispatch.js";
const uuid = z.string().uuid();
const name = z.string().trim().min(1).max(80).regex(/^[^\n\r\[\]]+$/, "Choose a single-line name without brackets.");
const goal = z.string().trim().max(4000);
const memberSchema = z.object({
    definitionId: uuid, brief: z.string().trim().max(4000), stage: z.number().int().min(1).max(16)
}).strict();
const departmentSchema = z.object({
    id: uuid, name, goal, leadId: uuid, members: z.array(memberSchema).min(1).max(16)
}).strict().refine(d => d.members.some(m => m.definitionId === d.leadId) &&
    new Set(d.members.map(m => m.definitionId)).size === d.members.length, "Choose distinct team members and one of them as lead.");
const companySchema = z.object({
    id: uuid.optional(), revision: z.number().int().positive().optional(),
    name, repo: z.string().trim().min(1), goal, departments: z.array(departmentSchema).min(1).max(24)
}).strict().refine(c => new Set(c.departments.map(d => d.id)).size === c.departments.length &&
    new Set(c.departments.map(d => d.name.toLowerCase())).size === c.departments.length, "Each department needs a distinct name and ID.");
const launchSchema = z.object({
    id: uuid, revision: z.number().int().positive(), departmentId: uuid, prompt: z.string().trim().min(1).max(32000),
    sandbox: z.enum(["read_only", "workspace"]), context: z.enum(["continue", "fresh"]),
    mode: z.enum(["auto", "team"]), memberIds: z.array(uuid).min(1).max(16).optional()
}).strict();
function parse(schema, input) {
    const validated = schema.safeParse(input);
    if (!validated.success)
        throw new ControllerError(validated.error.issues[0].message, "validation");
    return validated.data;
}
const conflict = () => new ControllerError("The company or agent catalog changed. Reload and try again.", "conflict");
const directory = (path) => {
    if (!isAbsolute(path) || !statSync(path, { throwIfNoEntry: false })?.isDirectory()) {
        throw new ControllerError("Choose an existing absolute project directory.", "validation");
    }
    return realpathSync(path);
};
const terminal = new Set(["completed", "failed", "stopped", "blocked"]);
/** A company is a reusable layout tied to one project. Its departments have
 * independent reservations, even if they use the same agent definition. */
export class GroupService {
    store;
    service;
    defaultDirectory;
    tasks = new Set();
    shutdown = new AbortController();
    channels;
    constructor(store, service, defaultDirectory = process.cwd()) {
        this.store = store;
        this.service = service;
        this.defaultDirectory = defaultDirectory;
        this.channels = new OfficeChannels(store);
        store.db.exec(`
      create table if not exists office_companies(id text primary key, revision integer not null, data text not null);
      create table if not exists office_jobs(id text primary key, company_id text not null, department_id text not null,
        started integer not null, status text not null, pid integer not null, data text not null, results text not null, error text);
      create index if not exists office_history on office_jobs(company_id, started desc);
      create unique index if not exists active_office_job on office_jobs(company_id, department_id) where status='running';
      create table if not exists office_requests(
        key_hash text primary key, request_hash text not null, job_id text not null, run_id text not null);
      create table if not exists office_sessions(company_id text not null, department_id text not null, definition_id text not null,
        agent_id text not null, fingerprint text not null, primary key(company_id,department_id,definition_id));
      create table if not exists agent_appearances(definition_id text primary key, sprite text not null, png blob);
    `);
        this.recover();
    }
    getCompany(id) {
        const row = this.store.db.prepare("select data from office_companies where id=?").get(id);
        if (!row)
            throw new ControllerError("Company not found.", "not_found");
        return JSON.parse(row.data);
    }
    list() {
        const rows = this.store.db.prepare("select data from office_companies order by rowid").all();
        return { companies: rows.map(row => JSON.parse(row.data)), directory: this.defaultDirectory };
    }
    save(input) {
        const patch = parse(companySchema, input);
        const repo = directory(patch.repo);
        const known = new Set(this.service.list().agents.map(agent => agent.definition_id));
        if (patch.departments.some(d => d.members.some(m => !known.has(m.definitionId)))) {
            throw new ControllerError("Replace missing definitions before saving.", "validation");
        }
        const company = { ...patch, repo, id: patch.id ?? randomUUID(), revision: patch.id ? (patch.revision ?? 0) + 1 : 1 };
        if (!patch.id) {
            this.store.db.prepare("insert into office_companies values (?,1,?)").run(company.id, JSON.stringify(company));
            return company;
        }
        return this.store.immediateTransaction(() => {
            const current = this.getCompany(company.id);
            if (current.revision !== patch.revision)
                throw conflict();
            if (current.repo !== repo)
                throw new ControllerError("Duplicate the company to use another project.", "validation");
            const active = this.store.db.prepare("select department_id from office_jobs where company_id=? and status='running'").all(company.id);
            for (const { department_id } of active) {
                const find = (c) => c.departments.find(d => d.id === department_id);
                if (JSON.stringify(find(current)) !== JSON.stringify(find(company)))
                    throw new ControllerError("Wait for this department to finish before changing its team.", "conflict");
            }
            this.store.db.prepare("update office_companies set data=?,revision=? where id=?").run(JSON.stringify(company), company.revision, company.id);
            this.channels.retainMailForMembers(company);
            return company;
        });
    }
    sessions(id) {
        return this.store.db.prepare("select * from office_sessions where company_id=?").all(id);
    }
    conversationLocations() {
        const seats = this.store.db.prepare("select company_id, department_id, agent_id as id from office_sessions").all();
        const jobs = this.store.db.prepare("select company_id, department_id, json_extract(data, '$.runId') as id from office_jobs").all();
        const locations = (rows) => new Map(rows.map(row => [row.id, { companyId: row.company_id, departmentId: row.department_id }]));
        return {
            agents: locations(seats),
            runs: locations(jobs)
        };
    }
    state(id) {
        this.recover();
        return this.store.transaction(() => {
            const company = this.getCompany(id);
            const rows = this.store.db.prepare("select * from office_jobs where company_id=? order by (status='running') desc,started desc limit 60").all(id);
            const jobs = rows.map(row => ({ ...JSON.parse(row.data), status: row.status, error: row.error ?? undefined }));
            const sessions = [];
            for (const row of this.sessions(id)) {
                const agent = this.store.getAgent(row.agent_id);
                if (agent)
                    sessions.push({ definitionId: row.definition_id, departmentId: row.department_id,
                        agentId: row.agent_id, runId: agent.run_id, status: agent.status });
            }
            const threads = this.channels.threads(id).map(({ text: _text, ...summary }) => summary);
            const recentPosts = this.channels.list(id).map(({ text: _text, ...summary }) => summary);
            return { company, jobs, sessions, threads, recentPosts, pendingMail: this.channels.pendingMail(id) };
        });
    }
    result(id, jobId) {
        const row = this.store.db.prepare("select status,results from office_jobs where company_id=? and id=?").get(id, jobId);
        if (!row)
            throw new ControllerError("Assignment not found.", "not_found");
        return { jobId, status: row.status, results: JSON.parse(row.results) };
    }
    post(input) {
        const { id, ...post } = parse(z.object({ id: uuid, from: uuid, to: z.union([uuid, z.literal("*")]), text: z.string() }).strict(), input);
        return this.store.immediateTransaction(() => this.channels.post(this.getCompany(id), post));
    }
    // Artwork stays outside the strict executable catalog. Older CLIs can
    // continue to read the same definitions without loading image data.
    appearances() {
        const rows = this.store.db.prepare("select definition_id, sprite from agent_appearances").all();
        return Object.fromEntries(rows.map(row => [row.definition_id, row.sprite]));
    }
    sprite(hash) {
        const row = this.store.db.prepare("select png from agent_appearances where sprite=?").get(hash);
        if (!row?.png)
            throw new ControllerError("Sprite not found.", "not_found");
        return { png: row.png.toString("base64") };
    }
    setAppearance(input) {
        const { definitionId, sprite } = parse(z.object({ definitionId: uuid, sprite: z.string().max(3_000_000) }).strict(), input);
        this.service.get({ definition_id: definitionId });
        if (sprite === "robot") {
            this.store.db.prepare("delete from agent_appearances where definition_id=?").run(definitionId);
        }
        else {
            const png = sprite === "corgi" ? null : Buffer.from(sprite, "base64");
            if (png) {
                const width = png.length > 33 ? png.readUInt32BE(16) : 0;
                const height = png.length > 33 ? png.readUInt32BE(20) : 0;
                const squareCells = width === height || width * 3 === height * 2;
                if (png.length > 2 * 1024 * 1024 || width < 128 || height > 2048 || !squareCells || png[24] !== 8 ||
                    !png.subarray(0, 16).equals(Buffer.from("89504e470d0a1a0a0000000d49484452", "hex")) ||
                    png[25] !== 6 || !png.toString("latin1").includes("IDAT") ||
                    !png.subarray(-8).equals(Buffer.from("49454e44ae426082", "hex"))) {
                    throw new ControllerError("Choose an 8-bit RGBA PNG with 4 × 4 or 4 × 6 frames, 128–2048 pixels and up to 2 MiB.", "validation");
                }
            }
            const key = png ? createHash("sha256").update(png).digest("hex") : sprite;
            this.store.db.prepare("insert or replace into agent_appearances values (?,?,?)").run(definitionId, key, png);
        }
        return this.appearances();
    }
    recover() {
        const rows = this.store.db.prepare("select * from office_jobs where status='running' and pid<>?").all(process.pid);
        for (const row of rows) {
            try {
                process.kill(row.pid, 0);
            }
            catch (error) {
                if (error.code === "ESRCH")
                    this.finish(JSON.parse(row.data), "interrupted", "Coordination ended. Check existing workers before starting another assignment.");
            }
        }
    }
    isRunning(job) {
        return !!this.store.db.prepare("select 1 from office_jobs where id=? and status='running'").get(job.jobId);
    }
    finish(job, status, error) {
        this.store.immediateTransaction(() => {
            if (!this.isRunning(job))
                return;
            for (const seat of job.members) {
                const agent = this.store.getAgent(seat.agentId);
                if (!agent)
                    continue;
                // A planned session may already have crossed the adapter boundary.
                // Never redispatch it, or stop a previous turn for a queued reuse.
                if (!seat.resumed && agent.status === "planned" && !agent.work_generation && !agent.backend_handle) {
                    this.store.updateAgent(seat.agentId, { status: "stopped" });
                    this.store.db.prepare("delete from office_sessions where agent_id=?").run(seat.agentId);
                    seat.status = "stopped";
                }
                else if (seat.status === "planned" && seat.resumed)
                    seat.status = "stopped";
                else
                    seat.status = agent.status;
                if (terminal.has(seat.status))
                    seat.finishedAt ??= Date.now();
            }
            this.store.db.prepare("update office_jobs set status=?,error=?,data=? where id=?").run(status, error ?? null, JSON.stringify(job), job.jobId);
        });
    }
    async stop(input) {
        const { id, jobId } = parse(z.object({ id: uuid, jobId: uuid }).strict(), input);
        const row = this.store.db.prepare("select data from office_jobs where company_id=? and id=? and status='running'").get(id, jobId);
        if (!row)
            throw new ControllerError("No matching active assignment.", "not_found");
        const job = JSON.parse(row.data);
        this.finish(job, "stopped");
        const pending = job.members.filter(seat => !terminal.has(seat.status));
        await Promise.all(pending.map(async (seat) => {
            const stopped = await this.service.controller.stopAgent(seat.agentId, "graceful");
            seat.status = stopped.status;
            seat.finishedAt = Date.now();
        }));
        this.store.db.prepare("update office_jobs set data=? where id=? and status='stopped'").run(JSON.stringify(job), jobId);
        return { status: "stopped" };
    }
    async launch(input, requestKey) {
        const request = parse(launchSchema, input);
        const key = requestKey && createHash("sha256").update(requestKey).digest("hex");
        const signature = key && createHash("sha256").update(JSON.stringify(request)).digest("hex");
        const lookup = () => {
            if (!key)
                return;
            const row = this.store.db.prepare("select * from office_requests where key_hash=?").get(key);
            if (!row)
                return;
            if (row.request_hash !== signature)
                throw new ControllerError("This request key belongs to a different office assignment.", "conflict");
            return { jobId: row.job_id, runId: row.run_id };
        };
        const previousRequest = lookup();
        if (previousRequest)
            return previousRequest;
        this.recover();
        const company = this.getCompany(request.id);
        if (company.revision !== request.revision)
            throw conflict();
        if (directory(company.repo) !== company.repo)
            throw new ControllerError("Project directory changed.", "conflict");
        const department = company.departments.find(d => d.id === request.departmentId);
        if (!department)
            throw new ControllerError("Department not found.", "not_found");
        const roster = department.members.filter(m => !request.memberIds || request.memberIds.includes(m.definitionId));
        if ((request.memberIds && roster.length !== request.memberIds.length) ||
            (request.mode === "auto" && !roster.some(m => m.definitionId === department.leadId))) {
            throw new ControllerError("Choose distinct department members. Automatic coordination requires the lead.", "validation");
        }
        const catalog = this.service.list();
        const names = new Map(catalog.agents.map(agent => [agent.definition_id, agent.name]));
        const channelDirectory = { ...company, departments: company.departments.map(team => ({
                ...team, members: team.members.map(member => ({ ...member, name: names.get(member.definitionId) }))
            })) };
        const inventory = await loadAgentDefinitionInventory(company.repo, true);
        const prepared = roster.map(member => {
            const definition = catalog.agents.find(d => d.definition_id === member.definitionId);
            if (!definition)
                throw new ControllerError("A member was deleted. Edit the department first.", "validation");
            // An unavailable specialist should not block an assignment the lead
            // can complete alone. Pin only the configurations we actually use.
            let snapshot;
            return { member, name: definition.name, description: definition.description, definition,
                get config() { return snapshot ??= compileAgentConfiguration(definition, catalog.revision, inventory, company.repo); } };
        });
        const adminKey = resolveAdminKey();
        const { controller } = this.service;
        const dispatch = this.store.immediateTransaction(() => {
            // Another client can finish reserving this request while we load the inventory.
            const reserved = lookup();
            if (reserved)
                return reserved;
            if (this.getCompany(company.id).revision !== request.revision || this.service.list().revision !== catalog.revision)
                throw conflict();
            const last = this.store.db.prepare("select * from office_jobs where company_id=? and department_id=? order by started desc limit 1")
                .get(company.id, department.id);
            if (last?.status === "running")
                throw new ControllerError("This department is already working.", "conflict");
            const saved = this.sessions(company.id).filter(s => s.department_id === department.id);
            for (const s of saved) {
                const agent = this.store.getAgent(s.agent_id);
                if (agent && !agent.unregistered_at && !terminal.has(agent.status)) {
                    throw new ControllerError("A previous worker is still active or has uncertain status. Check it in Activity before dispatching.", "conflict");
                }
            }
            const previous = last && JSON.parse(last.data);
            const existing = previous && this.store.getRun(previous.runId);
            const resumeRun = existing?.status === "active" ? existing.run_id : undefined;
            const title = company.name + " · " + department.name;
            const owner = controller.orchestratorLogin({ adminKey, title: existing?.title ?? title, runTitle: title, runId: resumeRun, repoDir: company.repo, backend: "manual" });
            const job = { jobId: randomUUID(), companyId: company.id, departmentId: department.id,
                runId: owner.run.run_id, prompt: request.prompt, startedAt: Date.now(), status: "running", members: [] };
            this.store.db.prepare("insert into office_jobs values (?,?,?,?,'running',?,?,'[]',null)")
                .run(job.jobId, company.id, department.id, job.startedAt, process.pid, JSON.stringify(job));
            if (key)
                this.store.db.prepare("insert into office_requests values (?,?,?,?)").run(key, signature, job.jobId, job.runId);
            const save = () => this.store.db.prepare("update office_jobs set data=? where id=? and status='running'").run(JSON.stringify(job), job.jobId);
            const reserve = (members) => this.store.immediateTransaction(() => {
                if (!this.isRunning(job) || this.service.list().revision !== catalog.revision)
                    throw conflict();
                const seats = [];
                for (const member of members) {
                    const { definition, config } = prepared.find(p => p.member.definitionId === member.definitionId);
                    const { backend, portableResources } = getHarness(definitionHarness(definition));
                    const model = portableResources ? definition.model_provider + "/" + definition.model : definition.model;
                    const fingerprint = createHash("sha256").update(JSON.stringify({ ...config, catalog_revision: undefined,
                        inventory_revision: undefined, sandbox: request.sandbox })).digest("hex");
                    const session = saved.find(s => s.definition_id === member.definitionId);
                    const prior = session && this.store.getAgent(session.agent_id);
                    let agentId;
                    const resumed = !!session && request.context === "continue";
                    if (resumed) {
                        if (!prior || prior.unregistered_at || prior.run_id !== job.runId || !prior.backend_handle ||
                            prior.status !== "completed" || session.fingerprint !== fingerprint) {
                            throw new ControllerError("Cannot safely resume " + config.definition_name + ". Choose fresh context to start a new session.", "conflict");
                        }
                        agentId = prior.agent_id;
                    }
                    else {
                        const parent = [...job.members, ...seats].find(s => s.definitionId === department.leadId);
                        const agent = controller.registerAgent({ runId: job.runId, backend, model, role: "office_member", title: config.definition_name,
                            repoDir: company.repo, agentToken: parent ? controller.issueAgentToken(parent.agentId) : owner.agent_token,
                            status: "planned", objective: member.brief || request.prompt });
                        agentId = agent.agent_id;
                        this.store.db.prepare("insert or replace into office_sessions values (?,?,?,?,?)")
                            .run(company.id, department.id, member.definitionId, agentId, fingerprint);
                    }
                    seats.push({ ...member, name: config.definition_name, agentId, resumed, status: "planned" });
                }
                job.members.push(...seats);
                save();
            });
            const lead = roster.find(m => m.definitionId === department.leadId);
            reserve(request.mode === "auto" ? [{ ...lead, stage: 0 }] :
                [...(lead ? [lead] : []), ...roster.filter(m => m !== lead)]);
            return { company: channelDirectory, department, job, request, controller, channels: this.channels, ownerToken: owner.agent_token,
                roster: prepared, reserve, save,
                currentCompany: () => this.getCompany(company.id),
                active: () => !this.shutdown.signal.aborted && this.isRunning(job) && controller.getRun(job.runId).status === "active",
                record: results => this.store.db.prepare("update office_jobs set results=? where id=? and status='running'").run(JSON.stringify(results), job.jobId) };
        });
        if ("jobId" in dispatch)
            return dispatch;
        const { job } = dispatch;
        const task = coordinateOffice(dispatch)
            .then(() => this.finish(job, this.shutdown.signal.aborted ? "interrupted" : dispatch.active() ? "completed" : "stopped"))
            .catch(error => this.finish(job, "failed", error instanceof Error ? error.message : "Dispatch failed."))
            .finally(() => { this.tasks.delete(task); });
        this.tasks.add(task);
        return { runId: job.runId, jobId: job.jobId };
    }
    async close() {
        this.shutdown.abort();
        await Promise.allSettled([...this.tasks]);
    }
}
