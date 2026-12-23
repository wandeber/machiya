import { accessSync, constants, existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ControllerError } from "../core/errors.js";
import { defaultControlHome } from "../core/paths.js";
import { containsPath } from "../core/portable-resources.js";
import { installationHomes } from "../core/machiya-identity.js";
/** Pi has no native permission boundary. Sandbox the entire process tree. */
export function requirePiSandbox() {
    if (process.platform !== "darwin") {
        throw new ControllerError("Managed Pi currently requires the macOS process sandbox.", "unsupported_operation");
    }
    const command = "/usr/bin/sandbox-exec";
    try {
        accessSync(command, constants.X_OK);
    }
    catch {
        throw new ControllerError("The macOS process sandbox is unavailable; Pi was not started.", "unsupported_operation");
    }
    return command;
}
export function piSandboxCommand(executable, args, cwd, privateDirectory, sandbox, configurationDirectory, artifacts = {}) {
    const command = requirePiSandbox();
    const quote = (value) => JSON.stringify(value);
    const writable = [join(privateDirectory, "sessions"), join(privateDirectory, "tmp")].map(path => realpathSync(path));
    const configurationRoot = realpathSync(configurationDirectory);
    // Pi locks credential/settings reads even when configuration is immutable.
    // The lock is mutable, while provider/settings/auth snapshots stay read-only.
    writable.push(...["auth.json.lock", "settings.json.lock"].map(name => join(configurationRoot, name)));
    const protectedRoots = [...new Set([defaultControlHome(), ...Object.values(installationHomes()), dirname(privateDirectory)]
            .map(path => existsSync(path) ? realpathSync(path) : resolve(path)))];
    if (sandbox === "workspace") {
        const workspace = realpathSync(cwd), supervisor = realpathSync(dirname(privateDirectory));
        if (containsPath(workspace, supervisor) || containsPath(supervisor, workspace) || protectedRoots.some(root => containsPath(workspace, root) || containsPath(root, workspace))) {
            throw new ControllerError("Pi workspace access must not overlap its supervisor's control directory.", "unsupported_operation");
        }
        writable.push(workspace);
    }
    const readable = [realpathSync(privateDirectory), configurationRoot];
    const canonicalArtifact = (path) => {
        const canonical = existsSync(path) ? realpathSync(path) : join(realpathSync(dirname(path)), path.slice(dirname(path).length + 1));
        const ownedRun = realpathSync(resolve(privateDirectory, "../../../.."));
        if (protectedRoots.some(root => containsPath(root, canonical)) && (!containsPath(ownedRun, canonical) || containsPath(join(ownedRun, "agents"), canonical))) {
            throw new ControllerError("Pi artifact access cannot expose the Agent Control control plane.", "unsupported_operation");
        }
        return canonical;
    };
    const readArtifacts = (artifacts.read ?? []).map(canonicalArtifact), writeArtifacts = (artifacts.write ?? []).map(canonicalArtifact);
    const operatorFiles = [join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json"),
        join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "config.toml"),
        join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "auth.json")];
    const policy = [
        "(version 1)", "(allow default)", "(deny file-write*)",
        // A model's bash/read tools cannot borrow the operator's credentials or
        // another worker's runtime. The broker remains outside this process tree.
        `(deny file-read* ${protectedRoots.map(path => `(subpath ${quote(path)})`).join(" ")})`,
        `(deny file-read* ${operatorFiles.map(path => `(literal ${quote(path)})`).join(" ")})`,
        ...readable.map(path => `(allow file-read* (subpath ${quote(path)}))`),
        ...[...readArtifacts, ...writeArtifacts].map(path => `(allow file-read* (literal ${quote(path)}))`),
        ...["mcp.log", "mcp.log.1"].map(name => `(allow file-write* (literal ${quote(join(configurationRoot, name))}))`),
        ...writable.map(path => `(allow file-write* (subpath ${quote(path)}))`),
        ...writeArtifacts.map(path => `(allow file-write* (literal ${quote(path)}))`),
        '(allow file-write-data (literal "/dev/null"))'
    ].join("\n");
    return { command, args: ["-p", policy, executable, ...args] };
}
