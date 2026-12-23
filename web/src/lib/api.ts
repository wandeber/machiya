"use client";

import { getPreference, setPreference } from "./machiya-storage";

import { AgentDetailReader } from "./agent-detail-reader";
import type { NativeQuestionGroup } from "./activity";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  applyMcpConsoleToolResult,
  getCachedMcpConsoleState,
  getMcpAppClient,
  shouldTryMcpApp,
  subscribeMcpConsoleState
} from "./mcp-app";
import { SerialRefreshCoordinator } from "./refresh-coordinator";
import { snapshotStreamIsLoading } from "./snapshot-stream-state";
import { combineRunSnapshots } from "./run-snapshots";
import type { AgentLogTail, AgentMessage, DashboardSnapshot, UserQuestionRequest, UserQuestionAnswers, PermissionRequest, AgentAccessSnapshot, AccessPolicy, SocketPayload } from "./types";
import { agentLogQueryKey, agentMessagesQueryKey } from "./workspace-refresh-policy";
import type {
  AgentCatalogResult,
  AgentDefinitionConfigureInput,
  AgentDefinitionConfigureResult,
  AgentDefinitionDeleteResult,
  AgentDefinitionGetResult,
  AgentDefinitionInventoryResult
} from "./agent-definitions";
import type { AgentDefinitionLaunchInput, AgentDefinitionLaunchResult } from "./agent-definitions";
import { AgentDefinitionApiError } from "./agent-definitions";

export type ConnectionState = "connecting" | "live" | "offline";

// Console lifecycle commands are delivered through the same serialized
// snapshot path as live state. Keeping the last id here lets the next app-only
// read acknowledge a command without requiring a second UI-capable tool call.
let lastMcpConsoleCommandId: string | null = null;

export function controlApiBase(): string {
  const configured = process.env.NEXT_PUBLIC_MACHIYA_API_BASE ?? process.env.NEXT_PUBLIC_AGENT_CONTROL_API_BASE;
  if (configured) {
    return configured.replace(/\/+$/, "");
  }
  if (typeof window === "undefined") {
    return "http://localhost:3767";
  }
  const runtime = runtimeApiConfig();
  if (runtime.apiBase) {
    return runtime.apiBase;
  }
  return `${window.location.protocol}//${window.location.hostname}:${runtime.apiPort}`;
}

export function controlWsUrl(): string {
  const configured = process.env.NEXT_PUBLIC_MACHIYA_WS_URL ?? process.env.NEXT_PUBLIC_AGENT_CONTROL_WS_URL;
  if (configured) {
    return configured;
  }
  if (typeof window === "undefined") {
    return "ws://localhost:3767/ws/control";
  }
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const runtime = runtimeApiConfig();
  if (runtime.wsUrl) {
    return runtime.wsUrl;
  }
  if (runtime.apiBase) {
    const base = new URL(runtime.apiBase);
    return `${base.protocol === "https:" ? "wss:" : "ws:"}//${base.host}/ws/control`;
  }
  return `${protocol}//${window.location.hostname}:${runtime.apiPort}/ws/control`;
}

function runtimeApiConfig(): { apiBase: string | null; apiPort: number; wsUrl: string | null } {
  const params = new URLSearchParams(window.location.search);
  const explicitApiBase = normalizeBase(params.get("apiBase"));
  const explicitWsUrl = normalizeBase(params.get("wsUrl"));
  const apiPortParam = params.get("apiPort");
  const apiBase = explicitApiBase ?? (apiPortParam ? null : normalizeBase(getPreference(window.localStorage, "machiya:api-base")));
  const wsUrl = explicitWsUrl ?? (apiPortParam ? null : normalizeBase(getPreference(window.localStorage, "machiya:ws-url")));
  if (explicitApiBase) {
    setPreference(window.localStorage, "machiya:api-base", explicitApiBase);
  }
  if (explicitWsUrl) {
    setPreference(window.localStorage, "machiya:ws-url", explicitWsUrl);
  }
  if (apiPortParam && /^\d+$/.test(apiPortParam)) {
    setPreference(window.localStorage, "machiya:api-port", apiPortParam);
  }
  const storedPort = getPreference(window.localStorage, "machiya:api-port");
  const configuredPort = apiPortParam ?? storedPort;
  const parsedConfigured = configuredPort ? Number.parseInt(configuredPort, 10) : Number.NaN;
  const webPort = Number.parseInt(window.location.port, 10);
  const apiPort =
    Number.isFinite(parsedConfigured) && parsedConfigured > 0
      ? parsedConfigured
      : Number.isFinite(webPort) && webPort > 0
        ? webPort + 1
        : 3767;
  return { apiBase, apiPort, wsUrl };
}

