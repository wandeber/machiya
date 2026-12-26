import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { credentialIdentityPath } from "./core/machiya-identity.js";
import { defaultControlHome } from "./core/paths.js";

export const SERVICE_PORT = 17662;
export const hasServiceConfig = () => existsSync(join(defaultControlHome(), "mcp-service.json"));

/** Match the selected database through a verified legacy installation alias.
 * The transport bearer authenticates the user independently of this check. */
export function stateFingerprint(filename: string) {
  const identity = filename === ":memory:" ? filename : credentialIdentityPath(resolve(filename));
  return createHash("sha256").update(identity).digest("hex");
}

export function readServiceConfig(): { port: number; token: string } {
  const value = JSON.parse(readFileSync(join(defaultControlHome(), "mcp-service.json"), "utf8"));
  if (!Number.isInteger(value.port) || value.port < 1 || value.port > 65535 || !/^[a-f0-9]{64}$/.test(value.token)) {
    throw new Error("Invalid local MCP service configuration; run the packaged service installer.");
  }
  return { port: value.port, token: value.token };
}
