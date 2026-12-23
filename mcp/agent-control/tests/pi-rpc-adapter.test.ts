import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { PiRpcAdapter } from "../src/adapters/pi-rpc-adapter.js";
import { piSandboxCommand } from "../src/adapters/pi-sandbox.js";
import { createDefaultAdapterRegistry } from "../src/adapters/registry.js";
import type { AgentHandle } from "../src/core/types.js";
import type { CompiledAgentConfiguration } from "../src/core/agent-definition-inventory.js";
import Database from "../src/storage/database.js";
import { relocatePhysicalHome } from "../src/core/physical-home-migration.js";

let directory: string, repository: string, original: NodeJS.ProcessEnv;
const handles: AgentHandle[] = [];
const supported = process.platform === "darwin";
beforeEach(() => {
  original = { ...process.env };
  directory = mkdtempSync(join(tmpdir(), "pi-rpc-test-"));
  repository = join(directory, "repository"); mkdirSync(repository);
  process.env.AGENT_CONTROL_HOME = join(directory, "control");
  process.env.PI_CODING_AGENT_DIR = join(directory, "pi-config"); mkdirSync(process.env.PI_CODING_AGENT_DIR);
  writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "models.json"), JSON.stringify({ providers: {
    softec: { baseUrl: "https://fixture.invalid/v1", api: "openai-completions", apiKey: "!existing-helper", headers: { "Fixture-Model": "${PI_FIXTURE_WRONG_MODEL}", "Fixture-EOF": "${PI_FIXTURE_IGNORE_EOF}", "Fixture-Auth": "${PI_FIXTURE_NO_AUTH}" }, models: [{ id: "yoda" }, { id: "other" }] },
    unrelated: { apiKey: "unrelated-private-credential", models: [{ id: "private" }] }
  } }));
  const binary = join(directory, "fake-pi"); process.env.AGENT_CONTROL_PI_BIN = binary;
  writeFileSync(binary, `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2), get = name => args[args.indexOf(name)+1];
const selected = get('--model').split('/'), root = get('--session-dir');
const file = args.includes('--session') ? get('--session') : path.join(root,get('--session-id')+'.jsonl');
const previous = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file,'utf8').split('\\n')[0]) : undefined;
const session = previous?.id || get('--session-id');
const calls = path.join(process.env.TMPDIR,'calls.jsonl');
let buffer = '', timer;
const emit = value => process.stdout.write(JSON.stringify(value)+'\\n');
const response = (command,data) => emit({id:command.id,type:'response',success:true,command:command.type,data});
const finish = (command, aborted=false) => {
  if (!aborted) {
    emit({type:'tool_execution_start',toolCallId:'call-read',toolName:'read',args:{path:'fixture.txt'}});
    emit({type:'tool_execution_end',toolCallId:'call-read',toolName:'read',result:{content:[{type:'text',text:'tool result'}]},isError:false});
    emit({type:'message_end',message:{role:'assistant',timestamp:Date.now(),content:[{type:'thinking',thinking:'hidden reasoning'},{type:'text',text:'Fixture reply \\u2028 remains one record'}],stopReason:command.message.includes('provider-failure')?'error':'stop',errorMessage:'Technical provider failure',usage:{input:10,output:4,cacheRead:2,cacheWrite:0,totalTokens:16}}});
    emit({type:'agent_end',willRetry:false});
  }
  if (command.message?.includes('no-settled')) return process.exit(0);
  emit({type:'agent_settled',aborted});
};
process.stdin.on('data',chunk=>{
  buffer += chunk.toString(); const records = buffer.split('\\n'); buffer = records.pop();
  for(const record of records){ const command=JSON.parse(record);
    if(command.type==='get_available_models') response(command,{models:process.env.PI_FIXTURE_NO_AUTH?[]:[{provider:selected[0],id:selected.slice(1).join('/'),reasoning:false}]});
    if(command.type==='get_state') response(command,{sessionId:session,sessionFile:file,thinkingLevel:'off',model:{provider:process.env.PI_FIXTURE_WRONG_MODEL?'other':selected[0],id:selected.slice(1).join('/'),api:'openai-completions',baseUrl:'https://fixture.invalid/v1'}});
    if(command.type==='prompt') {
      if(!fs.existsSync(file)) fs.writeFileSync(file,JSON.stringify({type:'session',id:session,cwd:process.cwd()})+'\\n');
      fs.appendFileSync(calls,JSON.stringify({args,session,file,prompt:command.message,token:process.env.AGENT_CONTROL_TOKEN,canary:process.env.GH_TOKEN,otherKey:process.env.ANTHROPIC_API_KEY,selectedKey:process.env.PI_SELECTED_PROVIDER_KEY,openaiKey:process.env.OPENAI_API_KEY})+'\\n');
      response(command,{disposition:'started'});
      if(command.message.includes('slow')) timer=setTimeout(()=>finish(command),15000); else finish(command);
    }
    if(command.type==='abort') {clearTimeout(timer);finish(command,true);response(command,{});}
  }
});
if(process.env.PI_FIXTURE_IGNORE_EOF) {setInterval(()=>{},1000);process.on('SIGTERM',()=>{});}
process.stdin.on('end',()=>{if(!process.env.PI_FIXTURE_IGNORE_EOF)process.exit(0);});
`, { mode: 0o700 });
});
afterEach(async () => {
  for (const handle of handles.splice(0)) { try { await new PiRpcAdapter().stop(handle, { mode: "kill" }); } catch { /* An asserted unavailable runtime may already be gone. */ } }
  vi.restoreAllMocks();
  for (const name of Object.keys(process.env)) if (!(name in original)) delete process.env[name];
  Object.assign(process.env, original);
  rmSync(directory, { recursive: true, force: true });
});
async function start(prompt = "hello", sandbox = "workspace") {
  const handle = await new PiRpcAdapter().start({ agent: { agent_id: "pi-test", run_id: "run-test", repo_dir: repository } as any,
    model: "softec/yoda", prompt, metadata: { sandbox }, agentToken: "worker-identity" });
  handles.push(handle); return handle;
}
async function until<T>(read: () => T | false): Promise<T> {
  for (let i = 0; i < 200; i++) { const value = read(); if (value !== false) return value; await new Promise(resolve => setTimeout(resolve, 25)); }
  throw new Error("Fixture did not reach its expected state.");
}
async function terminal(handle: AgentHandle) {
  const adapter = new PiRpcAdapter();
  for (let i = 0; i < 200; i++) { const state = await adapter.getStatus(handle); if (!["running", "queued"].includes(state.status)) return state; await new Promise(resolve => setTimeout(resolve, 25)); }
  throw new Error("Pi did not settle.");
}
const calls = (handle: AgentHandle) => {
  const path = join(String(handle.data.dir), "pi", "tmp", "calls.jsonl");
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
};