function normalizeBase(value: string | null): string | null {
  if (!value) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.replace(/\/+$/, "") : null;
}

export async function fetchSnapshot(runId?: string | null): Promise<DashboardSnapshot> {
  const client = await getMcpAppClient();
  if (client) {
    const acknowledgedCommandId = lastMcpConsoleCommandId;
    const result = await client.callTool<{
      snapshot: DashboardSnapshot;
      console?: { action?: "reuse" | "close"; command_id?: string };
    }>("agent_control_console_snapshot", {
      ...(runId ? { run_id: runId } : {}),
      ...(acknowledgedCommandId ? { command_id: acknowledgedCommandId } : {})
    });
    if (acknowledgedCommandId && result.console?.command_id !== acknowledgedCommandId) {
      lastMcpConsoleCommandId = null;
    }
    if (result.console?.action && result.console.command_id) {
      lastMcpConsoleCommandId = result.console.command_id;
      applyMcpConsoleToolResult(result as unknown as Record<string, unknown>);
    }
    return result.snapshot;
  }

  if (shouldTryMcpApp()) throw new Error("The Codex console connection is unavailable.");
  const url = new URL(`${controlApiBase()}/api/control/snapshot`);
  if (runId) {
    url.searchParams.set("run_id", runId);
  }
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Snapshot request failed: ${response.status}`);
  }
  return (await response.json()) as DashboardSnapshot;
}

async function fetchBrowserSnapshots(runIds: string[]): Promise<DashboardSnapshot[]> {
  if (shouldTryMcpApp()) throw new Error("Multiple runs are only available in the browser console.");
  const url = new URL(`${controlApiBase()}/api/control/snapshots`);
  for (const id of runIds) url.searchParams.append("run_id", id);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Snapshot request failed: ${response.status}`);
  return await response.json() as DashboardSnapshot[];
}

export async function fetchAgentMessages(agentId: string, limit = 12): Promise<AgentMessage[]> {
  const client = await getMcpAppClient();
  if (client) {
    const result = await client.callTool<{ messages: AgentMessage[] }>("agent_control_console_agent_messages", {
      agent_id: agentId,
      limit
    });
    return result.messages;
  }

  if (shouldTryMcpApp()) throw new Error("The Codex console connection is unavailable.");
  const url = new URL(`${controlApiBase()}/api/control/agents/${encodeURIComponent(agentId)}/messages`);
  url.searchParams.set("limit", String(limit));
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Message request failed: ${response.status}`);
  }
  return (await response.json()) as AgentMessage[];
}

export async function fetchAgentLog(agentId: string, maxChars = 16000): Promise<AgentLogTail> {
  const client = await getMcpAppClient();
  if (client) {
    const result = await client.callTool<{ log: AgentLogTail }>("agent_control_console_agent_log", {
      agent_id: agentId,
      max_chars: maxChars
    });
    return result.log;
  }

  if (shouldTryMcpApp()) throw new Error("The Codex console connection is unavailable.");
  const url = new URL(`${controlApiBase()}/api/control/agents/${encodeURIComponent(agentId)}/log`);
  url.searchParams.set("max_chars", String(maxChars));
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Log request failed: ${response.status}`);
  }
  return (await response.json()) as AgentLogTail;
}

export function artifactImageUrl(artifactId: string): string {
  if (shouldTryMcpApp()) {
    return "";
  }
  return `${controlApiBase()}/api/control/artifacts/${encodeURIComponent(artifactId)}/file`;
}

export async function fetchAgentDefinitions(): Promise<AgentCatalogResult> {
  const client = await getMcpAppClient();
  if (client) return await client.callTool<AgentCatalogResult>("agent_control_console_agent_definition_list", {});
  return await agentDefinitionHttp<AgentCatalogResult>("/api/control/agent-definitions");
}

