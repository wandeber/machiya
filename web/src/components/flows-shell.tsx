"use client";

import { Background, Controls, ReactFlow, applyNodeChanges, type Edge, type Node, type NodeProps, type ReactFlowInstance } from "@xyflow/react";
import { ArrowLeft, Bot, Check, ChevronRight, FileText, GitBranch, Search, Workflow } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { buildFlowDefinitionGraph, type FlowVisualNode } from "@/lib/flow-graph";
import { flowDiagramEdges, flowDiagramPositions, routeFlowDiagram, visibleFlowDiagramEdges, flowNodeSize, PHASE_WIDTH } from "@/lib/flow-diagram";
import { shouldTryMcpApp } from "@/lib/mcp-app";
import { useFlowPreview, type FlowDefinition, type FlowPromptPreview } from "@/lib/flow-preview";
import { SectionTabs } from "./section-tabs";
import { useConsoleSelection } from "./console-selection";
import { PhaseEdgeOverlay } from "./flow-phase-graph";
import { FlowQuestionNode } from "./flow-question-node";
import { SettingsLayout, type SettingsTarget } from "./settings-navigation";

export function FlowsShell({ onNavigate }: { onNavigate: (section: SettingsTarget) => void }) {
  const { selectedFlowId, setSelectedFlowId, projectDir, registerRefresh, setConnection } = useConsoleSelection();
  const { data, definition, connection, refresh } = useFlowPreview(projectDir, selectedFlowId);
  const [query, setQuery] = useState("");
  const detailOpen = Boolean(selectedFlowId);
  const [stepId, setStepId] = useState<string | null>(null);
  const [tab, setTab] = useState("instructions");
  const graph = useMemo(() => definition ? buildFlowDefinitionGraph(definition.config) : null, [definition]);
  const selectedRouting = graph?.nodes.find(node => node.id === stepId && node.routingOriginStepId);
  useEffect(() => registerRefresh(refresh), [refresh, registerRefresh]);
  useEffect(() => setConnection(connection), [connection, setConnection]);
  const flowKey = `${projectDir}:${definition?.config.id ?? selectedFlowId}`;
  useEffect(() => { setStepId(null); setTab("instructions"); }, [flowKey]);
  const selectedStep = definition && stepId && definition.config.steps[stepId] ? stepId : definition?.config.initial_step ?? null;
  const step = selectedStep ? definition?.config.steps[selectedStep] : null;
  const sourceRole = step?.role ? definition?.config.roles?.[step.role] : null;
  const role = step?.role ? definition?.resolved_roles?.[step.role] ?? sourceRole : null;
  const prompts = selectedStep ? definition?.prompts[selectedStep] ?? [] : [];
  const userQuestion = step?.decision?.authority === "user";
  const questionCount = Object.values(definition?.config.steps ?? {}).filter(step => step.decision?.authority === "user").length;
  const phaseCount = Object.keys(definition?.config.steps ?? {}).length - questionCount;
  const agentCount = Object.keys(definition?.config.roles ?? {}).length;
  const chooseFlow = (id: string) => {
    setSelectedFlowId(id);
    if (!shouldTryMcpApp()) {
      const url = new URL(window.location.href); url.searchParams.set("flow_id", id);
      window.history.replaceState(window.history.state, "", url.href);
    }
  };
  const showList = () => {
    setSelectedFlowId(null);
    if (!shouldTryMcpApp()) {
      const url = new URL(window.location.href);
      // Replacing an unchanged history entry can restore the old hash after navigation.
      if (!url.searchParams.has("flow_id")) return;
      url.searchParams.delete("flow_id");
      window.history.replaceState(window.history.state, "", url.href);
    }
  };
  const navigateSettings = (section: SettingsTarget) => {
    showList();
    if (section !== "flows") onNavigate(section);
  };
  const flows = data?.flows.filter(flow => `${flow.flow_id ?? flow.directory_name} ${flow.description ?? ""}`.toLowerCase().includes(query.toLowerCase())) ?? [];

  return <SettingsLayout section="flows" onSelect={navigateSettings}>
    {!detailOpen ? <section className="settings-catalog agent-scroll" aria-label="Flow catalog"><div className="settings-inner">
      <header className="settings-catalog-heading"><div><h1>Flows</h1><p>Explore workflows, their phases, and the agents that carry them out.</p></div></header>
      <div className="settings-catalog-toolbar"><label className="settings-search"><Search size={15} /><input aria-label="Search flows" placeholder="Search flows" value={query} onChange={event => setQuery(event.target.value)} /></label>{data ? <span>{data.flows.length} {data.flows.length === 1 ? "flow" : "flows"}</span> : null}</div>
      {data?.catalogs.map(catalog => {
        const entries = flows.filter(flow => flow.catalog_id === catalog.catalog_id);
        if (!entries.length) return null;
        return <section key={catalog.catalog_id} className="settings-catalog-group"><h2>{catalog.name}</h2><div className="settings-entry-list">{entries.map(flow => {
          const id = flow.flow_id ?? flow.directory_name;
          return <button key={flow.config_path} type="button" className="settings-entry settings-flow-entry" onClick={() => chooseFlow(id)}>
            <span className="agent-avatar agent-avatar-large" aria-hidden="true"><Workflow size={19} /></span><span className="settings-entry-copy"><span className="settings-entry-title"><strong title={id}>{id}</strong>{!flow.valid ? <small>Draft in progress</small> : null}</span><span className="settings-entry-description">{flow.description ?? (flow.valid ? "Flow definition" : "Draft in progress")}</span></span><ChevronRight className="settings-entry-open" size={15} aria-hidden="true" />
          </button>;
        })}</div></section>;
      })}
      {!data || !flows.length ? <p className="settings-list-empty">{!data ? connection === "offline" ? "Flows unavailable. Use Refresh to try again." : "Loading flows…" : query ? "No matching flows." : "Create a flow with Codex to see it here."}</p> : null}
      <p className="settings-catalog-hint">Create or edit flows with Codex. Saved changes appear here automatically.</p>
    </div></section> : <section className="flow-preview-main">
      <header className="flow-preview-heading"><div><button type="button" className="settings-back" aria-label="Back to flows" onClick={showList}><ArrowLeft size={16} />Flows</button><h1>{definition?.config.id ?? selectedFlowId ?? "Choose a flow"}</h1><p>{definition?.config.description ?? "Explore phases, agent instructions and routes before running a flow."}</p></div><span className="flow-preview-badge">Source preview</span></header>
      {data?.error ? <details className="flow-draft-notice"><summary>{definition ? "Draft in progress · showing the last valid version" : "Draft in progress"}</summary><p>{data.error}</p></details> : null}
      {definition ? <div className="flow-preview-workspace">
        <DefinitionGraph key={flowKey} definition={definition} selectedStepId={selectedRouting?.id ?? selectedStep} onSelect={setStepId} />
        {selectedRouting ? <aside className="flow-definition-details agent-scroll" aria-label="Automatic decision details">
          <div className="flow-phase-heading"><span className="flow-eyebrow">Automatic decision</span><h2>{selectedRouting.title}</h2><p>The next route follows the phase result and the flow conditions.</p></div>
          <div className="flow-instructions"><Relations definition={definition} stepId={selectedRouting.id} onSelect={setStepId} outgoingOnly /></div>
        </aside> : <aside className="flow-definition-details agent-scroll" aria-label="Phase details">
          <div className="flow-phase-heading"><span className="flow-eyebrow">{userQuestion ? "User question" : "Phase"}</span><h2>{selectedStep?.replaceAll("_", " ").replace(/\buat\b/gi, "UAT")}</h2><p>{step?.description}</p>
            <div className="flow-model-summary"><Bot size={16} /><span>{step?.execution === "coordinator" ? (step.decision?.authority === "user" ? "User decision" : "Coordinator decision") : `${step?.role ?? "Agent"} · ${role?.model ?? "Provider default"}${role?.reasoning_effort ? ` · ${role.reasoning_effort}` : ""}`}</span></div>
          </div>
          <SectionTabs id="flow-phase" label="Phase information" value={tab} onChange={setTab}
            className="flow-detail-tabs" options={[
              { value: "instructions", label: "Instructions" }, { value: "routes", label: "Relations" },
              { value: "source", label: "Definition" }
            ]}/>
          {tab === "instructions" ? <div className="flow-instructions" role="tabpanel" id="flow-phase-panel" aria-labelledby={"flow-phase-" + tab}>
            {userQuestion ? <Relations definition={definition} stepId={selectedStep!} onSelect={setStepId} outgoingOnly /> : <>
            <PromptSection title="Phase instructions" prompts={prompts.filter(prompt => prompt.scope === "step")} />
            <PromptSection title={`Agent prompt${step?.role ? ` · ${step.role}` : ""}`} prompts={prompts.filter(prompt => prompt.scope === "role")} description={role?.description} /></>}
          </div> : tab === "routes" ? <div className="flow-instructions" role="tabpanel" id="flow-phase-panel" aria-labelledby={"flow-phase-" + tab}>
            {step?.decision ? <section><h3>{userQuestion ? "User question" : "Decision"}</h3>{!userQuestion ? <p>{step.decision.key} · {step.decision.authority ?? "coordinator"} · {step.decision.owner ?? "orchestrator"}</p> : null}</section> : null}
            <Relations definition={definition} stepId={selectedStep!} onSelect={setStepId} />
            <section><h3>Inputs</h3>{Object.keys(step?.inputs ?? {}).length ? Object.entries(step!.inputs!).map(([key, value]) => <p key={key}>{key} → {value.artifact}{value.required ? " · required" : ""}</p>) : <p className="flow-muted">No declared inputs.</p>}</section>
            <section><h3>Outputs</h3>{Object.keys(step?.outputs ?? {}).length ? Object.entries(step!.outputs!).map(([key, value]) => <p key={key}>{key} → {value.artifact}{value.required ? " · required" : ""}</p>) : <p className="flow-muted">No declared outputs.</p>}</section>
          </div> : <div className="flow-instructions" role="tabpanel" id="flow-phase-panel" aria-labelledby={"flow-phase-" + tab}><section><h3><FileText size={15} /> Flow source</h3><p className="flow-file-path">{definition.config_path}</p><p className="flow-muted">Source configuration includes project model overrides. Editing these sources does not change an existing run.</p><pre>{JSON.stringify({ phase: step, agent: sourceRole }, null, 2)}</pre></section></div>}
        </aside>}
      </div> : <div className="flow-preview-empty"><Workflow size={36} /><p>{connection === "connecting" ? "Loading flows…" : connection === "offline" ? "Offline" : "Your flow will appear here as Codex creates it."}</p><span>Project flows live in .agents/flows/&lt;flow-id&gt;/flow.yaml</span></div>}
      <footer className="flow-preview-footer"><span>{projectDir ?? data?.project_dir ?? "Shared flow catalogs"}</span><span>{definition ? `${phaseCount} ${phaseCount === 1 ? "phase" : "phases"} · ${questionCount} ${questionCount === 1 ? "question" : "questions"} · ${agentCount} ${agentCount === 1 ? "agent" : "agents"}` : "No run required"}</span></footer>
    </section>}
  </SettingsLayout>;
}

