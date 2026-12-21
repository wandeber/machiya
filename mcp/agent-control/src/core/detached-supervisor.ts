import { execFile, spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const executeFile = promisify(execFile);
const packageRoot = fileURLToPath(new URL("../../", import.meta.url));

interface SupervisorOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  logFile: string;
}

/** A marketplace refresh can replace the plugin while the MCP service remains alive. */
export async function spawnDetachedSupervisor(runner: string, args: string[], options: SupervisorOptions, root = packageRoot) {
  let env = options.env;
  const bootstrap = join(root, "runtime", "bootstrap.mjs");
  if (existsSync(bootstrap)) {
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const missing = Object.keys(manifest.dependencies ?? {}).some(name =>
      !existsSync(join(root, "node_modules", name, "package.json")));
    if (missing) {
      const bootstrapEnv = { ...env };
      delete bootstrapEnv.AGENT_CONTROL_ADMIN_KEY;
      delete bootstrapEnv.AGENT_CONTROL_TOKEN;
      const { stdout } = await executeFile(process.execPath, [bootstrap], { cwd: options.cwd, env: bootstrapEnv });
      env = { ...env, AGENT_CONTROL_SQLITE_BINDING: stdout.trim() };
    }
  }

  // The parent could still have its working directory in a removed plugin cache.
  const stderr = openSync(options.logFile, "a", 0o600);
  try {
    const child = spawn(process.execPath, [runner, ...args], {
      cwd: options.cwd, env, detached: true, stdio: ["ignore", "ignore", stderr], windowsHide: true
    });
    await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
    child.unref();
  } finally { closeSync(stderr); }
}