export async function fetchAgentDefinition(definitionId: string): Promise<AgentDefinitionGetResult> {
  const client = await getMcpAppClient();
  if (client) return await client.callTool<AgentDefinitionGetResult>("agent_control_console_agent_definition_get", { definition_id: definitionId });
  return await agentDefinitionHttp<AgentDefinitionGetResult>(`/api/control/agent-definitions/${encodeURIComponent(definitionId)}`);
}

export async function fetchAgentDefinitionInventory(repoDir?: string | null, refresh = false): Promise<AgentDefinitionInventoryResult> {
  const client = await getMcpAppClient();
  const input = { ...(repoDir ? { repo_dir: repoDir } : {}), ...(refresh ? { refresh: true } : {}) };
  if (client) return await client.callTool<AgentDefinitionInventoryResult>("agent_control_console_agent_definition_inventory", input);
  const query = new URLSearchParams();
  if (repoDir) query.set("repo_dir", repoDir);
  if (refresh) query.set("refresh", "true");
  return await agentDefinitionHttp<AgentDefinitionInventoryResult>(`/api/control/agent-definitions/inventory${query.size ? `?${query}` : ""}`);
}

export async function configureAgentDefinition(input: AgentDefinitionConfigureInput): Promise<AgentDefinitionConfigureResult> {
  const client = await getMcpAppClient();
  if (client) return await client.callTool<AgentDefinitionConfigureResult>("agent_control_console_agent_definition_configure", input);
  return await agentDefinitionHttp<AgentDefinitionConfigureResult>("/api/control/agent-definitions/configure", { method: "POST", body: JSON.stringify(input) });
}

export async function deleteAgentDefinition(definitionId: string, expectedRevision: string): Promise<AgentDefinitionDeleteResult> {
  const client = await getMcpAppClient();
  const input = { definition_id: definitionId, expected_revision: expectedRevision };
  if (client) return await client.callTool<AgentDefinitionDeleteResult>("agent_control_console_agent_definition_delete", input);
  return await agentDefinitionHttp<AgentDefinitionDeleteResult>(`/api/control/agent-definitions/${encodeURIComponent(definitionId)}`, {
    method: "DELETE",
    body: JSON.stringify({ expected_revision: expectedRevision })
  });
}

export async function launchAgentDefinition(input: AgentDefinitionLaunchInput): Promise<AgentDefinitionLaunchResult> {
  const client = await getMcpAppClient();
  if (client) return await client.callTool<AgentDefinitionLaunchResult>("agent_control_console_agent_definition_launch", { ...input });
  return await agentDefinitionHttp<AgentDefinitionLaunchResult>("/api/control/agent-definitions/launch", { method: "POST", body: JSON.stringify(input) });
}

export async function agentDefinitionHttp<T>(path: string, init?: RequestInit): Promise<T> {
  if (shouldTryMcpApp()) throw new AgentDefinitionApiError("The Codex console connection is unavailable.", "offline");
  const response = await fetch(`${controlApiBase()}${path}`, {
    ...init,
    headers: { ...(init?.body ? { "Content-Type": "application/json" } : {}), ...init?.headers }
  });
  const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!response.ok) {
    const details = payload?.details && typeof payload.details === "object" ? payload.details as Record<string, unknown> : {};
    throw new AgentDefinitionApiError(
      typeof payload?.error === "string" ? payload.error : `Agent definition request failed: ${response.status}`,
      typeof payload?.reason === "string" ? payload.reason : "unknown",
      details
    );
  }
  return payload as T;
}