function PromptSection({ title, prompts, description }: { title: string; prompts: FlowPromptPreview[]; description?: string }) {
  return <section><h3>{title}</h3>{description ? <p>{description}</p> : null}{prompts.length ? prompts.map((prompt, index) => <div key={`${prompt.owner_id}:${index}`}>
    {prompt.path ? <details className="flow-source-path"><summary>Prompt file</summary><span>{prompt.path}</span></details> : null}
    {prompt.error ? <p className="flow-muted">{prompt.error}</p> : <div className="chat-prose"><ReactMarkdown remarkPlugins={[remarkGfm]}>{prompt.text ?? ""}</ReactMarkdown></div>}
  </div>) : <p className="flow-muted">No separate prompt declared.</p>}</section>;
}

function Relations({ definition, stepId, onSelect, outgoingOnly = false }: { definition: FlowDefinition; stepId: string; onSelect: (id: string) => void; outgoingOnly?: boolean }) {
  const graph = buildFlowDefinitionGraph(definition.config);
  const node = graph.nodes.find(value => value.stepId === stepId || value.id === stepId);
  const edges = graph.edges.filter(edge => edge.source === node?.id || (!outgoingOnly && edge.target === node?.id));
  return <section><h3>{outgoingOnly ? "Choices" : "Routes"}</h3>{edges.length ? edges.map((edge,index) => {
    const source = graph.nodes.find(value => value.id === edge.source);
    const target = graph.nodes.find(value => value.id === edge.target);
    return <div className="flow-route-detail" key={`${edge.id}:${index}`}><button onClick={() => { if (source) onSelect(source.stepId ?? source.id); }}>{source?.title}</button><span> → </span><button onClick={() => { if (target) onSelect(target.stepId ?? target.id); }}>{target?.title}</button><p>{edge.label.replaceAll("_", " ")}</p></div>;
  }) : <p className="flow-muted">No declared routes.</p>}</section>;
}