it("registers Pi independently of the Codex adapters", () => {
  expect(createDefaultAdapterRegistry().get("pi-rpc").capabilities()).toMatchObject({ canStart: true, canSendMessage: true, canInterrupt: true, canRequestPermissions: false });
});
it.skipIf(!supported)("persists and reopens the exact Pi session and renders only public text and tools", async () => {
  process.env.AGENT_CONTROL_ADMIN_KEY = "parent-admin"; process.env.AGENT_CONTROL_TOKEN = "parent-token";
  const handle = await start(); expect((await terminal(handle)).status).toBe("completed");
  const adapter = new PiRpcAdapter();
  const messages = await adapter.readLatest(handle, { limit: 10 });
  expect(messages.map(message => message.role)).toEqual(["user", "tool", "assistant"]);
  expect(messages.at(-1)?.text).toContain("\u2028");
  expect(messages[1]?.metadata?.tool_activity).toMatchObject({ name: "read", status: "completed", input: { path: "fixture.txt" }, output: "tool result" });
  expect(readFileSync(join(String(handle.data.dir), "events.jsonl"), "utf8")).not.toContain("hidden reasoning");
  await adapter.sendMessage(handle, { message: "continue" }); expect((await terminal(handle)).status).toBe("completed");
  const turns = calls(handle); expect(turns).toHaveLength(2);
  expect(turns[1].session).toBe(turns[0].session); expect(turns[1].file).toBe(turns[0].file);
  expect(turns[1].args).toContain("--session"); expect(turns.map(turn => turn.token)).toEqual([undefined, undefined]);
  const config = readFileSync(join(String(handle.data.dir), "pi-config", "models.json"), "utf8");
  expect(config).not.toContain("unrelated-private-credential"); expect(config).not.toContain('"other"');
  expect(JSON.stringify(handle)).not.toContain("existing-helper");
  expect(adapter.readUsage(handle)).toMatchObject({ input_tokens: 24, output_tokens: 8, total_tokens: 32, cached_input_tokens: 4, model: "yoda" });
});
it.skipIf(!supported)("resumes the exact Pi flow session with migrated artifact paths and rejects nested session aliases", async () => {
  const home = realpathSync(directory), legacy = join(home, ".agent-control"), canonical = join(home, ".machiya");
  mkdirSync(legacy, { mode: 0o700 });
  process.env.HOME = home; process.env.AGENT_CONTROL_HOME = legacy;
  const dbPath = join(legacy, "state.sqlite"), db = new Database(dbPath);
  try {
    db.exec("create table flow_instances(flow_instance_id text, run_id text); create table flow_step_instances(step_instance_id text, flow_instance_id text, agent_id text, input_json text)");
    db.prepare("insert into flow_instances values (?,?)").run("flow", "run-test");
    db.prepare("insert into flow_step_instances values (?,?,?,?)").run("review", "flow", "pi-test", JSON.stringify({
      output_artifacts: { answer: { path: join(canonical, "runs", "run-test", "review.txt") } }
    }));
  } finally { db.close(); }
  // Seed the durable session using the local fake Pi, then represent an
  // existing flow owner with the saved database and assignment paths.
  const adapter = new PiRpcAdapter(), first = await start("plan");
  expect((await terminal(first)).status).toBe("completed");
  const before = calls(first)[0];
  const owner = { ...first.data, job: { ...(first.data.job as object), flow_instance_id: "flow", db_path: dbPath } };
  relocatePhysicalHome(home, "migrate", () => {});
  const continued = await new PiRpcAdapter().start({ agent: { agent_id: "pi-test", run_id: "run-test", repo_dir: repository, backend_handle: owner } as any,
    model: "softec/yoda", prompt: "review", agentToken: "worker-identity", metadata: { sandbox: "workspace", flow_instance_id: "flow", flow_step_instance_id: "review" } });
  expect((await terminal(continued)).status).toBe("completed");
  const turns = calls(continued);
  expect(turns.map(turn => turn.prompt)).toEqual(["plan", "review"]);
  expect(turns[1].session).toBe(before.session);
  expect(turns[1].file).toBe(before.file.replace(legacy + "/", canonical + "/"));
  const path = join(String(first.data.dir), "state.json"), state = JSON.parse(readFileSync(path, "utf8"));
  const impostor = join(String(first.data.dir), "pi", "sessions", "alias.jsonl");
  symlinkSync(turns[1].file, impostor);
  writeFileSync(path, JSON.stringify({ ...state, session_file: impostor }));
  await adapter.sendMessage(continued, { message: "must not dispatch" });
  expect((await terminal(continued)).status).toBe("failed");
  expect(calls(continued)).toHaveLength(2);
});
it.skipIf(!supported)("does not confuse acceptance, agent_end or a zero exit with successful completion", async () => {
  const handle = await start("no-settled"); expect((await terminal(handle)).status).toBe("failed");
  const messages = await new PiRpcAdapter().readLatest(handle, { limit: 10 });
  expect(messages.at(-1)?.role).toBe("system");
});
it.skipIf(!supported)("treats provider failure as failure without leaking technical content into chat", async () => {
  const handle = await start("provider-failure"); expect((await terminal(handle)).status).toBe("failed");
  const messages = await new PiRpcAdapter().readLatest(handle, { limit: 10 });
  expect(messages.at(-1)?.text).toContain("could not complete");
  expect(JSON.stringify(messages)).not.toContain("Technical provider failure");
  expect(readFileSync(String(handle.data.logFile), "utf8")).toContain("Technical provider failure");
});
it.skipIf(!supported)("refuses a different effective provider before sending any prompt", async () => {
  process.env.PI_FIXTURE_WRONG_MODEL = "1";
  const handle = await start(); expect((await terminal(handle)).status).toBe("failed");
  expect(calls(handle)).toEqual([]);
});
it.skipIf(!supported)("interrupts one turn and drains queued continuations once on the same session", async () => {
  const handle = await start("slow"), adapter = new PiRpcAdapter();
  await until(() => calls(handle).length > 0);
  await adapter.sendMessage(handle, { message: "first followup" });
  await adapter.sendMessage(handle, { message: "second followup" });
  await adapter.interrupt(handle); expect((await terminal(handle)).status).toBe("completed");
  const turns = calls(handle);
  expect(turns.map(turn => turn.prompt)).toEqual(["slow", "first followup", "second followup"]);
  expect(new Set(turns.map(turn => turn.session)).size).toBe(1);
});
it.skipIf(!supported)("makes cancellation durable and prevents later delivery", async () => {
  const handle = await start("slow"), adapter = new PiRpcAdapter();
  await until(() => calls(handle).length > 0);
  await adapter.sendMessage(handle, { message: "must not run" });
  expect((await adapter.stop(handle, { mode: "kill" })).status).toBe("stopped");
  await expect(adapter.sendMessage(handle, { message: "after cancellation" })).rejects.toThrow("cancelled");
  expect(calls(handle)).toHaveLength(1);
});
it.skipIf(!supported)("rejects changes to the pinned provider snapshot", async () => {
  const handle = await start(); await terminal(handle);
  writeFileSync(join(String(handle.data.dir), "pi-config", "models.json"), '{}');
  await expect(new PiRpcAdapter().sendMessage(handle, { message: "no" })).rejects.toThrow("configuration changed");
});
it.skipIf(!supported)("does not restart a changed executable for continuation", async () => {
  const handle = await start(); await terminal(handle);
  writeFileSync(process.env.AGENT_CONTROL_PI_BIN!, "#!/usr/bin/env node\nprocess.exit(0);\n", { mode: 0o700 });
  await new PiRpcAdapter().sendMessage(handle, { message: "no replacement" });
  expect((await terminal(handle)).status).toBe("failed"); expect(calls(handle)).toHaveLength(1);
});
it.skipIf(!supported)("bounds shutdown after settling instead of waiting forever for EOF", async () => {
  process.env.PI_FIXTURE_IGNORE_EOF = "1";
  const handle = await start(); expect((await terminal(handle)).status).toBe("failed");
  expect(readFileSync(String(handle.data.logFile), "utf8")).toContain("did not exit after settling");
}, 10_000);
it.skipIf(!supported)("reports an externally terminated supervisor turn as failed", async () => {
  const handle = await start("slow"); await until(() => calls(handle).length > 0);
  const receipt = JSON.parse(readFileSync(join(String(handle.data.dir), "ready"), "utf8"));
  process.kill(receipt.pid, "SIGTERM");
  expect((await terminal(handle)).status).toBe("failed");
  const messages = await new PiRpcAdapter().readLatest(handle, { limit: 10 });
  expect(messages.at(-1)?.role).toBe("system");
});
it.skipIf(!supported)("enforces write isolation across the entire process and protects supervisor state", () => {
  const privateDirectory = join(directory, "runtime", "pi");
  mkdirSync(join(privateDirectory, "sessions"), { recursive: true }); mkdirSync(join(privateDirectory, "tmp"));
  const configuration = join(directory, "runtime", "pi-config"); mkdirSync(configuration);
  const targets = { workspace: join(repository, "allowed"), session: join(privateDirectory, "sessions", "allowed"),
    supervisor: join(directory, "runtime", "state.json"), outside: join(directory, "outside") };
  const program = `const fs=require('fs');const result={};for(const [name,path] of Object.entries(${JSON.stringify(targets)})){try{fs.writeFileSync(path,'test');result[name]=true;}catch{result[name]=false;}}console.log(JSON.stringify(result));`;
  for (const mode of ["read_only", "workspace"] as const) {
    const command = piSandboxCommand(process.execPath, ["-e", program], repository, privateDirectory, mode, configuration);
    const result = spawnSync(command.command, command.args, { encoding: "utf8" });
    expect(result.status).toBe(0); expect(JSON.parse(result.stdout)).toEqual({ workspace: mode === "workspace", session: true, supervisor: false, outside: false });
  }
});
it.skipIf(!supported)("allows Pi's read locks while keeping configuration files immutable", () => {
  const privateDirectory = join(directory, "runtime", "pi"), configuration = join(directory, "runtime", "pi-config");
  mkdirSync(join(privateDirectory, "sessions"), { recursive: true }); mkdirSync(join(privateDirectory, "tmp")); mkdirSync(configuration);
  for (const name of ["auth.json", "settings.json", "models.json", "mcp.json"]) writeFileSync(join(configuration, name), "{}");
  const operations = { "auth.json.lock": "lock", "settings.json.lock": "lock", "mcp.json.lock": "lock", "auth.json": "write", "settings.json": "write", "models.json": "write", "mcp.json": "write" };
  const program = `const fs=require('fs'),path=require('path'),result={};for(const [name,kind]of Object.entries(${JSON.stringify(operations)})){const file=path.join(${JSON.stringify(configuration)},name);try{if(kind==='lock'){fs.mkdirSync(file);fs.writeFileSync(path.join(file,'owner'),'fixture');fs.rmSync(file,{recursive:true});}else fs.writeFileSync(file,'changed');result[name]=true;}catch{result[name]=false;}}console.log(JSON.stringify(result));`;
  const command = piSandboxCommand(process.execPath, ["-e", program], repository, privateDirectory, "read_only", configuration);
  const result = spawnSync(command.command, command.args, { encoding: "utf8" });
  expect(result.status).toBe(0); expect(JSON.parse(result.stdout)).toEqual({ "auth.json.lock": true, "settings.json.lock": true, "mcp.json.lock": false, "auth.json": false, "settings.json": false, "models.json": false, "mcp.json": false });
});
it.skipIf(!supported)("rejects workspace roots that would make the supervisor or configuration writable", () => {
  const privateDirectory = join(directory, "runtime", "pi"), configuration = join(directory, "runtime", "pi-config");
  mkdirSync(join(privateDirectory, "sessions"), { recursive: true }); mkdirSync(join(privateDirectory, "tmp")); mkdirSync(configuration);
  expect(() => piSandboxCommand(process.execPath, [], directory, privateDirectory, "workspace", configuration)).toThrow("must not overlap");
  expect(() => piSandboxCommand(process.execPath, [], "/", privateDirectory, "workspace", configuration)).toThrow("must not overlap");
  // The daemon uses a temporary/custom control home, but the standard
  // operator control directory remains protected even when absent.
  expect(() => piSandboxCommand(process.execPath, [], homedir(), privateDirectory, "workspace", configuration)).toThrow("must not overlap");
});

