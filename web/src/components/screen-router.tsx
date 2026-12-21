"use client";

import { ArrowLeft, Building2, Activity, ChartNoAxesColumn, Settings, Users, RefreshCw, Maximize2, LoaderCircle, ExternalLink } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ConsoleSelectionProvider, useConsoleSelection } from "./console-selection";
import { ConsoleShell } from "./console-shell";
import { FlowsShell } from "./flows-shell";
import { SubagentsShell } from "./subagents-shell";
import { AgentsShell } from "./agents-shell";
import { conversationKey } from "@/lib/activity";
import { commonCompanyId } from "@/lib/office";
import { useOfficePreferences } from "@/lib/office-preferences";
import { OfficeShell } from "./office-shell";
import { OfficeUsage, type UsageView } from "./office-usage";
import { ActivityShell } from "./activity-shell";
import { OfficeSettings } from "./office-settings";
import { isOfficeSection, isSettingsSection, type SettingsSection, type SettingsTarget } from "./settings-navigation";
import { getMcpAppClient, shouldTryMcpApp, subscribeMcpConsoleState } from "@/lib/mcp-app";
import { useBrowserOfficeControl } from "./browser-office-control";
import { applyWidgetOperation } from "./office-widget-control";
import { desktopConversationHash, desktopWindow, readDesktopConversation, type DesktopConversation, type DesktopWindow } from "@/lib/desktop-console";
import { MailRoom } from "./mail-room";
import { MailRoomPreview } from "./mail-room-preview";
import { NotificationWidget } from "./notification-widget";
import { useMailRoom } from "@/lib/mail-room";
import { TelegramRoom, TelegramRoomPreview } from "./telegram-room";
import { useTelegramRoom } from "@/lib/telegram-room";
import { CalendarRoom, CalendarRoomPreview } from "./calendar-room";
import { useCalendarRoom } from "@/lib/calendar-room";
import { TeamsRoom, TeamsRoomPreview } from "./teams-room";
import { StreamerMessageRoom } from "./streamer-messages";
import { SystemRoomPreview } from "./system-room";
import { LiveUpdates } from "./live-updates";
import { useRelay } from "@/lib/relay";
import { useTeamsRoom } from "@/lib/teams-room";
import { DesktopNavigation, isDesktopDestination, type DesktopDestination } from "./desktop-navigation";
import type { MailConsoleTarget } from "../../../mcp/agent-control/src/office-console-protocol";

type Screen = "relay" | "telegram" | "mail" | "calendar" | "teams" | "office" | "conversations" | "activity" | "usage" | "console" | "subagents" | SettingsSection;