export function useSnapshotStream(
  selectedRunId: string | null,
  selectedAgentId: string | null,
  followLatestRun = false,
  selectedAgentMessageLimit = 48,
  selectedRunIds: string[] = []
) {
  const queryClient = useQueryClient();
  const mcpMode = shouldTryMcpApp();
  const [runSnapshots, setRunSnapshots] = useState<DashboardSnapshot[]>(() => {
    const cached = getCachedMcpConsoleState().snapshot;
    return cached ? [cached] : [];
  });
  const snapshot = useMemo(() => combineRunSnapshots(runSnapshots), [runSnapshots]);
  const setSnapshot = useCallback((value: DashboardSnapshot) => setRunSnapshots([value]), []);
  const [connection, setConnection] = useState<ConnectionState>("connecting");
  const [agentLog, setAgentLog] = useState<AgentLogTail | null>(null);
  const [agentError, setAgentError] = useState<Error | null>(null);
  const [streamError, setStreamError] = useState<Error | null>(null);
  const lastEventIds = useRef<Set<string>>(new Set());
  const detailReader = useRef(new AgentDetailReader<AgentMessage[], AgentLogTail>());
  const refreshCoordinator = useRef<SerialRefreshCoordinator<McpRefreshPayload> | null>(null);
  refreshCoordinator.current ??= new SerialRefreshCoordinator<McpRefreshPayload>(1400);
  const requestedRunId = followLatestRun ? null : selectedRunId;
  const requestedIdsKey = JSON.stringify(mcpMode || followLatestRun ? [] : selectedRunIds.length ? selectedRunIds : requestedRunId ? [requestedRunId] : []);
  const requestedMessageLimit = Math.max(1, Math.trunc(selectedAgentMessageLimit));
  // Keep browser/WebSocket effect dependencies stable when only its separate
  // React Query history limit changes. The serial coordinator is the sole
  // consumer of this value, so zero is an unused browser-mode sentinel.
  const mcpMessageLimit = mcpMode ? requestedMessageLimit : 0;

  const query = useQuery({
    queryKey: ["snapshots", requestedIdsKey],
    queryFn: () => fetchBrowserSnapshots(JSON.parse(requestedIdsKey) as string[]),
    // MCP mode has its own serial coordinator. Enabling this query there would
    // create a second polling loop whose tool calls can overlap and return in
    // the wrong selection order.
    enabled: !mcpMode,
    refetchInterval: !mcpMode && connection !== "live" ? 2500 : false
  });

  useEffect(() => {
    if (!mcpMode && query.data) {
      setRunSnapshots(query.data);
    }
  }, [mcpMode, query.data]);

  useEffect(() => {
    if (!mcpMode) {
      return;
    }
    return subscribeMcpConsoleState((state) => {
      if (!state.snapshot) {
        return;
      }
      // The host-provided opening result is the fastest authoritative seed.
      // Regular app polling is applied by the generation-aware coordinator
      // below, not through this notification cache.
      setSnapshot(state.snapshot);
      setConnection("live");
      setStreamError(null);
    });
  }, [mcpMode]);

  useEffect(() => {
    if (mcpMode) {
      setConnection("connecting");
      setAgentError(null);
      setAgentLog(null);
      refreshCoordinator.current?.start({
        task: async () => {
          const nextSnapshot = await fetchSnapshot(requestedRunId);
          if (!selectedAgentId || !nextSnapshot.agents.some((agent) => agent.agent_id === selectedAgentId)) {
            return {
              snapshot: nextSnapshot,
              selectedAgentId: null,
              messageLimit: mcpMessageLimit,
              messages: null,
              log: null
            };
          }

          // Keep all reads inside one serialized task. Snapshot, messages, and
          // log therefore describe one selection generation and cannot overlap
          // the next 1.4-second refresh cycle.
          const details = await detailReader.current.read(selectedAgentId,
            () => fetchAgentMessages(selectedAgentId, mcpMessageLimit),
            () => fetchAgentLog(selectedAgentId, 24000));
          return { snapshot: nextSnapshot, selectedAgentId, messageLimit: mcpMessageLimit, ...details };
        },
        onResult: (result) => {
          setConnection("live");
          setStreamError(null);
          setAgentError(result.agentError ?? null);
          setSnapshot(result.snapshot);
          for (const item of result.snapshot.latest_events) {
            lastEventIds.current.add(item.event_id);
          }
          if (result.selectedAgentId && result.messages) {
            // WorkspacePanel creates this exact disabled query in MCP mode.
            // Updating only the current history generation prevents a smaller
            // cached page from replacing a user-requested older-message page.
            queryClient.setQueryData<AgentMessage[]>(
              agentMessagesQueryKey(result.selectedAgentId, result.messageLimit),
              result.messages
            );
          }
          if (result.selectedAgentId && result.log) {
            queryClient.setQueryData<AgentLogTail>(agentLogQueryKey(result.selectedAgentId), result.log);
          }
          if (result.log || !result.agentError) setAgentLog(result.log);
        },
        onError: (error) => {
          setConnection("offline");
          setStreamError(error instanceof Error ? error : new Error(String(error)));
        }
      });
      return () => {
        refreshCoordinator.current?.stop();
      };
    }

    let closed = false;
    let reconnect: ReturnType<typeof setTimeout> | null = null;
    let socket: WebSocket | null = null;

    const connect = () => {
      setConnection("connecting");
      socket = new WebSocket(controlWsUrl());
      socket.addEventListener("open", () => {
        setConnection("live");
        socket?.send(JSON.stringify({ type: "select", run_ids: JSON.parse(requestedIdsKey), agent_id: selectedAgentId }));
      });
      socket.addEventListener("message", (event) => {
        if (closed) return;
        setConnection("live");
        const payload = JSON.parse(String(event.data)) as SocketPayload;
        if (payload.type === "snapshot") {
          const values = payload.snapshots ?? [payload.snapshot];
          if (requestedIdsKey !== "[]" && JSON.stringify(values.map(value => value.selected_run_id)) !== requestedIdsKey) {
            return;
          }
          setRunSnapshots(values);
          for (const item of values.flatMap(value => value.latest_events)) {
            lastEventIds.current.add(item.event_id);
          }
        } else if (payload.type === "event") {
          lastEventIds.current.add(payload.event.event_id);
        } else if (payload.type === "agent_messages") {
          queryClient.setQueriesData<AgentMessage[]>(
            { queryKey: ["messages", payload.agent_id] },
            payload.messages
          );
        } else if (payload.type === "agent_log") {
          setAgentLog(payload.log);
        }
      });
      socket.addEventListener("close", () => {
        if (closed) {
          return;
        }
        setConnection("offline");
        reconnect = setTimeout(connect, 1400);
      });
      socket.addEventListener("error", () => setConnection("offline"));
    };

    connect();

    return () => {
      closed = true;
      if (reconnect) {
        clearTimeout(reconnect);
      }
      socket?.close();
    };
  }, [mcpMessageLimit, mcpMode, queryClient, requestedRunId, requestedIdsKey, selectedAgentId, setSnapshot]);

  const refresh = useCallback(() => {
    if (mcpMode) {
      refreshCoordinator.current?.request();
      return;
    }
    void query.refetch();
  }, [mcpMode, query.refetch]);

  const selectedRun = useMemo(
    () => snapshot?.runs.find((run) => run.run_id === snapshot.selected_run_id) ?? null,
    [snapshot]
  );

  return {
    snapshot,
    runSnapshots,
    selectedRun,
    connection,
    agentLog,
    agentError,
    refresh,
    isLoading: snapshotStreamIsLoading({
      hasSnapshot: Boolean(snapshot),
      hasError: Boolean(mcpMode ? streamError : query.error),
      mcpMode,
      queryLoading: query.isLoading
    }),
    error: mcpMode ? streamError : query.error
  };
}

