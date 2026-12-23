import { getPreference, setPreference, removePreference } from "../lib/machiya-storage";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MailConsoleIntent, OfficeConsoleTarget } from "../../../mcp/agent-control/src/office-console-protocol";
import type { InboxOperation, InboxView } from "../../../mcp/agent-control/src/office-inbox-protocol";
import type { WidgetOperation, WidgetResult } from "../../../mcp/agent-control/src/office-widget-protocol";
import { controlInbox, type InboxControl } from "./office-inbox-control";
import { controlApiBase } from "@/lib/api";
import { desktopWindow } from "@/lib/desktop-console";
import { shouldTryMcpApp } from "@/lib/mcp-app";
import type { Channel } from "@/lib/office";

type Command = { id: string; expiresAt: number } &
  ({ action: "widget"; operation: WidgetOperation } | { action: "navigate"; target: OfficeConsoleTarget } | { action: "reload" } | { action: "inbox"; operation: InboxOperation } |
    ({ action: "open_mail" } & MailConsoleIntent));
type ReloadMarker = Extract<Command, { action: "reload" }> & { office?: OfficeResume };
type Receipt = { id: string; status: "applied" | "unavailable"; message?: string; inbox?: InboxView; widget?: WidgetResult };
export type OfficeResume = {
  projectId?: string;
  camera?: import("@/lib/office-camera").CameraPose;
  conversation?: { conversationId?: string; channel?: Channel };
};
export type OfficeIntent =
  | { id: string; expiresAt: number; target: OfficeConsoleTarget; resume?: never }
  | { id: string; expiresAt: number; resume: OfficeResume; target?: never };

const tabKey = "machiya.browser.tab";
const reloadKey = "machiya.browser.reload";

function readReloadMarker(raw: string | false | null): ReloadMarker | undefined {
  if (!raw) return;
  try {
    const marker = JSON.parse(raw) as ReloadMarker | null;
    if (marker?.action === "reload" && typeof marker.id === "string" && marker.expiresAt > Date.now()) return marker;
  } catch { /* Stale or incomplete state should not prevent the browser from connecting. */ }
}

