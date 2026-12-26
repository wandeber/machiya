#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const runtime = new URL("../../../mcp/agent-control/", import.meta.url);
const office = "/api/control/office";
const catalog = "/api/control/agent-definitions";
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const maxSpriteBytes = 2 * 1024 * 1024;
const inboxTools = new Set([
  "inbox_send", "inbox_list", "inbox_reply", "inbox_view", "inbox_select", "inbox_dictate", "inbox_play",
  "inbox_native_record", "inbox_native_deliveries", "inbox_native_confirm", "question_get", "question_wait"
]);
const configurationTools = new Set([
  "office_company_list", "office_company_create", "office_department_configure",
  "agent_definition_list", "agent_definition_get", "agent_definition_inventory", "agent_definition_configure"
]);
const coordinationTools = new Set([
  "office_company_list", "office_assign", "office_result", "conversation_list", "conversation_read", "conversation_prepare", "conversation_send", "conversation_wait"
]);
const desktopTools = new Set([...inboxTools, "open_agent_control_mail", "widget_actions_list", "widget_action_run"]);

const commands = {
  mcp: { args: ["TOOL"], options: { "input-file": { type:"string" } } },
  navigate: { args: ["VIEW"], options: { console: { type:"string" }, company: { type:"string" }, department: { type:"string" }, agent: { type:"string" } } },
  reload: { args: [], options: { console: { type:"string" } } },
  list: { args: [] },
  agents: { args: [] },
  status: { args: ["COMPANY_ID"] },
  config: { args: ["COMPANY_ID"] },
  posts: { args: ["COMPANY_ID", "DEPARTMENT_ID"] },
  channels: { args: ["COMPANY_ID"] },
  history: {
    args: ["COMPANY_ID", "FROM_DEPARTMENT_ID", "TO_DEPARTMENT_ID_OR_STAR"],
    options: { sender:{ type:"string" }, recipient:{ type:"string" }, before:{ type:"string" } }
  },
  result: { args: ["COMPANY_ID", "JOB_ID"] },
  assign: {
    args: ["COMPANY_ID", "DEPARTMENT_ID"],
    options: {
      prompt: { type: "string" },
      "prompt-file": { type: "string" },
      sandbox: { type: "string", default: "read_only" },
      context: { type: "string", default: "continue" },
      mode: { type: "string", default: "auto" },
      member: { type: "string", multiple: true }
    }
  },
  post: {
    args: ["COMPANY_ID", "FROM_DEPARTMENT_ID", "TO_DEPARTMENT_ID_OR_STAR"],
    options: { text: { type: "string" }, "text-file": { type: "string" } }
  },
  stop: { args: ["COMPANY_ID", "JOB_ID"] },
  duplicate: {
    args: ["COMPANY_ID", "ABSOLUTE_REPO"],
    options: { name: { type: "string" } }
  },
  save: { args: ["COMPANY_JSON_FILE"] },
  appearance: { args: ["DEFINITION_ID", "PNG_FILE_OR_CORGI_OR_ROBOT"] }
};

class OfficeError extends Error {}

function help() {
  console.log(`Usage: node office.mjs COMMAND [ARGS]

  mcp TOOL [--input-file FILE]
  navigate building|department|agent_chat|company_chat [--company NAME_OR_ID]
           [--department NAME_OR_ID] [--agent NAME_OR_ID] [--console desktop|browser]
  reload [--console desktop|browser]
  list
  agents
  status COMPANY_ID
  config COMPANY_ID
  posts COMPANY_ID DEPARTMENT_ID
  channels COMPANY_ID
  history COMPANY_ID FROM_DEPARTMENT_ID TO_DEPARTMENT_ID|'*'
          [--sender DEFINITION_ID --recipient DEFINITION_ID] [--before POST_ID]
  result COMPANY_ID JOB_ID
  assign COMPANY_ID DEPARTMENT_ID --prompt TEXT|--prompt-file FILE
         [--sandbox read_only|workspace] [--context continue|fresh]
         [--mode auto|team] [--member DEFINITION_ID ...]
  post COMPANY_ID FROM_DEPARTMENT_ID TO_DEPARTMENT_ID|'*' --text TEXT|--text-file FILE
  stop COMPANY_ID JOB_ID
  duplicate COMPANY_ID ABSOLUTE_REPO [--name NAME]
  save COMPANY_JSON_FILE
  appearance DEFINITION_ID PNG_FILE|corgi|robot

Defaults for assign: read_only, continue, auto.
Use "-" as the prompt, text or company JSON file to read standard input.`);
}