interface McpRefreshPayload {
  agentError?: Error;
  snapshot: DashboardSnapshot;
  selectedAgentId: string | null;
  messageLimit: number;
  messages: AgentMessage[] | null;
  log: AgentLogTail | null;
}

export function reviewMediaUrl(questionId: string, id: string) {
  if (shouldTryMcpApp()) return null;
  return `${controlApiBase()}/api/control/questions/${encodeURIComponent(questionId)}/media/${encodeURIComponent(id)}`;
}

export const questionInboxQueryKey = ["question-inbox"] as const;

export function useQuestionInbox() {
  return useQuery<{ questions: UserQuestionRequest[]; native: NativeQuestionGroup[] }>({
    queryKey: questionInboxQueryKey, enabled: !shouldTryMcpApp(), gcTime: 0, retry: false,
    refetchInterval: query => query.state.data?.questions.length ? 1000 : 2500, refetchOnWindowFocus: "always", networkMode: "always",
    queryFn: async ({ signal }) => {
      const response = await fetch(`${controlApiBase()}/api/control/questions/inbox`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]), cache: "no-store"
      });
      if (!response.ok) throw new Error("Could not refresh the attention inbox.");
      return response.json();
    }
  });
}

export function useNativeQuestions(enabled = true, activityId?: string) {
  const active = enabled && !shouldTryMcpApp();
  const query = useQuery({
    queryKey: ["native-questions", activityId], enabled: active, gcTime: 0, retry: false,
    refetchInterval: 2500, refetchOnWindowFocus: "always", networkMode: "always",
    queryFn: async ({ signal }): Promise<NativeQuestionGroup[]> => {
      const filter = activityId ? "?activity_id=" + encodeURIComponent(activityId) : "";
      const response = await fetch(`${controlApiBase()}/api/control/questions/native${filter}`, { signal, cache: "no-store" });
      if (!response.ok) throw new Error("Could not read native questions.");
      return (await response.json()).questions;
    }
  });
  return active && !query.isError ? query.data : undefined;
}

