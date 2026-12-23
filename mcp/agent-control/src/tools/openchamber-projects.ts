import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { ControllerError } from "../core/errors.js";

type JsonObject = Record<string, unknown>;
interface Project extends JsonObject {
  id: string;
  path: string;
  label?: string;
  labelSource?: string;
  color?: string;
  membershipVersion?: number;
}
interface Settings extends JsonObject {
  projects: Project[];
  projectMembershipRevision: number;
}
type Fetch = typeof fetch;

const endpoint = () => {
  const port = Number(process.env.AGENT_CONTROL_OPENCHAMBER_PORT ?? 57123);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ControllerError("The configured OpenChamber port is invalid.", "validation");
  }
  return `http://localhost:${port}/api/config/settings`;
};

async function request(method: "GET" | "PUT", body?: unknown, send: Fetch = fetch): Promise<unknown> {
  const url = endpoint();
  let response: Response;
  try {
    response = await send(url, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    });
  } catch {
    throw new ControllerError("OpenChamber project settings could not be reached on localhost.", "backend_unavailable");
  }
  if (!response.ok || method === "PUT") {
    await response.body?.cancel().catch(() => undefined);
    if (response.ok) return;
    const reason = [404, 405, 501].includes(response.status) ? "unsupported_operation"
      : [401, 403].includes(response.status) ? "auth_required" : "backend_unavailable";
    throw new ControllerError("OpenChamber rejected the project settings request.", reason, { status: response.status });
  }
  try {
    return await response.json();
  } catch {
    throw new ControllerError("OpenChamber returned invalid project settings.", "unsupported_operation");
  }
}

function settings(value: unknown): Settings {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ControllerError("OpenChamber returned an incompatible project settings contract.", "unsupported_operation");
  }
  const candidate = value as JsonObject;
  if (!Array.isArray(candidate.projects) || !Number.isSafeInteger(candidate.projectMembershipRevision) ||
      Number(candidate.projectMembershipRevision) < 0) {
    throw new ControllerError("OpenChamber returned an incompatible project settings contract.", "unsupported_operation");
  }
  const projects = candidate.projects as unknown[];
  if (projects.some(project => !project || typeof project !== "object" || Array.isArray(project))) {
    throw new ControllerError("OpenChamber returned an incompatible project settings contract.", "unsupported_operation");
  }
  const records = projects as Project[];
  const ids = new Set<string>();
  const paths = new Set<string>();
  for (const project of records) {
    if (typeof project.id !== "string" || !/^path_[A-Za-z0-9_-]+$/.test(project.id) ||
        typeof project.path !== "string" || !isAbsolute(project.path) || ids.has(project.id) || paths.has(canonicalDirectory(project.path)) ||
        (project.membershipVersion !== undefined &&
          (!Number.isSafeInteger(project.membershipVersion) || project.membershipVersion < 0 || project.membershipVersion > Number(candidate.projectMembershipRevision))) ||
        (project.label !== undefined && typeof project.label !== "string") ||
        (project.labelSource !== undefined && typeof project.labelSource !== "string") ||
        (project.color !== undefined && typeof project.color !== "string")) {
      throw new ControllerError("OpenChamber returned an incompatible project settings contract.", "unsupported_operation");
    }
    ids.add(project.id);
    paths.add(canonicalDirectory(project.path));
  }
  return candidate as Settings;
}

function writable(value: Settings): Settings {
  if (value.projects.some(project => project.id !== projectId(canonicalDirectory(project.path)))) {
    throw new ControllerError("OpenChamber does not expose the required canonical project membership contract.", "unsupported_operation");
  }
  return value;
}

async function read(send: Fetch): Promise<Settings> {
  return settings(await request("GET", undefined, send));
}

function publicProject(project: Project) {
  return {
    id: project.id,
    path: project.path,
    ...(project.label === undefined ? {} : { label: project.label }),
    ...(project.labelSource === undefined ? {} : { labelSource: project.labelSource }),
    ...(project.color === undefined ? {} : { color: project.color }),
    ...(project.membershipVersion === undefined ? {} : { membershipVersion: project.membershipVersion })
  };
}

function canonicalDirectory(value: string): string {
  const normalized = value.replaceAll("\\", "/").replace(/\/+$/, "");
  return normalized || "/";
}

function projectId(path: string) {
  return `path_${Buffer.from(path).toString("base64url")}`;
}

