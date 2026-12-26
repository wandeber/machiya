import { z } from "zod";
import type { ChatService } from "./activity/chat.js";
import type { ActivityMonitor } from "./activity/monitor.js";
import type { ActivityItem } from "./activity/types.js";
import { activityConversationId } from "./activity/presence.js";
import type { GroupService } from "./groups.js";
import type { OfficeConsoleTarget } from "./office-console-protocol.js";

const reference = z.string().trim().min(1).max(256);
export const officeDestinationSchema = z.discriminatedUnion("view", [
  z.object({ view: z.literal("building"), company: reference.optional() }).strict(),
  z.object({ view: z.literal("department"), company: reference.optional(), department: reference }).strict(),
  z.object({ view: z.literal("agent_chat"), company: reference.optional(), agent: reference }).strict(),
  z.object({ view: z.literal("company_chat"), company: reference.optional() }).strict()
]);
export type OfficeDestination = z.infer<typeof officeDestinationSchema>;

type Candidate = { id: string; name: string; company?: string; project?: string; harness?: string };
type Failure = { status: "not_found" | "ambiguous_destination"; message: string; candidates?: Candidate[] };
type Services = { offices: GroupService; activity: ActivityMonitor; chat: ChatService };

const general = "company";
const normalized = (name: string) => name.normalize("NFC").toLowerCase();

/** Match the console's explicit room, assigned seat, run and parent precedence.
 * A repository can belong to more than one company. Never infer a seat from its path. */
export function conversationOffices(items: ActivityItem[], offices: GroupService) {
  const index = new Map(items.map(item => [item.id, item]));
  const membership = offices.conversationLocations();
  const companies = new Map(offices.list().companies.map(company => [company.id, company]));
  return (item: ActivityItem) => {
    const visited = new Set<string>();
    for (let cursor: ActivityItem | undefined = item; cursor && !visited.has(cursor.id); cursor = index.get(cursor.parentId ?? "")) {
      visited.add(cursor.id);
      const location = cursor.location ?? membership.agents.get(cursor.agentId ?? "") ?? membership.runs.get(cursor.runId ?? "");
      if (!location) continue;
      const company = companies.get(location.companyId);
      if (!company) continue;
      const department = company.departments.find(d => d.id === location.departmentId);
      return { companyId: company.id, company: company.name, departmentId: department?.id, department: department?.name };
    }
    return { companyId: general, company: "General" };
  };
}

function matches<T extends Candidate>(items: T[], ref: string, extraId?: (item: T) => string | undefined) {
  const exact = items.filter(item => item.id === ref || extraId?.(item) === ref);
  return exact.length ? exact : items.filter(item => normalized(item.name) === normalized(ref));
}

function failed(kind: string, candidates: Candidate[]): Failure {
  if (!candidates.length) return { status: "not_found", message: `No ${kind} matched. Check its exact name or ID.` };
  return {
    status: "ambiguous_destination",
    message: `Several ${kind} destinations matched. Select an exact ID or narrow the company.`,
    candidates: candidates.slice(0, 20).map(({ id, name, company, project, harness }) => ({ id, name, company, project, harness }))
  };
}

export async function resolveOfficeDestination(input: OfficeDestination, { offices, activity, chat }: Services): Promise<{ target: OfficeConsoleTarget } | Failure> {
  const { companies } = offices.list();
  const known = companies.map(company => ({ ...company, project: company.repo }));
  const choices = [...known, { id: general, name: "General", departments: [] }];
  const companyMatches = input.company ? matches(choices, input.company) : [];
  if (input.company && companyMatches.length !== 1) return failed("company", companyMatches);
  const companyId = companyMatches[0]?.id;
  if (input.view === "building" || input.view === "company_chat") return { target: { view: input.view, companyId } };
  if (input.view === "department") {
    const departments = known.filter(company => !companyId || company.id === companyId).flatMap(company =>
      company.departments.map(department => ({ id: department.id, name: department.name, companyId: company.id, company: company.name, project: company.project })));
    const found = matches(departments, input.department);
    if (found.length !== 1) return failed("department", found);
    return { target: { view: "department", companyId: found[0].companyId, departmentId: found[0].id } };
  }

  const { items } = chat.locate(await activity.snapshot());
  const workspace = conversationOffices(items, offices);
  const candidates = items.map(item => ({
    id: activityConversationId(item), nativeId: item.id, name: item.name, ...workspace(item), project: item.project, harness: item.source,
    agentId: item.agentId
  })).filter(item => !companyId || item.companyId === companyId);
  const lookup = candidates.filter(item => item.agentId === input.agent);
  const found = lookup.length ? lookup : matches(candidates, input.agent, item => item.nativeId);
  if (found.length !== 1) return failed("agent conversation", found);
  return { target: { view: "agent_chat", companyId: found[0].companyId, conversationId: found[0].id } };
}