export function ScreenRouter() {
  const [screen, setScreen] = useState<Screen | null>(null);
  const [usageView, setUsageView] = useState<UsageView>("tokens");
  const [desktop, setDesktop] = useState<DesktopWindow>();
  const [desktopChat, setDesktopChat] = useState<DesktopConversation>();
  const [desktopMail, setDesktopMail] = useState<MailConsoleTarget>();
  const { streamerMode } = useOfficePreferences();
  const mail = useMailRoom(desktop === "main");
  const telegram = useTelegramRoom(desktop === "main");
  const calendar = useCalendarRoom(desktop === "main", screen === "calendar");
  const teams = useTeamsRoom(desktop === "main");
  const relay = useRelay(desktop === "main", screen === "relay");
  const [sceneRequest, setSceneRequest] = useState<{ outside: boolean }>();
  const finishSceneRequest = useCallback(() => setSceneRequest(undefined), []);
  const lastSettingsSection = useRef<SettingsSection>(shouldTryMcpApp() ? "agents" : "settings");
  const previousScreen = useRef<Exclude<Screen, SettingsSection>>(shouldTryMcpApp() ? "subagents" : "office");
  const lastConversation = useRef<DesktopConversation>({});
  const selectScreen = useCallback((next: Screen) => {
    if (isSettingsSection(next)) lastSettingsSection.current = next;
    else previousScreen.current = next;
    setScreen(next);
  }, []);
  const navigate = useCallback((next: Screen) => {
    setDesktopMail(undefined);
    if (next === "usage") setUsageView("tokens");
    selectScreen(next);
    try { window.location.hash = `/${next}`; } catch { /* Opaque host. */ }
  }, [selectScreen]);
  const selectReport = (report: UsageView) => {
    setUsageView(report);
    try { window.location.hash = report === "tokens" ? "/usage" : "/usage/" + report; } catch { /* Opaque host. */ }
  };
  const openOffice = useCallback(() => navigate("office"), [navigate]);
  const openMail = useCallback(() => navigate("mail"), [navigate]);
  const openMailMessage = useCallback((messageId: string, connectionId: string) => {
    openMail();
    setDesktopMail({ messageId, connectionId });
  }, [openMail]);
  const browserOffice = useBrowserOfficeControl(screen, openOffice, openMail, action => {
    if (action.widget === "teams") {
      if (teams.query.isError || !teams.query.data?.connections.some(connection => connection.status === "ready" || connection.status === "partial")) {
        throw new Error(streamerMode ? "Pending messages unavailable." : "Teams has no loaded connection in this desktop.");
      }
      return applyWidgetOperation(action, {
        pending: teams.widgetPending,
        metadata: message => ({ id: message.id, author: message.author, conversation: message.conversation.name, receivedAt: message.createdAt }),
        markSeen: teams.markSeen,
        markAllSeen: teams.markAllSeen,
      }, streamerMode);
    }
    if (telegram.query.isError || telegram.query.data?.status !== "connected" || telegram.query.data.unread?.status === "unavailable") {
      throw new Error(streamerMode ? "Pending messages unavailable." : "Telegram has no loaded unread messages source in this desktop.");
    }
    return applyWidgetOperation(action, {
      pending: telegram.widgetPending,
      metadata: message => ({ id: message.id, author: message.author, conversation: message.chatTitle, receivedAt: message.at }),
      markSeen: telegram.markSeen,
      markAllSeen: telegram.markAllSeen,
    }, streamerMode);
  });
  const openDesktopChat = useCallback((target: DesktopConversation) => {
    lastConversation.current = target;
    setDesktopChat(target);
    selectScreen("conversations");
    window.location.hash = desktopConversationHash(target);
  }, [selectScreen]);
  const recordDesktopChat = useCallback((target: DesktopConversation) => {
    lastConversation.current = target;
    window.history.replaceState(window.history.state, "", desktopConversationHash(target));
  }, []);
  const navigateSettings = (target: SettingsTarget) => {
    if (target !== "back") return navigate(target);
    const previous = previousScreen.current;
    if (previous === "conversations") return openDesktopChat(lastConversation.current);
    if (previous === "usage") {
      selectScreen("usage");
      selectReport(usageView);
      return;
    }
    navigate(previous);
  };
  const navigateDesktop = useCallback((next: DesktopDestination) => {
    if (next === "building" || next === "office") {
      setSceneRequest({ outside: next === "building" });
      openOffice();
    } else if (next === "conversations") {
      if (window.location.hash.split("?")[0] !== "#/conversations") openDesktopChat(lastConversation.current);
    } else if (next === "settings") navigate(lastSettingsSection.current);
    else navigate(next);
  }, [navigate, openOffice, openDesktopChat]);
  useEffect(() => {
    if (desktop !== "main") return;
    const onCommand = (event: Event) => {
      if (event instanceof CustomEvent && isDesktopDestination(event.detail)) navigateDesktop(event.detail);
    };
    window.addEventListener("agent-control:navigate", onCommand);
    return () => window.removeEventListener("agent-control:navigate", onCommand);
  }, [desktop, navigateDesktop]);
  useEffect(() => {
    const mode = desktopWindow();
    setDesktop(mode);
    const syncScreen = () => {
      const { hash, search } = window.location;
      const route = mode ? hash.slice(2).split("?")[0] : hash.slice(2);
      if (mode === "chat" || (mode === "main" && route === "conversations")) {
        lastConversation.current = readDesktopConversation(hash);
        setDesktopChat(lastConversation.current);
        selectScreen("conversations");
        return;
      }
      if (mode === "main" && (route === "teams" || route === "calendar" || route === "mail" || route === "telegram" || route === "relay")) selectScreen(route);
      else if (route === "flows" || route === "console" || route === "agents" || route === "subagents") selectScreen(route);
      else if (!shouldTryMcpApp() && (route === "office" || (!hash && !new URLSearchParams(search).has("run_id")))) selectScreen("office");
      else if (!shouldTryMcpApp() && (route === "activity" || isOfficeSection(route))) selectScreen(route);
      else if (!shouldTryMcpApp() && (route === "usage" || route === "usage/cache" || route === "usage/limits")) {
        setUsageView(route === "usage/cache" ? "cache" : route === "usage/limits" ? "limits" : "tokens");
        selectScreen("usage");
      }
      else selectScreen("subagents");
    };
    syncScreen();
    const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    if (mode === "main" && navigation?.type !== "reload" && window.location.hash === "#/office") {
      setSceneRequest({ outside: true });
    }
    let lastCommand: string | undefined;
    const unsubscribe = subscribeMcpConsoleState(state => {
      const selection = state.console;
      const key = selection?.command_id ?? selection?.panel_id;
      if (key && key !== lastCommand && selection?.screen) { lastCommand = key; selectScreen(selection.screen); }
    });
    window.addEventListener("hashchange", syncScreen);
    window.addEventListener("popstate", syncScreen);
    return () => {
      unsubscribe();
      window.removeEventListener("hashchange", syncScreen);
      window.removeEventListener("popstate", syncScreen);
    };
  }, [selectScreen]);

  if (!screen) return null;
  const fullConsole = screen === "console";
  const settings = isSettingsSection(screen);
  const navigation = screen === "usage" ? <nav className="screen-navigation usage-navigation" aria-label="Machiya screens">
    <button className="screen-navigation-link" type="button" onClick={openOffice}><ArrowLeft size={16} />Offices</button>
    <ConnectionIndicator /><RefreshButton labeled={false} />
    <button className="screen-navigation-link" aria-label="Settings" title="Settings" type="button" onClick={() => navigate(lastSettingsSection.current)}><Settings size={16} /></button>
  </nav> : <nav aria-label="Machiya screens" className={screen === "office" ? "office-view-picker" : "screen-navigation"}>
    <strong>{screen === "activity" || screen === "office" ? <span className="activity-brand">Machiya</span> : settings ? "Settings" : fullConsole ? "Full Console" : "Subagents"}</strong>
    {/* Fragment routes keep the single embedded MCP resource loaded.
        Every screen is eagerly bundled, and only the active one mounts. */}
    <div className="screen-navigation-actions"><ConnectionIndicator /><RefreshButton labeled={screen === "office"} />
      <div className="screen-navigation-group" role="group" aria-label="Console views">
        {screen === "office" && <button className="screen-navigation-link" type="button" onClick={() => navigate("usage")}><ChartNoAxesColumn size={16} />Usage</button>}
        {screen !== "activity" && (shouldTryMcpApp() ? <BrowserConsoleButton screen="activity" /> :
          <button className="screen-navigation-link" type="button" onClick={() => navigate("activity")}><Activity size={16} />Activity</button>)}
        {screen !== "office" && (shouldTryMcpApp() ? <BrowserConsoleButton screen="office" /> :
          <button className="screen-navigation-link" type="button" onClick={() => navigate("office")}><Building2 size={16} />Offices</button>)}
        {screen !== "subagents" ? <button className="screen-navigation-link" onClick={() => navigate("subagents")} type="button"><Users className="size-4" />Subagents</button> : null}
        {!fullConsole ? <button className="screen-navigation-link" onClick={() => navigate("console")} type="button">Full Console</button> : null}
      </div>
      <button className="screen-navigation-link" aria-label="Settings" title="Settings" aria-current={settings ? "page" : undefined} onClick={() => navigate(lastSettingsSection.current)} type="button"><Settings className="size-4" />{screen === "office" && "Settings"}</button>
      <BrowserConsoleButton screen={screen} />
    </div>
  </nav>;
  const office = screen === "office" || screen === "conversations";
  const privateMessages = streamerMode && (screen === "telegram" || screen === "teams");
  const messagesPending = teams.widgetPending.length > 0 || telegram.widgetPending.length > 0;
  return (
    <ConsoleSelectionProvider>
      <div className="agent-control-app" data-screen={privateMessages ? "messages" : screen} data-desktop={desktop} data-settings={settings || undefined}
        data-platform={desktop && window.__AGENT_CONTROL_PLATFORM__}>
        {desktop === "main" && !settings && <DesktopNavigation screen={screen} onNavigate={navigateDesktop} streamerMode={streamerMode} unreadCounts={{
          teams: teams.unread.size,
          mail: mail.query.data?.connections.reduce((n, item) => n + item.messages.filter(message => message.unread).length, 0),
          telegram: telegram.query.data?.chats.reduce((n, item) => n + item.unread, 0)
        }} />}
        {!desktop && screen !== "office" && (!settings || shouldTryMcpApp()) && navigation}
        <div className="agent-control-screen">
          {screen === "relay" ? <LiveUpdates relay={relay} onOpen={navigateDesktop}/> :
           privateMessages ? <StreamerMessageRoom pending={messagesPending} onBack={() => navigateDesktop("building")}/> :
           screen === "telegram" ? <TelegramRoom room={telegram} onBack={() => navigateDesktop("building")} /> :
           screen === "mail" ? <MailRoom room={mail} onBack={() => navigateDesktop("building")}
             message={desktopMail} intent={browserOffice.mailIntent} finishMail={browserOffice.finishMail} mailReader={browserOffice.mailReader} /> :
           screen === "calendar" ? <CalendarRoom room={calendar} streamerMode={streamerMode}/> : screen === "teams" ? <TeamsRoom room={teams} onBack={() => navigateDesktop("building")} /> :
           isOfficeSection(screen) ? <OfficeSettings section={screen} onSelect={navigateSettings} desktop={desktop === "main"}/>
           : screen === "usage" ? <OfficeUsage selection={{}} navigation={{ report: usageView, select: selectReport }} /> : office ? <OfficeShell navigation={!desktop && navigation}
            widgets={desktop === "main" ? [
              { id: "calendar", label: "Calendar", minWidth: 1, content: <CalendarRoomPreview room={calendar} streamerMode={streamerMode} onOpen={() => navigate("calendar")}/> },
              { id: "notifications", label: "Notifications", content: <NotificationWidget telegram={telegram} teams={teams} mail={mail} streamerMode={streamerMode}
                onOpen={navigate} onOpenMail={openMailMessage}/> },
              { id: "telegram", label: streamerMode ? "Messages" : "Telegram", domId: streamerMode ? "messages-1" : undefined,
                content: <TelegramRoomPreview room={telegram} streamerMode={streamerMode} onOpen={() => navigate("telegram")}/> },
              { id: "mail", label: "Mail", content: <MailRoomPreview room={mail} onOpen={openMail} onOpenMessage={openMailMessage}/> },
              { id: "system", label: "System", content: <SystemRoomPreview /> },
              { id: "teams", label: streamerMode ? "Messages" : "Teams", domId: streamerMode ? "messages-2" : undefined,
                content: <TeamsRoomPreview room={teams} streamerMode={streamerMode} onOpen={() => navigate("teams")}/> },
            ] : undefined}
            onOpenConversation={() => navigate("subagents")} browser={desktop === "chat" ? undefined : browserOffice}
            desktop={desktop ? { mode: desktop, chat: screen === "conversations" ? desktopChat ?? {} : undefined, sceneRequest,
              finishSceneRequest, openChat: openDesktopChat, recordChat: recordDesktopChat, openOffice } : undefined} /> : screen === "activity" ? <ActivityShell onOpenConversation={() => navigate("subagents")}
              onOpenChat={desktop === "main" ? item => openDesktopChat({
                companyId: item.location?.companyId ?? commonCompanyId, conversationKey: conversationKey(item)
              }) : undefined}/> : screen === "flows" ? <FlowsShell onNavigate={navigateSettings} /> : screen === "agents" ? <AgentsShell onNavigate={navigateSettings} /> : fullConsole ? <ConsoleShell onOpenConversation={() => navigate("subagents")} /> : <SubagentsShell />}
        </div>
      </div>
    </ConsoleSelectionProvider>
  );
}

