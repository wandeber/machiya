export type ChatHarness = "codex-cli" | "pi" | "openchamber";
export type LocalDictationModel = "qwen3-asr" | "whisper-base";
export interface ChatModel {
  id: string;
  label: string;
  provider: string;
  efforts?: string[];
  defaultEffort?: string;
}

export interface ChatOptions {
  models: ChatModel[];
  model?: string;
  effort?: string;
  /** A reason disables delivery. A note explains a constraint without disabling it. */
  reason?: string;
  note?: string;
  /** Refresh the queue indicator while Desktop still has pending input. */
  queued?: boolean;
}

export interface ChatLocation { companyId: string; departmentId: string }
export interface ChatProject { directory: string; id: string; name: string }
export interface ChatReceipt { id: string; agentId?: string; queued?: boolean; projectId?: string; turnId?: string; messageId?: string }
export type ChatTarget = { id: string } | { agentId: string; id?: string } | {
  harness: ChatHarness;
  codexAccount?: string;
  directory: string;
  title?: string;
  sandbox?: "read_only" | "workspace";
  location?: ChatLocation;
};