export function useBrowserOfficeControl(screen: string | null, openOffice: () => void, openMail: () => void,
  applyWidget: (operation: WidgetOperation) => WidgetResult) {
  const [intent, setIntent] = useState<OfficeIntent>();
  const [mailIntent, setMailIntent] = useState<MailConsoleIntent>();
  const mailReader = useRef<string>(undefined);
  const receipt = useRef<Receipt>(undefined);
  const resume = useRef<(() => OfficeResume) | undefined>(undefined);
  const inbox: InboxControl = useRef(undefined);
  const currentScreen = useRef(screen);
  const widgetHandler = useRef(applyWidget);
  useLayoutEffect(() => { widgetHandler.current = applyWidget; }, [applyWidget]);
  const documentInstance = useRef<{
    tabId: string; pageId: string;
    restored?: ReloadMarker;
  }>(undefined);
  useEffect(() => { currentScreen.current = screen; }, [screen]);

  const finish = useCallback((id: string, message?: string) => {
    receipt.current = { id, status: message ? "unavailable" : "applied", message };
    setIntent(current => current?.id === id ? undefined : current);
  }, []);

  const finishMail = useCallback((id: string, message?: string) => {
    receipt.current = { id, status: message ? "unavailable" : "applied", message };
    setMailIntent(current => current?.id === id ? undefined : current);
  }, []);

  useEffect(() => {
    if (mailIntent && screen !== "mail") finishMail(mailIntent.id, "The desktop left the Mail reader.");
  }, [screen, mailIntent, finishMail]);

  useEffect(() => {
    if (desktopWindow() === "chat" || shouldTryMcpApp() || location.protocol !== "http:" || location.hostname !== "localhost") return;
    const api = new URL(controlApiBase());
    if (api.protocol !== "http:" || api.hostname !== "localhost") return;
    const path = new URL("/api/control/office-console/poll", api);
    if (!documentInstance.current) {
      const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
      // Duplicated tabs can inherit sessionStorage. Reuse an identity only
      // when a browser navigation actually reloaded this document.
      const reloading = navigation?.type === "reload";
      const tabId = (reloading && getPreference(sessionStorage, tabKey)) || crypto.randomUUID();
      const raw = reloading && getPreference(sessionStorage, reloadKey);
      setPreference(sessionStorage, tabKey, tabId);
      removePreference(sessionStorage, reloadKey);
      documentInstance.current = { tabId, pageId: crypto.randomUUID(), restored: readReloadMarker(raw) };
    }
    const { tabId, pageId, restored } = documentInstance.current;
    let active = restored?.id;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let polling = false;
    let leaving = false;
    let missingRoute = false;
    if (restored && restored.expiresAt > Date.now() && restored.office) setIntent({ ...restored, resume: restored.office });

    async function poll() {
      if (abort.signal.aborted || leaving || polling) return;
      clearTimeout(timer);
      polling = true;
      let acknowledge = false;
      try {
        if (!currentScreen.current) return;
        if (restored && !restored.office && restored.expiresAt > Date.now() && receipt.current?.id !== restored.id) {
          // The new document has mounted the persisted fragment route.
          finish(restored.id);
        }
        const visible = document.visibilityState === "visible";
        const sent = visible ? receipt.current : undefined;
        const response = await fetch(path, {
          method: "POST", cache: "no-store", signal: AbortSignal.any([abort.signal, AbortSignal.timeout(2500)]),
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tabId, pageId, visible, focused: document.hasFocus(),
            desktop: desktopWindow() === "main" || undefined,
            inboxViewId: currentScreen.current === "office" ? inbox.current?.view_id ?? null : null,
            mailReaderId: currentScreen.current === "mail" ? mailReader.current : undefined, receipt: sent })
        });
        if (!response.ok) {
          missingRoute = response.status === 404 || response.status === 405;
          return;
        }
        const { command } = await response.json() as { command?: Command };
        if ((sent?.inbox || sent?.widget) && receipt.current === sent) receipt.current = undefined;
        if (abort.signal.aborted || !command || command.expiresAt <= Date.now()) return;
        if (command.id !== active && document.visibilityState === "visible") {
          active = command.id;
          if (command.action === "inbox") {
            try {
              const view = await controlInbox(inbox, command.operation, command.expiresAt);
              receipt.current = { id: active, status: "applied", inbox: view };
            } catch (error) {
              receipt.current = { id: active, status: "unavailable", message: error instanceof Error ? error.message.slice(0, 512) : "Inbox unavailable." };
            }
            acknowledge = true;
          } else if (command.action === "widget") {
            try {
              if (desktopWindow() !== "main") throw new Error("Widget actions require the main desktop window.");
              const widget = widgetHandler.current(command.operation);
              receipt.current = { id: active, status: "applied", widget };
            } catch (error) {
              receipt.current = { id: active, status: "unavailable", message: error instanceof Error ? error.message.slice(0, 512) : "Widget unavailable." };
            }
            acknowledge = true;
          } else if (command.action === "reload") {
            setPreference(sessionStorage, reloadKey, JSON.stringify({
              ...command, office: currentScreen.current === "office" ? resume.current?.() : undefined
            }));
            leaving = true;
            location.reload();
          } else if (command.action === "open_mail") {
            if (desktopWindow() === "main") {
              openMail();
              setMailIntent(command);
            } else finishMail(command.id, "Opening Mail requires the main desktop window.");
          } else {
            openOffice();
            setIntent(command);
          }
        }
      } catch {
        // The API process may restart independently of the console.
      } finally {
        polling = false;
        if (!abort.signal.aborted && !leaving) timer = setTimeout(poll, acknowledge ? 0 : missingRoute ? 5000 : 800);
      }
    }

    const wake = () => { void poll(); };
    const hide = () => { leaving = true; clearTimeout(timer); };
    const show = () => { leaving = false; wake(); };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    window.addEventListener("blur", wake);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    void poll();
    return () => {
      abort.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
      window.removeEventListener("blur", wake);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
    };
  }, [finish, finishMail, openMail, openOffice]);

  return { intent, finish, resume, inbox, mailIntent, finishMail, mailReader };
}

export type BrowserOfficeControl = ReturnType<typeof useBrowserOfficeControl>;