type DefinitionNode = Node<FlowVisualNode & { modelLabel: string; chosen: boolean; choose: () => void } & Record<string, unknown>, "definition">;
const definitionNodeTypes = { definition: DefinitionNodeCard };
function DefinitionNodeCard({ data }: NodeProps<DefinitionNode>) {
  if (data.kind === "decision") return <FlowQuestionNode title={data.title} description={data.description} automatic={Boolean(data.routingOriginStepId)} selected={data.chosen} onSelect={data.choose} />;
  return <button className="flow-definition-node" data-selected={data.chosen} onClick={data.choose} title={data.description ?? data.title}>
    <div>{data.kind === "finish" ? <Check size={16} /> : <Workflow size={16} />}<strong>{data.title}</strong></div>
    <span>{data.role ?? (data.kind === "finish" ? "End of flow" : data.subtitle)}</span>
    {data.kind === "step" ? <small>{data.modelLabel}</small> : null}
  </button>;
}

function DefinitionGraph({ definition, selectedStepId, onSelect }: { definition: FlowDefinition; selectedStepId: string | null; onSelect: (id: string) => void }) {
  const model = useMemo(() => buildFlowDefinitionGraph(definition.config), [definition]);
  const [nodes, setNodes] = useState<DefinitionNode[]>([]);
  const [allRoutes, setAllRoutes] = useState(false);
  const [ready, setReady] = useState(false);
  const flow = useRef<ReactFlowInstance<DefinitionNode, Edge> | null>(null);
  const fitted = useRef(false);
  const canvas = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const positions = flowDiagramPositions(model.nodes);
    setNodes(previous => model.nodes.map(node => {
      const step = node.stepId ? definition.config.steps[node.stepId] : undefined;
      const role = node.role ? definition.resolved_roles?.[node.role] ?? definition.config.roles?.[node.role] : undefined;
      return { id: node.id, type: "definition", position: previous.find(value => value.id === node.id)?.position ?? positions.get(node.id)!,
        data: { ...node, chosen: (node.stepId ?? node.id) === selectedStepId, choose: () => { onSelect(node.stepId ?? node.id); },
          modelLabel: step?.execution === "coordinator" ? (step.decision?.authority === "user" ? "User decision" : "Coordinator") : `${role?.model ?? "Provider default"}${role?.reasoning_effort ? ` · ${role.reasoning_effort}` : ""}` } };
    }));
  }, [model, definition, selectedStepId, onSelect]);
  useEffect(() => {
    if (!ready || !nodes.length || fitted.current) return;
    const timer = setTimeout(() => {
      // Start at a readable scale. Fit-all remains an explicit action for long flows.
      const width = canvas.current?.clientWidth ?? 500;
      void flow.current?.setViewport({ x: Math.max(40, (width - PHASE_WIDTH * 0.85) / 2), y: 60, zoom: 0.85 });
      fitted.current = true;
    }, 80);
    return () => clearTimeout(timer);
  }, [ready, nodes.length]);
  const edges = useMemo(() => flowDiagramEdges(model.nodes, model.edges), [model]);
  const focused = model.nodes.find(node => node.stepId === selectedStepId || node.id === selectedStepId)?.id ?? null;
  const routes = useMemo(() => routeFlowDiagram(visibleFlowDiagramEdges(edges, focused, allRoutes), nodes.map(node => ({ id: node.id, position: node.position, ...flowNodeSize(node.data.kind), kind: node.data.kind }))), [edges, focused, allRoutes, nodes]);
  const onNodesChange = useCallback((changes: Parameters<typeof applyNodeChanges<DefinitionNode>>[0]) => setNodes(current => applyNodeChanges(changes, current)), []);
  return <div ref={canvas} className="flow-definition-canvas" aria-label="Flow definition diagram">
    <button className="flow-routes-toggle" aria-pressed={allRoutes} onClick={() => setAllRoutes(value => !value)}><GitBranch size={14} />{allRoutes ? "All routes" : "Main routes"}</button>
    <ReactFlow<DefinitionNode, Edge> nodes={nodes} edges={[]} nodeTypes={definitionNodeTypes} onNodesChange={onNodesChange} onInit={instance => { flow.current = instance; setReady(true); }} minZoom={0.15} maxZoom={1.6} proOptions={{ hideAttribution: true }}>
      <PhaseEdgeOverlay routes={routes} /><Background gap={22} size={1} /><Controls showInteractive={false} />
    </ReactFlow>
  </div>;
}