function parseCommand(argv) {
  const [name, ...args] = argv;
  if (!name || name === "--help" || name === "-h" || name === "help") return null;
  if (!Object.hasOwn(commands, name)) throw new OfficeError("Unknown command. Run with --help.");
  const command = commands[name];
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: { help: { type: "boolean", short: "h" }, ...command.options }
    });
  } catch {
    throw new OfficeError(`Invalid options for ${name}. Run with --help.`);
  }
  if (parsed.values.help) return null;
  if (parsed.positionals.length !== command.args.length) {
    throw new OfficeError(`Expected: ${name} ${command.args.join(" ")}. Run with --help.`);
  }
  return { name, ...parsed };
}

function requireId(value, label) {
  if (typeof value !== "string" || !uuidPattern.test(value)) throw new OfficeError(`${label} must be a UUID.`);
  return value;
}

function readFile(path, label, encoding) {
  try {
    if (path === "-" && encoding) return readFileSync(0, encoding);
    if (!statSync(path).isFile()) throw new Error();
    return readFileSync(path, encoding);
  } catch {
    throw new OfficeError(`Could not read the ${label} file.`);
  }
}

function readContent(options, key) {
  const inline = options[key];
  const file = options[`${key}-file`];
  if ((inline === undefined) === (file === undefined)) {
    throw new OfficeError(`Supply exactly one of --${key} or --${key}-file.`);
  }
  const value = inline ?? readFile(file, key, "utf8");
  if (!value.trim()) throw new OfficeError(`The ${key} cannot be empty.`);
  return value;
}

function requireChoice(value, key, choices) {
  if (!choices.includes(value)) throw new OfficeError(`--${key} must be ${choices.join(" or ")}.`);
  return value;
}

function readSprite(source) {
  if (source === "corgi" || source === "robot") return source;
  let info;
  try { info = statSync(source); } catch { throw new OfficeError("Could not read the sprite file."); }
  if (!info.isFile() || info.size > maxSpriteBytes) throw new OfficeError("Use a regular PNG file up to 2 MiB.");
  const data = readFile(source, "sprite");
  if (data.length < 33 || data.length > maxSpriteBytes || !data.subarray(0, pngSignature.length).equals(pngSignature)) {
    throw new OfficeError("Appearance requires a PNG file up to 2 MiB.");
  }
  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  const validGrid = width === height || width * 3 === height * 2;
  if (data.toString("ascii", 12, 16) !== "IHDR" || data[24] !== 8 || data[25] !== 6
      || !validGrid || width < 128 || height > 2048) {
    throw new OfficeError("Use an 8-bit RGBA PNG with a 4 × 4 or 4 × 6 grid of square cells, 128 to 2048 pixels per side.");
  }
  return data.toString("base64");
}

function requireRepo(repo) {
  if (typeof repo !== "string" || !isAbsolute(repo)) throw new OfficeError("The company repository path must be absolute.");
  return resolve(repo);
}

function companyConfig(company) {
  if (!company || !Array.isArray(company.departments) || company.departments.some(department => !Array.isArray(department?.members))) {
    throw new OfficeError("Expected a company with departments and member arrays.");
  }
  const { id, revision, name, repo, goal, departments } = company;
  return {
    id, revision, name, repo, goal,
    departments: departments.map(({ id, name, goal, leadId, members }) => ({
      id, name, goal, leadId,
      members: members.map(({ definitionId, brief, stage }) => ({ definitionId, brief, stage }))
    }))
  };
}

function companySummary({ id, revision, name, repo, departments }) {
  return {
    id, revision, name, repo,
    departments: departments.map(({ id, name, leadId, members }) => ({
      id, name, leadId,
      members: members.map(({ definitionId, stage }) => ({ definitionId, stage }))
    }))
  };
}

function readCompany(path) {
  const raw = readFile(path, "company JSON", "utf8");
  let value;
  try { value = JSON.parse(raw); } catch { throw new OfficeError("The company file must contain valid JSON."); }
  const company = companyConfig(value);
  company.repo = requireRepo(company.repo);
  return company;
}