function ConnectionIndicator() {
  const { connection } = useConsoleSelection();
  const label = connection === "live" ? "Live" : connection === "connecting" ? "Connecting" : "Offline";
  return <span role="status" className="screen-connection" data-state={connection} title={label}>
    <span aria-hidden="true" className="connection-dot" />
    <span className="connection-label">{label}</span>
  </span>;
}

function RefreshButton({ labeled }: { labeled: boolean }) {
  const { refreshCurrentScreen } = useConsoleSelection();
  return <button type="button" className="screen-navigation-link" aria-label="Refresh" title="Refresh" onClick={refreshCurrentScreen}><RefreshCw className="size-4" />{labeled && "Refresh"}</button>;
}

function BrowserConsoleButton({ screen }: { screen: string }) {
  const { selectedRunId, selectedFlowId } = useConsoleSelection();
  const [opening, setOpening] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!shouldTryMcpApp()) return null;
  const global = screen === "activity" || screen === "office";
  const label = screen === "office" ? "Offices" : "Activity";
  const title = screen === "office" ? "Open offices in browser" : "Open global activity in browser";
  const open = async () => {
    setOpening(true);
    setFailed(false);
    try {
      const client = await getMcpAppClient();
      if (!client) throw new Error("Console unavailable");
      await client.callTool("agent_control_console_open_browser", { screen, ...(!global && screen !== "agents" && selectedRunId ? { run_id: selectedRunId } : {}), ...(screen === "flows" && selectedFlowId ? { flow_id: selectedFlowId } : {}) });
    } catch {
      setFailed(true);
    } finally { setOpening(false); }
  };
  return <>
    {failed ? <span role="status" className="text-xs text-ink-400">Could not open browser. Try again.</span> : null}
    <button type="button" className="screen-navigation-link" aria-label={global ? title : "Full screen"} title={global ? title : "Open all runs in your browser"} disabled={opening} onClick={() => void open()}>
      {opening ? <LoaderCircle className="size-4 animate-spin" /> : global ? <><ExternalLink size={14} />{label}</> : <Maximize2 className="size-4" />}
    </button>
  </>;
}