it.skipIf(!supported)("denies operator secrets and sibling executions while reading its own resources", () => {
  const control = process.env.AGENT_CONTROL_HOME!, owner = join(control, "runs", "own", "agents", "worker", "pi-rpc"), privateDirectory = join(owner, "pi"), configuration = join(owner, "pi-config");
  mkdirSync(join(privateDirectory, "sessions"), { recursive: true }); mkdirSync(join(privateDirectory, "tmp")); mkdirSync(configuration);
  const sibling = join(control, "runs", "other", "agents", "worker", "state.json"); mkdirSync(join(control, "runs", "other", "agents", "worker"), { recursive: true });
  const targets = { operator: join(control, "mcp-headers.json"), supervisor: join(owner, "credential"), sibling,
    own: join(configuration, "models.json"), session: join(privateDirectory, "sessions", "own.jsonl"), source: join(repository, "source.txt") };
  for (const path of Object.values(targets)) writeFileSync(path, "fixture-private-value");
  const program = `const fs=require('fs'),result={};for(const [key,path]of Object.entries(${JSON.stringify(targets)})){try{fs.readFileSync(path);result[key]=true;}catch{result[key]=false;}}console.log(JSON.stringify(result));`;
  const command = piSandboxCommand(process.execPath, ["-e", program], repository, privateDirectory, "read_only", configuration);
  const result = spawnSync(command.command, command.args, { encoding: "utf8" });
  expect(result.status).toBe(0); expect(JSON.parse(result.stdout)).toEqual({ operator: false, supervisor: false, sibling: false, own: true, session: true, source: true });
});