function prepareExistingBinding() {
  if (process.env.AGENT_CONTROL_SQLITE_BINDING) return;
  // Match the launcher’s ABI cache without installing dependencies or downloading anything.
  const require = createRequire(new URL("package.json", runtime));
  const { version } = require("better-sqlite3/package.json");
  const canonical = join(homedir(), ".cache", "machiya", "native");
  const legacy = join(homedir(), ".cache", "agent-control", "native");
  const cache = process.env.AGENT_CONTROL_NATIVE_CACHE || (existsSync(canonical) || !existsSync(legacy) ? canonical : legacy);
  const binding = join(cache, "better-sqlite3", version, `${process.platform}-${process.arch}-${process.versions.modules}`, "better_sqlite3.node");
  try {
    if (statSync(binding).isFile()) process.env.AGENT_CONTROL_SQLITE_BINDING = binding;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function checkCaller(command, id, departmentId) {
  const hasToken = Object.hasOwn(process.env, "AGENT_CONTROL_TOKEN");
  const threadId = process.env.CODEX_THREAD_ID?.trim();
  if (hasToken && command !== "posts") {
    throw new OfficeError("Managed workers can only read their assigned Office channel.");
  }
  if (!hasToken && !threadId) return;

  const { defaultStatePath } = await import(new URL("dist/core/paths.js", runtime));
  const path = defaultStatePath();
  try { statSync(path); } catch (error) {
    if (error.code === "ENOENT" && !hasToken) return;
    throw new OfficeError("Machiya could not verify the current Office caller.");
  }

  prepareExistingBinding();
  const { default: Database } = await import(new URL("dist/storage/database.js", runtime));
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    let workerIds;
    if (hasToken) {
      const { hashToken } = await import(new URL("dist/core/identity.js", runtime));
      const token = process.env.AGENT_CONTROL_TOKEN.trim();
      workerIds = token ? db.prepare(`
        select agents.agent_id from agent_tokens
        join agents on agents.agent_id = agent_tokens.agent_id
        where token_hash = ? and revoked_at is null and unregistered_at is null
      `).all(hashToken(token)).map(row => row.agent_id) : [];
    } else {
      const { agentConversationThreadId } = await import(new URL("dist/core/agent-conversation-identity.js", runtime));
      // Reuse the same managed-worker predicate and supervisor binding as launch-context.
      const workers = db.prepare(`
        select agent_id, run_id, backend, backend_handle_json from agents
        where unregistered_at is null
          and (backend in ('codex-cli', 'pi-rpc') or work_generation > 0
            or coalesce(role, '') not in ('observer', 'orchestrator'))
      `).all();
      workerIds = workers.filter(({ backend_handle_json, ...agent }) => agentConversationThreadId({
        ...agent, backend_handle: JSON.parse(backend_handle_json)
      }) === threadId).map(row => row.agent_id);
      if (!workerIds.length) return;
    }

    if (command === "posts" && workerIds.length) {
      const assigned = db.prepare("select definition_id from office_sessions where company_id = ? and department_id = ? and agent_id = ?");
      for (const agentId of workerIds) {
        const seat = assigned.get(id, departmentId, agentId);
        if (seat) return seat.definition_id;
      }
    }
    throw new OfficeError("Managed workers can only read their assigned Office channel.");
  } finally { db.close(); }
}

let connection;
async function connect() {
  try {
    prepareExistingBinding();
    const { ensureBrowserConsole } = await import(new URL("dist/browser-console.js", runtime));
    const ui = new URL(await ensureBrowserConsole());
    const apiPort = ui.searchParams.get("apiPort");
    if (ui.protocol !== "http:" || ui.hostname !== "localhost" || !ui.port || ui.username || ui.password
      || !/^\d{1,5}$/.test(apiPort ?? "") || Number(apiPort) < 1 || Number(apiPort) > 65535) throw new Error();
    return { origin: ui.origin, api: `http://localhost:${apiPort}` };
  } catch {
    throw new OfficeError("The local Machiya console could not be opened. Check the Machiya runtime.");
  }
}

async function request(path, { query = {}, body } = {}) {
  connection ??= connect();
  const { origin, api } = await connection;
  const url = new URL(path, api);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  let response;
  try {
    response = await fetch(url, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? { Origin: origin } : { Origin: origin, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error", credentials: "omit", signal: AbortSignal.timeout(body === undefined ? 15_000 : 120_000)
    });
  } catch {
    throw new OfficeError(body === undefined
      ? "The local Office read failed."
      : "The Office request result is unknown. Check current state before retrying.");
  }
  if (!response.ok) {
    const guidance = {
      400: "Check the request fields and IDs.",
      403: "Verify access from the local console.",
      404: "Check the ID and the installed Office service.",
      409: "Read the current Office state before retrying."
    };
    throw new OfficeError(`Office request failed (HTTP ${response.status}). ${guidance[response.status] ?? "Check Office status before retrying."}`);
  }
  try {
    return await response.json();
  } catch {
    throw new OfficeError("The local Office endpoint returned an invalid response.");
  }
}

const state = id => request(`${office}/state`, { query: { id } });

async function mcpCommand(name, args) {
  const threadId = process.env.CODEX_THREAD_ID?.trim();
  if (!threadId) throw new OfficeError("Run Office MCP commands from a local Codex operator thread.");
  // A registered thread may send and recover its own items. The MCP checks
  // ownership on each call. Keep operator-only commands behind both checks.
  if (!["inbox_send", "question_get", "question_wait"].includes(name)) await checkCaller(name);
  prepareExistingBinding();
  const require = createRequire(new URL("package.json", runtime));
  const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => key.startsWith("AGENT_CONTROL_") || ["CODEX_HOME", "PI_CODING_AGENT_DIR"].includes(key)));
  // The SDK omits part of the Windows environment used by PowerShell for
  // per-user DPAPI. Keep the system paths without forwarding the host's secrets.
  if (process.platform === "win32") {
    for (const key of ["windir", "ComSpec", "PATHEXT", "PSModulePath", "ProgramData", "ProgramW6432",
      "ProgramFiles(x86)", "CommonProgramFiles", "CommonProgramFiles(x86)", "ALLUSERSPROFILE", "PUBLIC",
      "COMPUTERNAME", "USERDOMAIN", "NUMBER_OF_PROCESSORS", "OS", "TMP"]) {
      if (process.env[key]) env[key] = process.env[key];
    }
  }
  const client = new Client({ name: "agent-office-helper", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL("dist/index.js", runtime)), ...(desktopTools.has(name) ? ["--interactive-only"] : [])], env, stderr: "ignore"
  });
  try {
    await client.connect(transport);
    const result = await client.callTool({ name, arguments: args, _meta: { threadId } }, undefined,
      inboxTools.has(name) ? { timeout: 3_610_000 } : undefined);
    const output = result.content.find(item => item.type === "text");
    if (!output) throw new OfficeError("The Office MCP did not return a command receipt.");
    if (result.isError) process.exitCode = 1;
    return JSON.parse(output.text);
  } finally { await client.close(); }
}

