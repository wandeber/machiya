import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { spawnDetachedSupervisor } from "../src/core/detached-supervisor.js";

const roots: string[] = [];
afterEach(() => { roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })); });

it("repairs a refreshed plugin before starting a detached supervisor in its durable directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "ac-detached-supervisor-"));
  roots.push(root);
  const pkg = join(root, "plugin"), cwd = join(root, "worker");
  mkdirSync(join(pkg, "runtime"), { recursive: true });
  mkdirSync(cwd);
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ dependencies: { zod: "fixture" } }));
  const dependency = join(pkg, "node_modules", "zod", "package.json");
  writeFileSync(join(pkg, "runtime", "bootstrap.mjs"), `
    import { mkdirSync, writeFileSync } from "node:fs";
    import { dirname } from "node:path";
    const dependency = ${JSON.stringify(dependency)};
    if (process.env.AGENT_CONTROL_TOKEN) throw Error("Worker credential leaked into bootstrap");
    mkdirSync(dirname(dependency), { recursive: true });
    writeFileSync(dependency, "{}");
    process.stdout.write("fixture-binding");
  `);
  const runner = join(pkg, "runner.mjs");
  writeFileSync(runner, `
    import { existsSync, writeFileSync } from "node:fs";
    if (!existsSync(${JSON.stringify(dependency)})) throw Error("Dependencies missing");
    writeFileSync("ready.json", JSON.stringify({ cwd: process.cwd(), binding: process.env.AGENT_CONTROL_SQLITE_BINDING, credential: process.env.AGENT_CONTROL_TOKEN }));
  `);
  await spawnDetachedSupervisor(runner, [], { cwd, env: { ...process.env, AGENT_CONTROL_TOKEN: "fixture-credential" }, logFile: join(cwd, "supervisor.log") }, pkg);
  const ready = join(cwd, "ready.json");
  for (let i = 0; i < 50 && !existsSync(ready); i++) await new Promise(resolve => setTimeout(resolve, 50));
  expect(JSON.parse(readFileSync(ready, "utf8"))).toEqual({ cwd: realpathSync(cwd), binding: "fixture-binding", credential: "fixture-credential" });
});