it.skipIf(!supported)("scrubs host credentials while retaining only explicit selected-provider environment references", async () => {
  process.env.GH_TOKEN = "unrelated-gh-canary"; process.env.ANTHROPIC_API_KEY = "other-provider-canary";
  process.env.PI_SELECTED_PROVIDER_KEY = "selected-provider-canary";
  const path = join(process.env.PI_CODING_AGENT_DIR!, "models.json");
  const config = JSON.parse(readFileSync(path, "utf8")); config.providers.softec.apiKey = "$PI_SELECTED_PROVIDER_KEY";
  config.providers.softec.models[0].name = "GH_TOKEN"; config.providers.softec.models[0].description = "${ANTHROPIC_API_KEY}";
  config.providers.softec.models[1].headers = { Authorization: "$ANTHROPIC_API_KEY" };
  writeFileSync(path, JSON.stringify(config));
  const handle = await start(); await terminal(handle);
  const recorded = calls(handle)[0];
  expect(recorded.canary).toBeUndefined(); expect(recorded.otherKey).toBeUndefined(); expect(recorded.token).toBeUndefined();
  expect(recorded.selectedKey).toBe("selected-provider-canary");
  expect(JSON.stringify(handle)).not.toContain("selected-provider-canary");
});

it.skipIf(!supported)("preserves the selected builtin provider key without forwarding another provider's environment", async () => {
  process.env.OPENAI_API_KEY = "selected-openai-canary"; process.env.ANTHROPIC_API_KEY = "unrelated-anthropic-canary";
  const handle = await new PiRpcAdapter().start({ agent: { agent_id: "builtin", run_id: "run-test", repo_dir: repository } as any,
    model: "openai/fixture-model", prompt: "hello", metadata: { sandbox: "read_only" } });
  handles.push(handle); expect((await terminal(handle)).status).toBe("completed");
  expect(calls(handle)[0].openaiKey).toBe("selected-openai-canary"); expect(calls(handle)[0].otherKey).toBeUndefined();
  expect(JSON.stringify(handle)).not.toContain("selected-openai-canary");
});