async function run({ name, positionals, values }) {
  const [first, second, third] = positionals;
  if (name === "mcp") {
    if (!configurationTools.has(first) && !desktopTools.has(first) && !coordinationTools.has(first)) throw new OfficeError("Choose an Office, conversation, inbox, widget, Mail or configured-agent tool from the skill guide.");
    let args = {};
    if (values["input-file"] !== undefined) {
      const raw = readFile(values["input-file"], "MCP arguments", "utf8");
      try { args = JSON.parse(raw); } catch { throw new OfficeError("MCP arguments must be valid JSON."); }
      if (!args || typeof args !== "object" || Array.isArray(args)) throw new OfficeError("MCP arguments must be a JSON object.");
    }
    if (coordinationTools.has(first)) {
      const { callCoordination } = await import(new URL("dist/coordination-client.js", runtime));
      return callCoordination(first, args);
    }
    return mcpCommand(first, args);
  }
  if (name === "navigate") return mcpCommand("navigate_agent_control_office", {
    view: first, company: values.company, department: values.department, agent: values.agent, console: values.console
  });
  if (name === "reload") return mcpCommand("reload_agent_control_console", { console: values.console });
  const id = ["list", "agents", "save", "appearance"].includes(name) ? undefined : requireId(first, "Company ID");
  const departmentId = ["assign", "posts", "post"].includes(name) ? requireId(second, "Department ID") : undefined;
  const member = await checkCaller(name, id, departmentId);

  switch (name) {
    case "list": {
      const { companies } = await request(office);
      return companies.map(companySummary);
    }
    case "agents": {
      const { agents } = await request(catalog);
      return agents.map(({ definition_id: definitionId, name, harness, model }) => ({ definitionId, name, harness, model }));
    }
    case "status": {
      const { company, jobs, sessions } = await state(id);
      return {
        company: companySummary(company),
        jobs: jobs.map(({ jobId, runId, departmentId, startedAt, status, members }) => ({
          jobId, runId, departmentId, startedAt, status,
          members: members.map(({ name, definitionId, stage, resumed, status }) => ({ name, definitionId, stage, resumed, status }))
        })),
        sessions: sessions.map(({ departmentId, definitionId, agentId, runId, status }) => ({
          departmentId, definitionId, agentId, runId, status
        }))
      };
    }
    case "config": return companyConfig((await state(id)).company);
    case "posts": return request(`${office}/posts`, { query: { id, departmentId, ...(member && { definitionId:member }) } });
    case "channels": return (await state(id)).threads;
    case "history": {
      const query = { id, from: requireId(second, "Department ID"), to: third === "*" ? "*" : requireId(third, "Destination department ID") };
      if (values.sender !== undefined || values.recipient !== undefined) {
        query.definitionId = requireId(values.sender, "Sender definition ID");
        query.recipientId = requireId(values.recipient, "Recipient definition ID");
      }
      if (values.before !== undefined) {
        if (!/^[1-9]\d*$/.test(values.before)) throw new OfficeError("Use a positive post ID with --before.");
        query.before = values.before;
      }
      return request(`${office}/history`, { query });
    }
    case "result": {
      const jobId = requireId(second, "Job ID");
      const { status, results } = await request(`${office}/result`, { query: { id, jobId } });
      return { jobId, status, results: results.map(({ name, text, truncated }) => ({ name, text, truncated })) };
    }
    case "assign": {
      const prompt = readContent(values, "prompt");
      const sandbox = requireChoice(values.sandbox, "sandbox", ["read_only", "workspace"]);
      const context = requireChoice(values.context, "context", ["continue", "fresh"]);
      const mode = requireChoice(values.mode, "mode", ["auto", "team"]);
      const memberIds = values.member?.map(value => requireId(value, "Member definition ID"));
      const { company } = await state(id);
      if (!company.departments.some(department => department.id === departmentId)) {
        throw new OfficeError("The department does not belong to this company.");
      }
      const { jobId, runId } = await request(`${office}/launch`, {
        body: { id, revision: company.revision, departmentId, prompt, sandbox, context, mode, memberIds }
      });
      return { jobId, runId };
    }
    case "post": {
      const to = third === "*" ? third : requireId(third, "Destination department ID");
      const text = readContent(values, "text");
      const { id: postId, createdAt } = await request(`${office}/post`, { body: { id, from: departmentId, to, text } });
      return { postId, companyId: id, from: departmentId, to, createdAt };
    }
    case "stop": {
      const jobId = requireId(second, "Job ID");
      const { status } = await request(`${office}/stop`, { body: { id, jobId } });
      return { jobId, status };
    }
    case "duplicate": {
      const repo = requireRepo(second);
      const { name, goal, departments } = companyConfig((await state(id)).company);
      if (values.name !== undefined && !values.name.trim()) throw new OfficeError("The company name cannot be empty.");
      const body = {
        name: values.name ?? `${name} (copy)`, repo, goal,
        departments: departments.map(department => ({ ...department, id: randomUUID() }))
      };
      return save(body);
    }
    case "save": return save(readCompany(first));
    case "appearance": {
      const definitionId = requireId(first, "Agent definition ID");
      const sprite = readSprite(second);
      await request(`${office}/appearance`, { body: { definitionId, sprite } });
      return { definitionId, updated: true };
    }
  }
}

async function save(company) {
  const saved = await request(`${office}/save`, { body: company });
  return companySummary(saved);
}

try {
  const command = parseCommand(process.argv.slice(2));
  if (command) {
    const { normalizeMachiyaEnvironment } = await import(new URL("dist/core/machiya-identity.js", runtime));
    normalizeMachiyaEnvironment();
    const result = await run(command);
    console.log(JSON.stringify(result, null, 2));
  } else {
    help();
  }
} catch (error) {
  console.error(error instanceof OfficeError ? error.message : "The local Office command could not complete. Check the Machiya runtime and current Office state.");
  process.exitCode = 1;
}
