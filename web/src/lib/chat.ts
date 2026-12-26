import { getPreference, setPreference } from "./machiya-storage";
import type { ChatOptions, ChatTarget, ChatReceipt, ChatProject, LocalDictationModel } from "../../../mcp/agent-control/src/activity/chat-types";
import { agentDefinitionHttp } from "./api";

export type { ChatHarness, ChatLocation, ChatTarget, ChatReceipt, ChatProject, LocalDictationModel } from "../../../mcp/agent-control/src/activity/chat-types";

const base = "/api/control/chat/";
export const codexAccounts = (signal: AbortSignal) =>
  agentDefinitionHttp<{ id: string; label: string }[]>(base + "codex-accounts", { signal, cache: "no-store" });

export const projects = (signal: AbortSignal) =>
  agentDefinitionHttp<ChatProject[]>(base + "projects", { signal, cache: "no-store" });

export function optionKey(target: ChatTarget) {
  return new URLSearchParams("harness" in target ? { harness: target.harness, directory: target.directory,
    ...(target.codexAccount ? { codexAccount: target.codexAccount } : {}) } : target).toString();
}

export const options = (key: string, signal: AbortSignal) =>
  agentDefinitionHttp<ChatOptions>(base + "options?" + key, { signal, cache: "no-store" });

export function send(target: ChatTarget, text: string, options: { model?: string; effort?: string; replyTo?: string } = {}) {
  return agentDefinitionHttp<ChatReceipt>(base + "send", {
    method: "POST", body: JSON.stringify({ target, text, ...options })
  });
}

export type Dictation = { mode: "local" } | { mode: "external"; endpoint: string; model: string };
export const dictationCapability = (signal: AbortSignal) =>
  agentDefinitionHttp<{localModel: LocalDictationModel | null}>(base + "transcribe", { signal, cache: "no-store" });

const preference = "machiya.dictation.v1";

export function readDictation(): Dictation {
  try {
    const saved = JSON.parse(getPreference(localStorage, preference) ?? "null");
    if (saved?.mode === "external" && typeof saved.endpoint === "string" && typeof saved.model === "string") return saved;
  } catch { /* Missing or blocked browser storage. */ }
  return { mode: "local" };
}

export function saveDictation(config: Dictation) {
  if (config.mode === "external") {
    let url: URL | undefined;
    try { url = new URL(config.endpoint); } catch { /* Report the expected format below. */ }
    if (url?.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
      || url.username || url.password || url.search || url.hash || url.pathname !== "/v1/audio/transcriptions") {
      throw new Error("Enter a local HTTP address ending in /v1/audio/transcriptions without credentials or URL parameters.");
    }
    if (!config.model) throw new Error("Enter the transcription model name.");
  }
  setPreference(localStorage, preference, JSON.stringify(config));
}

export async function transcribe(audio: Blob, signal: AbortSignal, config: Dictation) {
  const params = new URLSearchParams(config);
  const { text } = await agentDefinitionHttp<{text: string}>(base + "transcribe?" + params, {
    method: "POST", body: audio, headers: { "Content-Type": audio.type }, signal
  });
  return text;
}