it.skipIf(!supported)("heartbeats and cancels a blocked configured-resource preflight without starting a Pi prompt", async () => {
  const host = join(directory, "blocked-codex"), marker = join(directory, "host-pid");
  writeFileSync(host, `#!/usr/bin/env node
if(process.argv.includes('--version')){console.log('codex-cli 0.156.1');process.exit(0);}
require('fs').writeFileSync(${JSON.stringify(marker)},String(process.pid));
let buffer='';process.stdin.on('data',chunk=>{buffer+=chunk;const lines=buffer.split('\\n');buffer=lines.pop();for(const line of lines){const command=JSON.parse(line);if(command.method==='initialize')process.stdout.write(JSON.stringify({id:command.id,result:{}})+'\\n');}});
process.stdin.on('end',()=>process.exit(0));
`, { mode: 0o700 });
  const configured: CompiledAgentConfiguration = { snapshot_version: 1, harness: "pi", definition_id: "11111111-1111-4111-8111-111111111111", definition_name: "Preflight fixture", catalog_revision: "fixture", inherited_instructions: "", definition_instructions: "", developer_instructions: "", instructions_hash: "fixture", model: "yoda", model_provider: "softec", reasoning_effort: "off", executable: realpathSync(process.env.AGENT_CONTROL_PI_BIN!), executable_version: "fixture", repo_dir: realpathSync(repository),
    tool_host: { executable: realpathSync(host), version: "codex-cli 0.156.1", model: "host", provider: "openai", effort: "high" }, plugins: [], skills: [], mcp_servers: [], apps: [], app_server_overrides: [], inventory_revision: "fixture" };
  const handle = await new PiRpcAdapter().start({ agent: { agent_id: "blocked", run_id: "run-test", repo_dir: repository } as any, model: "softec/yoda", prompt: "must never be dispatched", agentToken: "own-worker", metadata: { configured_agent: configured, permission_db_path: join(directory, "state.sqlite"), sandbox: "read_only" } });
  handles.push(handle);
  await until(() => existsSync(marker));
  const before = (await new PiRpcAdapter().getStatus(handle)).updatedAt;
  await until(() => { const state = JSON.parse(readFileSync(join(String(handle.data.dir), "state.json"), "utf8")); return state.updated_at !== before; });
  await new PiRpcAdapter().stop(handle, { mode: "kill" });
  expect((await terminal(handle)).status).toBe("stopped"); expect(calls(handle)).toEqual([]);
  const pid = Number(readFileSync(marker, "utf8")); expect(() => process.kill(pid, 0)).toThrow();
});