export async function fetchAgentQuestions(agentId: string, signal: AbortSignal): Promise<UserQuestionRequest[]> {
  if (shouldTryMcpApp()) return [];
  const response = await fetch(`${controlApiBase()}/api/control/questions/list?agent_id=${encodeURIComponent(agentId)}`, { signal });
  if (!response.ok) throw new Error("Could not load questions and reviews.");
  return (await response.json()).questions;
}

export async function answerUserQuestion(request: UserQuestionRequest, answers: UserQuestionAnswers): Promise<UserQuestionRequest> {
  const client = await getMcpAppClient();
  const input = { agent_id: request.agent_id, question_id: request.question_id, answers };
  if (client) return (await client.callTool<{ question: UserQuestionRequest }>("agent_control_console_question_answer", input)).question;
  if (shouldTryMcpApp()) throw new Error("The Codex console connection is unavailable.");
  const call = async (route: string, token?: string) => {
    const response = await fetch(`${controlApiBase()}/api/control/questions/${route}`, { method: "POST", headers: {
      "Content-Type": "application/json", ...(token ? { "X-Agent-Control-Permission": token } : {})
    }, body: JSON.stringify(input) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? `Question response failed: ${response.status}`);
    return result;
  };
  const access = await call("access");
  return (await call("answer", access.token)).question;
}

export async function decidePermission(request: PermissionRequest, decision: "approve" | "reject"): Promise<PermissionRequest> {
  const client = await getMcpAppClient();
  const input = { agent_id: request.agent_id, request_id: request.request_id, decision };
  if (client) return (await client.callTool<{ permission: PermissionRequest }>("agent_control_console_permission_decide", input)).permission;
  if (shouldTryMcpApp()) throw new Error("The Codex console connection is unavailable.");
  const call = async (route: string, token?: string) => {
    const response = await fetch(`${controlApiBase()}/api/control/permissions/${route}`, { method: "POST", headers: {
      "Content-Type": "application/json", ...(token ? { "X-Agent-Control-Permission": token } : {})
    }, body: JSON.stringify(input) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? `Permission request failed: ${response.status}`);
    return result;
  };
  // Capability is scoped to this request and kept outside snapshots/local storage.
  const access = await call("access");
  return (await call("decide", access.token)).permission;
}

export async function requestAgentAccess(access: AgentAccessSnapshot, policy: AccessPolicy): Promise<AgentAccessSnapshot> {
  const client = await getMcpAppClient();
  const input = { agent_id: access.agent_id, revision: access.revision, policy };
  if (client) return (await client.callTool<{ access: AgentAccessSnapshot }>("agent_control_console_access_request", input)).access;
  if (shouldTryMcpApp()) throw new Error("The Codex console connection is unavailable.");
  const call = async (route: string, token?: string) => {
    const response = await fetch(`${controlApiBase()}/api/control/permissions/${route}`, { method: "POST", headers: {
      "Content-Type": "application/json", ...(token ? { "X-Agent-Control-Permission": token } : {})
    }, body: JSON.stringify(input) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? `Access request failed: ${response.status}`);
    return result;
  };
  const accessToken = await call("access-policy-token");
  return (await call("access-policy", accessToken.token)).access;
}

export async function setCanvasPositions(runId: string, revision: number, positions: import("./types").CanvasPosition[]): Promise<import("./types").CanvasPositions> {
  const client = await getMcpAppClient();
  const input = { run_id: runId, expected_revision: revision, positions };
  if (client) return (await client.callTool<{ canvas_positions: import("./types").CanvasPositions }>("agent_control_console_canvas_positions", input)).canvas_positions;
  if (shouldTryMcpApp()) throw new Error("The Codex console connection is unavailable.");
  const response = await fetch(`${controlApiBase()}/api/control/canvas/positions`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? "Could not save canvas positions.");
  return result.canvas_positions;
}
