import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect } from "vitest";
import { openChamberProjects } from "../src/tools/openchamber-projects.js";
import { ControllerError } from "../src/core/errors.js";

function id(path: string) {
  return `path_${Buffer.from(path).toString("base64url")}`;
}

function settings(projects: Record<string, unknown>[], projectMembershipRevision = 4) {
  return {
    projects,
    activeProjectId: "private-active-project",
    projectMembershipRevision,
    privateSetting: "not exposed"
  };
}

function fakeFetch(initial: ReturnType<typeof settings>, update: (settings: ReturnType<typeof settings>, payload: any) => void) {
  let current = structuredClone(initial);
  const writes: unknown[] = [];
  const send = (async (_input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "PUT") {
      const payload = JSON.parse(String(init.body));
      writes.push(payload);
      update(current, payload);
      return new Response(null, { status: 200 });
    }
    return new Response(JSON.stringify(current), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { send, writes };
}

test("updates only one record's visible label and reports concurrent membership changes", async () => {
  const project = { id: id("/work/one"), path: "/work/one", label: "Old", labelSource: "derived",
    color: "blue", membershipVersion: 2, privateField: "preserve" };
  const other = { id: id("/work/two"), path: "/work/two", label: "Other", membershipVersion: 1 };
  const { send, writes } = fakeFetch(settings([project, other]), (current, payload) => {
    current.projects[0] = payload.projects[0];
    current.projectMembershipRevision++;
  });

  const result = await openChamberProjects({ action: "update", id: project.id, label: "New" }, { fetch: send });

  expect(writes).toEqual([{ projects: [{ ...project, label: "New", labelSource: "manual" }] }]);
  expect(result).toMatchObject({
    applied: true,
    concurrent_changes: true,
    project: { id: project.id, path: "/work/one", label: "New", labelSource: "manual", color: "blue" },
    project_membership_revision: 5
  });
  expect(JSON.stringify(result)).not.toMatch(/privateField|private-active-project|not exposed/);
});

test("accepts a confirmed update when the membership revision is unchanged", async () => {
  const project = { id: id("/work/one"), path: "/work/one", label: "Old", membershipVersion: 1 };
  const { send } = fakeFetch(settings([project]), (current, payload) => {
    current.projects[0] = payload.projects[0];
  });

  const result = await openChamberProjects({ action: "update", id: project.id, label: "New" }, { fetch: send });

  expect(result).toMatchObject({
    applied: true,
    concurrent_changes: false,
    project: { id: project.id, label: "New", labelSource: "manual" },
    project_membership_revision: 4
  });
});

test("creates only the new registration with its canonical id and membership revision", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "machiya-projects-")));
  try {
    const directory = join(root, "existing");
    mkdirSync(directory);
    const projectId = id(directory);
    const { send, writes } = fakeFetch(settings([]), (current, payload) => {
      current.projects.push({ ...payload.projects[0], membershipVersion: 1 });
    });

    const result = await openChamberProjects({ action: "create", path: directory, label: "Existing" }, { fetch: send });

    expect(writes).toEqual([{
      projects: [{ id: projectId, path: directory, label: "Existing", labelSource: "manual" }],
      projectAdditions: { [projectId]: 4 }
    }]);
    expect(result).toMatchObject({
      applied: true,
      concurrent_changes: false,
      project: { id: projectId, path: directory, label: "Existing" },
      project_membership_revision: 4
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("removes a registration without deleting its directory or contents", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "machiya-projects-")));
  try {
    const file = join(root, "keep.txt");
    writeFileSync(file, "keep");
    const project = { id: id(root), path: root };
    const { send, writes } = fakeFetch(settings([project]), (current, payload) => {
      expect(payload).toEqual({ projectRemovals: { [project.id]: 0 } });
      current.projects = [];
      current.projectMembershipRevision++;
    });

    const result = await openChamberProjects({ action: "delete", id: project.id }, { fetch: send });

    expect(writes).toHaveLength(1);
    expect(result).toMatchObject({ applied: true, concurrent_changes: false, removed_project_id: project.id });
    expect(existsSync(file)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects an acknowledged update when the follow-up read does not confirm it", async () => {
  const project = { id: id("/work/one"), path: "/work/one", label: "Old", membershipVersion: 1 };
  const { send } = fakeFetch(settings([project]), () => {});

  await expect(openChamberProjects({ action: "update", id: project.id, label: "New" }, { fetch: send }))
    .rejects.toMatchObject({ reason: "conflict" } satisfies Partial<ControllerError>);
});

test("rejects a write unless the harness exposes the compatible membership contract", async () => {
  const send = (async () => new Response(JSON.stringify({ projects: [] }), { status: 200 })) as typeof fetch;

  await expect(openChamberProjects({ action: "delete", id: id("/work/one") }, { fetch: send }))
    .rejects.toMatchObject({ reason: "unsupported_operation" } satisfies Partial<ControllerError>);
});

test("limits calls to local settings, disallows redirects and reports an unsupported API without leaking its body", async () => {
  const send = (async (url: string | URL | Request, options?: RequestInit) => {
    expect(new URL(String(url)).hostname).toBe("localhost");
    expect(options?.redirect).toBe("error");
    expect(options?.method).toBe("GET");
    return new Response("private settings", { status: 404 });
  }) as typeof fetch;
  await expect(openChamberProjects({ action: "list" }, { fetch: send })).rejects.toMatchObject({
    reason: "unsupported_operation", details: { status: 404 }, message: expect.not.stringContaining("private settings")
  });
});

test("unknown registrations cannot initiate a write", async () => {
  const { send, writes } = fakeFetch(settings([]), () => {});
  await expect(openChamberProjects({ action: "delete", id: id("/unknown") }, { fetch: send }))
    .rejects.toMatchObject({ reason: "validation" });
  expect(writes).toHaveLength(0);
});