it.skipIf(!supported)("rejects a selected model without isolated provider authentication before sending a prompt", async () => {
  process.env.PI_FIXTURE_NO_AUTH = "unavailable";
  const handle = await start(); expect((await terminal(handle)).status).toBe("failed");
  expect(calls(handle)).toEqual([]); expect(readFileSync(String(handle.data.logFile), "utf8")).toContain("isolated Pi environment");
});

it.skipIf(!supported)("rejects incompatible evidence operations before reusing an existing flow writer", async () => {
  const handle = await start(); expect((await terminal(handle)).status).toBe("completed");
  const owner = { ...handle.data, job: { ...(handle.data.job as object), flow_instance_id: "assigned-flow", db_path: "unused-by-rejected-phase" } };
  const before = readFileSync(join(String(handle.data.dir), "events.jsonl"), "utf8");
  await expect(new PiRpcAdapter().start({ agent: { agent_id: "pi-test", run_id: "run-test", repo_dir: repository, backend_handle: owner } as any,
    model: "softec/yoda", prompt: "must not be queued", metadata: { flow_instance_id: "assigned-flow", flow_step_instance_id: "next-step", flow_evidence_operations: ["validation_run"] } })).rejects.toThrow(/unsupported evidence operations: validation_run/);
  expect(readFileSync(join(String(handle.data.dir), "events.jsonl"), "utf8")).toBe(before); expect(calls(handle)).toHaveLength(1);
});
