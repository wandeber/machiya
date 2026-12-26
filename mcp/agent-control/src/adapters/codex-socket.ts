import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { pathToFileURL } from "node:url";

export function defaultCodexControlSocket(home = process.env.CODEX_HOME ?? join(homedir(), ".codex")): string {
  return join(home, "app-server-control", "app-server-control.sock");
}

/** An explicit socket URL never asks Agent Control to start the daemon. */
export function existingCodexControlUrl(path = defaultCodexControlSocket()): string {
  return process.platform === "win32" ? pathToFileURL(path).href.replace(/^file:/, "unix:") : `unix://${path}`;
}

// Localhost can be a tunnel or another Codex home. Only the service's own
// socket has an implicit relationship with its on-disk conversation index.
export function separateCodexEndpoint(endpoint: unknown) {
  return Boolean(endpoint && endpoint !== "unix://" && endpoint !== existingCodexControlUrl());
}

export function remoteSession(data: Record<string, unknown>) {
  return Boolean(data.remote_session || separateCodexEndpoint(data.app_server_url));
}

/** Node's Windows IPC transport uses named pipes. Codex's own proxy speaks AF_UNIX. */
export function createCodexSocketProxy(executable: string, socketPath: string): Duplex {
  const child = spawn(executable, ["app-server", "proxy", "--sock", socketPath], {
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true
  });
  const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
  child.once("error", error => stream.destroy(error));
  stream.once("close", () => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  return stream;
}