function state(project: Project, excluded: string[] = []) {
  return JSON.stringify(Object.fromEntries(Object.entries(project)
    .filter(([key]) => !excluded.includes(key)).sort(([left], [right]) => left.localeCompare(right))));
}

function unrelatedChanged(before: Settings, after: Settings, targetId: string) {
  const previous = new Map(before.projects.filter(project => project.id !== targetId).map(project => [project.id, state(project)]));
  const current = after.projects.filter(project => project.id !== targetId);
  return current.length !== previous.size || current.some(project => previous.get(project.id) !== state(project));
}

function concurrentRevisionChange(before: Settings, after: Settings, removal: boolean) {
  const change = after.projectMembershipRevision - before.projectMembershipRevision;
  if (change < 0 || (removal && change === 0)) {
    throw new ControllerError("OpenChamber did not confirm the project membership change.", "conflict");
  }
  return change > (removal ? 1 : 0);
}

export async function openChamberProjects(input: Record<string, unknown>, options: { fetch?: Fetch } = {}) {
  const send = options.fetch ?? fetch;
  if (input.action === "list") {
    const current = await read(send);
    return { projects: current.projects.map(publicProject), project_membership_revision: current.projectMembershipRevision };
  }

  const before = writable(await read(send));
  if (input.action === "create") {
    const requested = input.path;
    if (typeof requested !== "string" || !isAbsolute(requested)) {
      throw new ControllerError("path must be an existing absolute directory.", "validation");
    }
    let directory: string;
    try {
      directory = await realpath(requested);
      if (!(await stat(directory)).isDirectory()) throw new Error("not a directory");
    } catch {
      throw new ControllerError("path must be an existing absolute directory.", "validation");
    }
    const id = projectId(canonicalDirectory(directory));
    if (before.projects.some(project => project.id === id || canonicalDirectory(project.path) === canonicalDirectory(directory))) {
      throw new ControllerError("OpenChamber already has a project registered for that directory.", "conflict");
    }
    const project: Project = {
      id,
      path: directory,
      ...(typeof input.label === "string" ? { label: input.label, labelSource: "manual" } : {})
    };
    await request("PUT", {
      projects: [project],
      projectAdditions: { [id]: before.projectMembershipRevision }
    }, send);
    const after = await read(send);
    const saved = after.projects.find(project => project.id === id);
    if (!saved || canonicalDirectory(saved.path) !== canonicalDirectory(directory) || (project.label !== undefined &&
        (saved.label !== project.label || saved.labelSource !== "manual"))) {
      throw new ControllerError("OpenChamber did not confirm the project registration.", "conflict");
    }
    return {
      applied: true,
      concurrent_changes: concurrentRevisionChange(before, after, false) || unrelatedChanged(before, after, id),
      project: publicProject(saved),
      project_membership_revision: after.projectMembershipRevision
    };
  }

  const id = input.id;
  if (typeof id !== "string" || !id) throw new ControllerError("id must be an OpenChamber project id.", "validation");
  const previous = before.projects.find(project => project.id === id);
  if (!previous) throw new ControllerError("No OpenChamber project has that exact id.", "validation");

  if (input.action === "update") {
    const changed = { ...previous, label: input.label, labelSource: "manual" };
    await request("PUT", { projects: [changed] }, send);
    const after = await read(send);
    const saved = after.projects.find(project => project.id === id);
    if (!saved || saved.label !== input.label || saved.labelSource !== "manual" ||
        state(saved, ["label", "labelSource", "membershipVersion"]) !== state(previous, ["label", "labelSource", "membershipVersion"])) {
      throw new ControllerError("OpenChamber did not confirm the project update.", "conflict");
    }
    return {
      applied: true,
      concurrent_changes: concurrentRevisionChange(before, after, false) || unrelatedChanged(before, after, id),
      project: publicProject(saved),
      project_membership_revision: after.projectMembershipRevision
    };
  }

  if (input.action === "delete") {
    await request("PUT", { projectRemovals: { [id]: previous.membershipVersion ?? 0 } }, send);
    const after = await read(send);
    if (after.projects.some(project => project.id === id)) {
      throw new ControllerError("OpenChamber did not confirm removal of the project registration.", "conflict");
    }
    return {
      applied: true,
      concurrent_changes: concurrentRevisionChange(before, after, true) || unrelatedChanged(before, after, id),
      removed_project_id: id,
      project_membership_revision: after.projectMembershipRevision
    };
  }

  throw new ControllerError("Unsupported OpenChamber project operation.", "unsupported_operation");
}
