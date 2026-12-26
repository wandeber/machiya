export type ActivitySource = "codex" | "codex-cli" | "pi" | "openchamber" | "control";
export type ActivityState = "working" | "quota" | "waiting" | "queued" | "completed" | "stopped" | "paused" | "failed" | "unknown";
export type SourceSignal = "connected" | "local" | "unavailable";

export interface ActivityTask {
  text: string;
  status: "pending" | "inProgress" | "completed" | "cancelled" | "unknown";
}

// An opaque ID permits a local record for the exact question, never a native reply.
export interface NativeQuestion {
  nativeId?: string;
  /** Ordinary text in the original Desktop thread, independent of form resolution. */
  messageReply?: "available" | "uncertain";
  prompt?: string;
  options?: { id?: string; label: string; description?: string }[];
}

export interface NativeQuestionGroup {
  activityId: string;
  agentId?: string;
  source: "codex" | "codex-cli" | "openchamber";
  name: string;
  project: string;
  questions: NativeQuestion[];
}

export interface ActivityItem {
  id: string;
  parentId?: string;
  source: ActivitySource;
  codexProfile?: string;
  name: string;
  project: string;
  projectId?: string;
  model?: string;
  provider?: string;
  state: ActivityState;
  quotaResetAt?: number;
  quotaPaused?: boolean;
  goalActive?: boolean;
  voiceActive?: boolean;
  tasks?: ActivityTask[];
  /** Async questions can be outstanding while the agent continues working. */
  questionPending?: boolean;
  updatedAt: number;
  runId?: string;
  agentId?: string;
  definitionId?: string;
  inOffice?: true;
  /** Native or managed work fence used only to reveal conversations after real new work. */
  workRevision?: string;
  /** Explicitly hidden from active office views. History remains available. */
  withdrawnAt?: number;
  location?: import("./chat-types.js").ChatLocation;
  hasTranscript?: boolean;
}

export const DELIVERY_WINDOW_MS = 2 * 60_000;

export interface ActivityDelivery {
  id: string;
  from?: string;
  to: string;
  observedAt: number;
}

export interface ActivitySnapshot {
  items: ActivityItem[];
  deliveries?: ActivityDelivery[];
  sources: Record<ActivitySource, SourceSignal>;
  observedAt: number;
}

export interface ActivityMessage {
  role: "user" | "assistant" | "tool";
  text: string;
  phase?: "commentary" | "final";
  metadata?: Record<string, unknown>;
}

export interface ActivityPage {
  messages: ActivityMessage[];
  before?: number;
}
