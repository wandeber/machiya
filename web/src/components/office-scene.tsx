"use client";

import { useMemo, useState, type ComponentProps, type CSSProperties, type ReactNode } from "react";
import { sourceNames, stateNames, type ActivityDelivery } from "@/lib/activity";
import { projectDirectory } from "@/lib/office";
import { Furnishings } from "./office-furnishings";
import { AgentCharacter } from "./agent-character";
import { OfficeDoor } from "./office-door";
import { OfficeTaskBoard } from "./office-task-board";
import { OfficeCoffee } from "./office-coffee";
import { useBreaks } from "./office-breaks";
import { useOfficeMotion, useTraveler, type DoorTurn, type Journey, type SceneMember } from "./office-motion";
import { useOfficeDeliveries } from "./office-deliveries";
import styles from "./office-scene.module.css";

export type { SceneMember } from "./office-motion";

const statusColors: Record<SceneMember["state"], string> = {
  working: "#9fefb6",
  waiting: "#ffcb8a",
  quota: "#9bd5f7",
  queued: "#ddbeff",
  completed: "#b3d8ff",
  failed: "#ffa9a3",
  stopped: "#e4cdc1",
  paused: "#f1d7a5",
  unknown: "#d0c0b9",
  idle: "#d9cdbe",
};

type Theme = "audio" | "gallery" | "studio";

function BackWall({ theme }: { theme: Theme }) {
  return (
    <svg className={styles.wall} viewBox="0 0 400 105" preserveAspectRatio="none" shapeRendering="crispEdges" aria-hidden="true">
      <path fill="#4b3847" d="M0 0h400v105H0z" />
      <path fill="#594354" d="M0 10h400v2H0zM0 88h400v4H0zM16 19h2v63h-2zM279 17h2v65h-2zM389 12h2v70h-2z" />
      <path fill="#3b2e3a" d="M0 0h400v7H0zM0 92h400v13H0zM16 23h260v63H16z" />
      <path fill="#211f31" d="M23 15h244v66H23z" />
      <path fill="#293b56" d="M28 20h234v55H28z" />
      <path fill="#34435f" d="M28 41h234v34H28z" />
      <path fill="#516079" d="M28 54h234v21H28z" />
      <path fill="#69758a" d="M28 61h234v14H28z" />
      <path fill="#5b6684" d="M35 32h19v2H35zM45 35h24v2H45zM119 27h17v2h-17zM121 39h42v2h-42zM211 30h25v2h-25zM222 33h34v2h-34z" />

      <path fill="#b7bbcc" d="M76 25h2v2h-2zM106 36h2v2h-2zM157 22h2v2h-2zM199 42h2v2h-2zM242 24h2v2h-2z" />
      <path fill="#465970" d="M28 69h7v-8h8v-4h18v7h8v-12h11v-5h7v5h5v13h9v-7h16v6h12v-8h6v-8h7v8h6v12h17v-8h11v-5h13v9h12v-14h8v-4h10v4h5v15h10v-8h18v-4h10v22H28z" />
      <path fill="#263a50" d="M28 72h24v-9h9v-7h7v20h11v-8h12v-6h10v-9h6v-6h3v6h6v9h3v12h22v-9h5v-6h14v6h4v11h17v-6h11v-7h15v12h13v-10h18v-8h15v7h9v13H28z" />
      <path fill="#f5cb92" d="M56 67h3v2h-3zM104 60h3v2h-3zM111 64h3v2h-3zM104 70h3v2h-3zM149 63h3v2h-3zM154 69h3v2h-3zM196 68h3v2h-3zM241 63h3v2h-3zM247 68h3v2h-3z" />
      <path fill="#75889a" d="M30 22h39v2H30zM111 22h17v2h-17zM192 22h21v2h-21z" />
      <path fill="#946d61" d="M23 15h244v4H23zM103 18h5v62h-5zM185 18h5v62h-5zM19 76h251v5H19z" />
      <path fill="#b68c75" d="M23 15h244v2H23zM103 19h2v57h-2zM185 19h2v57h-2zM19 76h251v2H19z" />
      <path fill="#906c64" d="M0 92h400v3H0z" />
      <path fill="#654a50" d="M0 98h400v4H0z" />
      <path fill="#362c3b" d="M0 102h400v3H0z" />
      <path fill="#382c3b" d="M339 31h47v44h-47zM333 80h56v4h-56z" />
      <path fill="#9c765f" d="M336 27h47v43h-47zM333 77h56v3h-56z" />
      <path fill="#d3a782" d="M336 27h47v2h-47zM333 77h56v1h-56z" />
      <path fill="#292e41" d="M340 31h39v35h-39z" />
      {theme === "gallery" ? <>
        <path fill="#6e597b" d="M341 32h37v33h-37z" />
        <path fill="#ca7e70" d="M341 43h37v22h-37z"/>
        <path fill="#e99c75" d="M341 48h37v17h-37z"/>
        <path fill="#ffda91" d="M362 37h7v2h2v7h-2v2h-7v-2h-2v-7h2zM344 39h10v2h-10z"/>
        <path fill="#554365" d="M341 49h3v-3h3v-3h5v3h3v3h3v3h4v3h3v-3h3v-3h3v-2h3v-3h4v21h-37z"/>
        <path fill="#343347" d="M341 52h4v2h4v2h4v2h5v2h5v-2h5v-2h6v-2h4v11h-37z"/>
      </> : theme === "audio" ? <>
        <path fill="#3f3459" d="M341 32h37v33h-37z"/>
        <path fill="#97d7c6" d="M345 47h2v5h-2zM349 41h2v17h-2zM353 44h2v11h-2zM357 47h2v4h-2zM361 42h2v13h-2zM365 36h2v25h-2zM369 42h2v13h-2zM373 46h2v6h-2z"/>
        <path fill="#dba88b" d="M345 36h7v2h-7zM370 60h5v2h-5z"/>
      </> : <>
      <path fill="#687b75" d="M344 61h31v1h-31zM344 38h1v24h-1z" />
      <path fill="#84bd9f" d="M347 55h6v-4h8v2h5v-8h5v-5h4v2h-2v5h-5v8h-9v-2h-4v4h-8z" />
      <path fill="#e9bb8d" d="M350 37h7v2h-7zM350 41h4v2h-4z" />
      </>}
      <path fill="#1f2937" d="M37 71h20v7H37zM223 71h23v7h-23z" />
      <path fill="#ac8067" d="M38 70h18v2H38zM224 70h21v2h-21z" />
      <path fill="#87a777" d="M42 67h3v3h-3zM49 66h3v4h-3zM226 67h4v3h-4zM232 65h3v5h-3zM240 66h3v4h-3z" />
      <path fill="#ad7f69" d="M41 72h13v4H41zM226 72h17v4h-17z" />
      <path fill="#d5a180" d="M41 72h13v1H41zM226 72h17v1h-17z" />
      <path fill="#372b38" d="M298 6h4v14h-4zM286 20h28v4h3v9h-34v-9h3z" />
      <path fill="#a97767" d="M299 7h2v13h-2zM288 21h24v4h3v5h-30v-5h3z" />
      <path fill="#e4a77b" d="M290 21h20v2h-20zM285 28h30v3h-30z" />
      <path fill="#ffe0a7" d="M289 31h22v2h-22zM298 34h4v2h-4z" />
    </svg>
  );
}

function CoffeeCounter() {
  return (
    <svg className={styles.coffeeCounter} viewBox="0 0 116 82" shapeRendering="crispEdges" aria-hidden="true">
      <path fill="#4f353a" d="M7 68h103v7H7zM10 75h97v3H10z" opacity=".55" />
      <path fill="#362c36" d="M8 32h100v42h-9v4h-6v-4H23v4h-6v-4H8z" />
      <path fill="#674652" d="M11 38h94v33H11z" />
      <path fill="#86595e" d="M14 41h43v27H14zM60 41h42v10H60zM60 54h42v14H60z" />
      <path fill="#9c6e6e" d="M14 41h43v2H14zM60 41h42v2H60zM60 54h42v2H60z" />
      <path fill="#64424e" d="M16 65h39v3H16zM62 65h38v3H62zM62 49h38v2H62z" />
      <path fill="#ebbe87" d="M49 50h3v8h-3zM76 46h12v2H76zM76 59h12v2H76z" />
      <path fill="#ad7a65" d="M6 31h104v8H6z" />
      <path fill="#dca884" d="M6 30h104v4H6z" />
      <path fill="#382b35" d="M19 4h37v3h3v24H17V7h2zM73 19h14v11H70v-8h3z" />
      <path fill="#ad6457" d="M19 8h38v21H19z" />
      <path fill="#e5a487" d="M21 6h33v2H21zM20 9h3v17h-3z" />
      <path data-coffee-outlet="" fill="#4c3942" d="M23 16h27v12H23z" />
      <path fill="#e4cfb3" d="M26 12h15v2H26zM32 17h8v2h-8zM29 22h12v5H29zM41 23h3v3h-3z" />
      <path fill="#ecc786" d="M48 11h5v4h-5zM72 23h13v6H72z" />
      <path fill="#806045" d="M72 25h13v1H72z" />
      <path fill="#7fad76" d="M95 9h4v4h4v4h-3v4h-4v-3h-4v-4h4z" />
      <path fill="#59785e" d="M89 12h4v4h5v6h-3v-3h-3v-3h-3z" />
      <path fill="#b48771" d="M92 20h11v3h-2v6h-7v-6h-2z" />
      <path className={styles.steam} fill="#f4dfcf" d="M35 17h2v-3h-2v-3h-2v4h2z" />
      <path className={styles.steamSmall} fill="#f4dfcf" d="M77 21h2v-4h-2v-3h-2v4h2z" />
    </svg>
  );
}

function OfficeRouter({ active, label, onOpen }: { active: boolean; label?: string; onOpen?: () => void }) {
  const Tag = onOpen ? "button" : "div";
  return (
    <Tag className={styles.router} data-network-active={active || undefined} aria-hidden={!onOpen || undefined}
      {...(onOpen ? { type: "button", title: label, "aria-label": label, onClick: onOpen } : {})}>
      <svg viewBox="0 0 42 39" shapeRendering="crispEdges">
        <path className={styles.routerSignal} fill="#97f4d0" d="M16 5h10v2H16zM12 9h4v2h-4zM26 9h4v2h-4zM18 11h6v2h-6zM16 13h2v2h-2zM24 13h2v2h-2zM20 16h2v2h-2z" />
        <path fill="#252a37" d="M7 10h4v2h2v15H9V14H7zM31 12h2v-2h3v4h-1v13h-4z" />
        <path fill="#90aaa5" d="M8 11h2v3H8zM10 14h2v12h-2zM33 11h2v3h-2zM32 14h2v12h-2z" />
        <path fill="#352936" d="M3 32h36v3H26v4H16v-4H3z" />
        <path fill="#aa8269" d="M3 32h36v2H3z" />
        <g data-office-router="">
          <path fill="#252c3b" d="M8 22h26v2h4v3h2v4h-3v2H5v-2H2v-4h2v-3h4z" />
          <path fill="#658882" d="M8 23h26v2h4v3H4v-3h4z" />
          <path fill="#a2b9a2" d="M8 23h26v1H8zM5 26h32v1H5z" />
          <path fill="#3e515d" d="M5 28h32v3H5z" />
          <path fill="#243841" d="M8 28h12v2H8zM10 25h10v1H10z" />
          <path fill="#9ee7ae" d="M24 28h2v2h-2z" />
          <path className={styles.routerLed} fill="#99ffe5" d="M28 28h2v2h-2zM32 28h2v2h-2z" />
        </g>
      </svg>
    </Tag>
  );
}

function MonitorNotice({ x, y }: { x: number; y: number }) {
  return <g transform={`translate(${x} ${y})`} data-monitor-incoming="">
    <path d="M-2-2h24v16H-2z" fill="#263048"/>
    <path d="M0 0h20v12H0z" fill="#ffc76d"/>
    <path d="M1 1h18l-9 7z" fill="#fff5c3"/>
    <path d="m1 1 9 7 9-7" fill="none" stroke="#985747" strokeWidth="1.5"/>
  </g>;
}

function Desk({ state, variant = 0, notice }: { state?: SceneMember["state"]; variant?: number; notice?: boolean }) {
  const screenColor = state ? statusColors[state] : "#8198a4";
  return (
    <svg className={styles.desk} viewBox="0 0 138 64" shapeRendering="crispEdges" aria-hidden="true">
      <path fill="#4e3541" d="M4 53h130v7H4zM9 60h120v3H9z" opacity=".48" />
      <path fill="#372c3a" d="M7 34h124v16h-9v11h-8V46H24v15h-9V50H7z" />
      <path fill="#865b58" d="M14 46h10v12H14zM114 46h10v12h-10z" />
      <path fill="#b97e69" d="M16 45h3v12h-3zM116 45h3v12h-3z" />
      <path fill="#a36d5f" d="M7 38h124v10H7z" />
      <path fill="#ddb18b" d="M10 32h118v3h5v6H5v-6h5z" />
      <path fill="#f0c4a0" d="M10 32h118v2H10zM5 38h128v2H5z" />
      <path fill="#b58167" d="M8 40h122v2H8z" />
      <path fill="#bc9277" d="M86 34h15v1H86zM107 36h14v1h-14z" />
      <g transform={variant % 4 === 3 ? "translate(2 5)" : undefined}>
        <path fill="#423e51" d="M14 1h35v3h2v28H12V4h2zM23 32h17v5H23z" />
        <path fill={variant % 2 ? "#a98ba2" : "#789496"} d="M14 2h35v4H14zM14 5h3v22h-3z" />
        <path fill="#202f41" d="M17 6h29v20H17z" />
        <path fill="#334a5a" d="M18 7h27v2H18zM18 24h27v1H18z" />
        <path fill={screenColor} d="M20 11h6v2h-6zM20 16h11v2H20zM43 28h3v2h-3z" />
        <path className={state === "working" ? styles.terminal : undefined} fill={screenColor} d="M28 11h10v2H28zM34 16h7v2h-7zM20 21h14v2H20z" opacity=".5" />
        {notice && <MonitorNotice x={22} y={9} />}
      </g>
      {variant % 3 === 0 && <path fill="#876685" d="M106 29h10v8h-10zM116 30h3v5h-3z" />}
      {variant % 3 === 1 && <g>
        <path fill="#657e78" d="M106 33h17v4h-17z" />
        <path fill="#e4c69f" d="M107 34h16v1h-16z" />
        <path fill="#8c617b" d="M108 29h13v4h-13z" />
        <path fill="#e4c69f" d="M109 30h12v1h-12z" />
      </g>}
      {variant % 3 === 2 && <g>
        <path fill="#434352" d="M107 27h13v2h2v8h-5v-6h-6v6h-5v-8h1z" />
        <path fill="#86a59a" d="M108 27h11v2h-11zM106 33h3v4h-3zM119 33h3v4h-3z" />
      </g>}
    </svg>
  );
}

function LaptopDesk({ state, notice }: { state?: SceneMember["state"]; notice?: boolean }) {
  // A steel trestle, a slim birch top and a hinged laptop with a trackpad.
  const glow = state ? statusColors[state] : "#607589";
  return <svg className={styles.desk} viewBox="0 0 138 64" aria-hidden="true" shapeRendering="crispEdges">
    <path d="M10 55h118v5H10zM15 60h107v3H15z" fill="#36283f" opacity=".45"/>
    <path d="M19 39h9v17h9v5H12v-5h7zm91 0h9v17h7v5h-25v-5h9zM26 48h87v4H26z" fill="#302b43"/>
    <path d="M21 41h5v16h8v2H15v-2h6zm91 0h5v16h6v2h-19v-2h8z" fill="#6a91a1"/>
    <path d="M23 45h2v11h-2zm91 0h2v11h-2z" fill="#abd4cd"/>
    <path d="M9 34h120v8h-4v3H13v-3H9z" fill="#322f45"/>
    <path d="M12 32h113v3h4v5H9v-5h3z" fill="#d89462"/>
    <path d="M12 32h113v3H12zM9 36h120v2H9z" fill="#f3c586"/>
    <path d="M11 40h116v2H11z" fill="#975550"/>
    <path d="M16 12h42v2h2v17l15 5v3H18v-3l1-3-5-19h2z" fill="#24263a"/>
    <path d="M16 14h42v17H20z" fill="#86a4b7"/>
    <path d="M19 16h37v13H22z" fill="#17283c"/>
    <path d="M22 33h38l11 3H23z" fill="#b9cfde"/>
    <path d="M30 33h24l7 2H30zM42 36h10v1H42z" fill="#536785"/>
    <path d="M20 37h53v1H20z" fill="#7494b1"/>
    <path d="M24 19h8v2h-8zM26 23h18v2H26z" fill={glow}/>
    <path className={state === "working" ? styles.terminal : undefined} d="M35 19h9v2h-9zM46 23h5v2h-5z" fill={glow}/>
    {notice && <MonitorNotice x={28} y={16} />}
    <path d="M108 31h12v5h-12z" fill="#63799d"/><path d="M110 32h8v2h-8z" fill="#9bd1db"/>
  </svg>;
}

function Succulent() {
  return (
    <svg className={styles.succulent} viewBox="0 0 26 34" shapeRendering="crispEdges" aria-hidden="true">
      <path fill="#4f3542" d="M2 28h22v4H2z" opacity=".65" />
      <path fill="#354d47" d="M11 1h4v4h3v7h5v5h-7v4h-5v-4H4v-5h5V6h2z" />
      <path fill="#7ea975" d="M12 2h3v5h2v7h-3v4h-2v-7h-2V6h2zM5 12h4v4h3v2H8v-2H5zM19 12h3v3h-4v3h-3v-2h4z" />
      <path fill="#382f3e" d="M4 19h18v5h-2v7H6v-7H4z" />
      <path fill="#b18568" d="M6 20h14v3H6zM8 24h10v5H8z" />
      <path fill="#e5bd8d" d="M7 20h12v1H7zM8 24h2v4H8z" />
    </svg>
  );
}

function LoungeBench() {
  return (
    <svg className={styles.loungeBench} viewBox="0 0 124 54" shapeRendering="crispEdges" aria-hidden="true">
      <path fill="#4f353a" d="M4 44h96v7H4z" opacity=".55" />
      <path fill="#352c3a" d="M15 5h74v4h4v11h7v24h-8v6h-8v-6H20v6h-8v-6H4V20h7V9h4z" />
      <path fill="#52796f" d="M17 8h70v4h3v18H14V12h3zM7 23h10v16H7zM87 23h10v16H87z" />
      <path fill="#7ea28b" d="M17 8h70v3H17zM17 11h3v17h-3zM84 11h3v17h-3zM7 23h10v3H7zM87 23h10v3H87z" />
      <path fill="#3e5855" d="M50 11h3v16h-3zM17 28h70v11H17zM7 40h90v3H7z" />
      <path fill="#71927d" d="M20 30h29v6H20zM54 30h30v6H54z" />
      <path fill="#b78b71" d="M13 44h6v4h-6zM85 44h6v4h-6z" />
      <path fill="#d0a68d" d="M22 18h15v3h3v9H21v-9h1z" />
      <path fill="#f2c59b" d="M23 18h13v2H23zM22 21h2v7h-2z" />
      <path fill="#9c7480" d="M63 17h14v4h3v9H61v-9h2z" />
      <path fill="#bc95a0" d="M63 17h14v2H63zM62 21h2v7h-2z" />
      <path fill="#382c3b" d="M103 35h18v6h-3v9h-3v-9h-6v9h-3v-9h-3z" />
      <path fill="#c39c76" d="M103 35h18v3h-18z" />
      <path fill="#6b7f81" d="M107 31h12v4h-12z" />
      <path fill="#e6c19a" d="M108 32h11v1h-11z" />
      <path fill="#d4b8a4" d="M108 26h6v5h-6zM114 27h2v2h-2z" />
    </svg>
  );
}

function LeadMark() {
  return (
    <svg className={styles.leadMark} viewBox="0 0 15 13" shapeRendering="crispEdges" aria-hidden="true">
      <path fill="#4a2d32" d="M0 3h4v2h2V0h3v5h2V3h4v8h-1v2H1v-2H0z" />
      <path fill="#f2ba62" d="M1 4h2v2h4V1h1v5h4V4h2v6H1zM2 11h11v1H2z" />
      <path fill="#ffe5a1" d="M1 4h2v2H1zM6 4h3v3H6zM12 4h2v2h-2zM2 8h11v1H2z" />
      <path fill="#ae704b" d="M7 8h1v2H7z" />
    </svg>
  );
}

function Nameplate({ member, stateLabel }: { member: SceneMember; stateLabel?: string }) {
  const model = member.model?.replace(/^[^/]+\//, "");
  const caption = model || (member.session && sourceNames[member.session.source]);
  const folder = member.name === member.session?.project || projectDirectory(member.name) || member.name.startsWith("~/");
  return (
    <span className={styles.nameplate} data-speaking={member.signal?.kind}>
      <span className={styles.name}>
        {member.lead && <LeadMark />}
        <span className={folder ? "truncate-start" : styles.memberName}>{member.name}</span>
        {member.lead && <span className="sr-only">Team lead</span>}
      </span>
      {stateLabel && caption && <span className={styles.source}>{caption}</span>}
      {stateLabel && member.state !== "working" && member.state !== "idle" && <span className={styles.status}>{stateLabel}</span>}
    </span>
  );
}

function Signal({ member }: { member: SceneMember }) {
  const signal = member.signal!;
  const speech = signal.kind === "talk" || signal.kind === "channel";
  return <button type="button" className={styles.signal} data-signal={signal.kind}
    aria-label={"Open conversation · " + member.name + " · " + signal.label} title={signal.label} onClick={signal.open}>
    {speech ? <span className={styles.dots} aria-hidden="true"><i/><i/><i/></span> :
      signal.kind === "listen" ? <span className={styles.listening} aria-hidden="true">!</span> :
      <svg viewBox="0 0 24 20" aria-hidden="true">{signal.kind === "send"
        ? <path d="m2 8 20-6-5 16-6-4-4 3v-6Zm5 3 12-7-8 10" stroke="#304261" fill="#d6e8fa" strokeWidth="1.7" strokeLinejoin="round"/>
        : <path d="M2 3h20v14H2zM3 4l9 7 9-7" fill="#ffd58d" stroke="#764445" strokeLinejoin="round" strokeWidth="2"/>}</svg>}
  </button>;
}

function Inbox({ member, laptop }: { member: SceneMember; laptop: boolean }) {
  if (!member.mail) return null;
  const { count, open } = member.mail;
  const label = member.name + " · " + count + (count === 1 ? " pending message" : " pending messages");
  const Tag = open ? "button" : "span";
  return <Tag className={styles.envelope} data-mail={count} data-laptop={laptop || undefined}
    {...(open ? {type:"button", onClick:open} : {})} title={label} aria-label={label}>
    <svg viewBox="0 0 26 19" aria-hidden="true" shapeRendering="crispEdges">
      <path d="M1 3h22v15H1z" fill="#382943"/>
      <path d="M3 5h18v11H3z" fill="#fece7f"/>
      <path d="M3 5h18l-9 7Z" fill="#fffae7"/>
      <path d="m3 5 9 7 9-7" fill="none" stroke="#94544d" strokeWidth="1.5"/>
      <path d="M18 0h7v7h-7z" fill="#fb725c" stroke="#452342" strokeWidth="1.5"/>
    </svg>
  </Tag>;
}

type Visit = { member: SceneMember; walking: boolean; side: "left" | "right" };
const lookAtVisitor = (visitor?: Visit) => visitor?.walking ? undefined : visitor?.side;
const isSubagent = (member: SceneMember) => Boolean(member.helper || member.session?.parent);

function SceneCharacter({ member, ...props }: Omit<ComponentProps<typeof AgentCharacter>, "appearance" | "robotVariant" | "goalActive" | "voiceActive"> & {
  member: SceneMember;
}) {
  const subagent = isSubagent(member);
  return <>
    <AgentCharacter {...props} appearance={subagent ? undefined : member.appearance}
      robotVariant={subagent ? "subagent" : undefined} goalActive={member.goalActive} voiceActive={member.voiceActive} />
    {member.questionPending && <svg className={styles.question} viewBox="0 0 22 24" shapeRendering="crispEdges"
      role="img" aria-label="Question pending">
      <path fill="#342638" d="M4 0h14v2h2v2h2v12h-2v2h-2v2h-1v4h-3v-2h-2v-2H4v-2H2v-2H0V4h2V2h2z"/>
      <path fill="#ee9845" d="M4 2h14v2h2v12h-2v2h-3v3l-3-3H4v-2H2V4h2z"/>
      <path fill="#ffdf75" d="M4 2h14v2h2v10h-2v2H4v-2H2V4h2z"/>
      <path fill="#fff2b0" d="M4 2h14v2H4zM2 4h2v3H2z"/>
      <path fill="#432639" d="M8 4h6v1h1v4h-2v1h-1v2H9V9h2V8h1V6H9v2H7V5h1zM9 13h3v2H9z"/>
    </svg>}
  </>;
}

type SpotProps = {
  member: SceneMember;
  onSelect: OfficeSceneProps["onSelect"];
  traveling: boolean;
  visitor?: Visit;
};

function MemberSpot({ member, children, onSelect, traveling, visitor }: SpotProps & { children: ReactNode }) {
  const stateLabel = member.state === "idle" ? "Idle" : stateNames[member.state];
  const { session } = member;
  const label = [
    member.name, member.lead && "team lead", member.model, session && sourceNames[session.source],
    session?.parent && "subagent of " + session.parent, stateLabel, member.goalActive && "Active goal",
    member.voiceActive && "Live voice call", member.questionPending && "Question pending", member.signal?.label, session?.project,
  ].filter(Boolean).join(", ");
  return (
    <div
      className={styles.spot}
      style={{ "--member-status": statusColors[member.state] } as CSSProperties}
      data-office-agent={member.definitionId}
      data-office-conversation={member.conversationId}
      data-break={member.activity}
      data-visiting={member.visiting}
      data-source={session?.source}
      data-state={member.state}
      data-traveling={traveling || undefined}
      title={member.state === "idle" ? undefined : label}
    >
      {children}
      {member.selectable !== false ? <button className={styles.inspect} type="button" aria-label={label}
        onClick={member.helper?.open ?? (() => onSelect(member.definitionId))} />
        : member.state === "idle" && <span className={styles.inspect} tabIndex={0} role="img" aria-label={label} />}
      <Nameplate member={member} stateLabel={stateLabel} />
      {member.incoming?.warning && !traveling && <span key={member.incoming.id} className={styles.incomingReaction}
        data-incoming-alert="" role="img" aria-label="New message">!</span>}
      {member.signal && !traveling && (member.signal.kind !== "listen" || !visitor?.walking) &&
        <Signal key={member.signal.key} member={member}/>}
      {visitor && <div className={styles.visitor} data-side={visitor.side}>
        <MemberSpot member={visitor.member} onSelect={onSelect} traveling={visitor.walking || traveling}>
          <span data-office-sprite="" className={styles.visitingCharacter}>
            <SceneCharacter member={visitor.member} state="idle" pose="standing"
              lookAt={visitor.side === "left" ? "right" : "left"}/>
          </span>
        </MemberSpot>
      </div>}
    </div>
  );
}

function Workstation({ member, index, onSelect, traveling, visitor }: SpotProps & { index: number }) {
  const active = (member.state !== "idle" || member.incoming?.returning) && !member.visiting;
  const laptop = isSubagent(member);
  const state = active && !traveling && member.state !== "idle" ? member.state : undefined;
  const notice = member.incoming?.monitor;
  const furniture = (
    <span className={styles.workstation} data-office-workstation="">
      <span className={styles.chair} aria-hidden="true" />
      {active && <span className={styles.seated} data-office-sprite="">
        <SceneCharacter member={member} state={member.state} pose="seated" lookAt={lookAtVisitor(visitor)} />
      </span>}
      {laptop ? <LaptopDesk state={state} notice={notice}/> : <Desk state={state} notice={notice} variant={index} />}
      {notice && <span className="sr-only">New message</span>}
      <Inbox member={member} laptop={laptop}/>
    </span>
  );
  return (
    <div className={styles.deskSlot} data-station-owner={member.definitionId} data-empty={(!active || traveling) || undefined}
      data-return-to-desk={member.incoming?.returning || undefined}
      data-helper={laptop || undefined} data-variant={index % 4}>
      {active
        ? <MemberSpot member={member} onSelect={onSelect} traveling={traveling} visitor={visitor}>{furniture}</MemberSpot>
        : <div className={styles.vacant}>{furniture}</div>}
    </div>
  );
}

function BreakSpot({ member, onSelect, traveling, visitor }: SpotProps) {
  return (
    <MemberSpot member={member} onSelect={onSelect} traveling={traveling} visitor={visitor}>
      <span className={styles.breakCharacter} data-office-sprite="">
        <SceneCharacter member={member} state="idle" lookAt={lookAtVisitor(visitor)}
          pose={member.activity === "sofa" ? "lounging" : "standing"}
          drinking={member.activity === "coffee" && !traveling} />
      </span>
    </MemberSpot>
  );
}

type OfficeSceneProps = {
  members: SceneMember[];
  deliveries?: ActivityDelivery[];
  pauseVisits?: boolean;
  onSelect: (definitionId: string) => void;
  onNewChat?: () => void;
  calling?: boolean;
  enterOnMount?: boolean;
  helpersReady?: boolean;
  onEmpty?: () => void;
  routerLabel?: string;
  onRouter?: () => void;
  theme?: Theme;
};

function Traveler({ journey, member, onFinish, onSelect, reserveDoor }: {
  journey: Journey; member: SceneMember; onFinish: (journey: Journey) => void; onSelect: OfficeSceneProps["onSelect"];
  reserveDoor: () => DoorTurn;
}) {
  const { kind } = journey;
  const { element, pose, direction, carrying, transform } = useTraveler(journey, reserveDoor, onFinish);
  const selectable = kind !== "exit" && member.selectable !== false;
  const appearance = isSubagent(member) ? undefined : member.appearance;

  return (
    <div
      ref={element}
      className={styles.traveler}
      data-office-traveler={member.definitionId}
      data-state={member.state}
      data-cup={carrying || undefined}
      data-journey={kind}
      data-pose={pose}
      data-direction={direction}
      aria-hidden="true"
      title={member.state === "idle" ? undefined : member.name}
      data-selectable={selectable || undefined}
      onClick={selectable ? member.helper?.open ?? (() => onSelect(member.definitionId)) : undefined}
      style={{ "--member-status": statusColors[member.state], transform } as CSSProperties}
    >
      <Nameplate member={member} />
      <SceneCharacter member={member} state={pose === "seated" ? journey.member.state : "idle"}
        pose={pose} direction={direction} />
      {carrying && <svg className={styles.carriedCup} viewBox="0 0 64 64" shapeRendering="crispEdges">
        <OfficeCoffee kind={appearance === "corgi" ? "corgi" : appearance ? "custom" : "robot"}/>
      </svg>}
    </div>
  );
}

// A new session or an updated thread title must not reshuffle people who
// are still typing. Fill gaps before extending either side of the room.
function useSeats(occupants: SceneMember[]) {
  const [previous, setPrevious] = useState<(string | null)[]>([]);
  const arriving = new Set(occupants.map(member => member.definitionId));
  const seats = previous.map(id => id && arriving.delete(id) ? id : null);
  let slot = 0;
  for (const id of arriving) {
    while (seats[slot]) slot++;
    seats[slot++] = id;
  }
  while (seats.length && seats.at(-1) === null) seats.pop();
  if (seats.length !== previous.length || seats.some((id, i) => id !== previous[i])) setPrevious(seats);
  return seats;
}

export function OfficeScene({ members, deliveries, pauseVisits = false, onSelect, onNewChat, calling = false, enterOnMount = false, helpersReady = true, onEmpty, onRouter, routerLabel, theme = "studio" }: OfficeSceneProps) {
  const { visits: observed, notices } = useOfficeDeliveries(members, deliveries, pauseVisits);
  const { signaled, destinations } = useMemo(() => {
    const destinations = new Map<string, string>();
    if (!observed.length && !notices.size) return { signaled: members, destinations };
    const roster = new Map(members.map(member => [member.definitionId, member]));
    const signals = new Map<string, NonNullable<SceneMember["signal"]>>();
    for (const visit of observed) {
      const from = roster.get(visit.from);
      const to = roster.get(visit.to);
      if (!from || !to || from.signal || to.signal || from.visiting || to.visiting) continue;
      const open = to.helper?.open ?? (() => onSelect(to.definitionId));
      signals.set(visit.from, { key: visit.id, kind: "talk", label: "To " + to.name, open });
      signals.set(visit.to, { key: visit.id, kind: "listen", label: "From " + from.name, open });
      destinations.set(visit.from, visit.to);
    }
    return { destinations, signaled: members.map(member => {
      const signal = signals.get(member.definitionId);
      const incoming = notices.get(member.definitionId);
      return signal || incoming ? { ...member, ...(signal && { signal }), ...(incoming && { incoming }) } : member;
    }) };
  }, [members, observed, notices, onSelect]);
  // An idle sender keeps their reservation while visiting, so the existing
  // walking code can take them back to their desk, sofa or coffee afterwards.
  const resting = useBreaks(signaled);
  const people = useMemo(() => !destinations.size && !notices.size ? resting : resting.map(member => {
    const visiting = destinations.get(member.definitionId);
    return visiting || member.incoming?.returning ? { ...member, visiting, activity: undefined } : member;
  }), [destinations, notices, resting]);
  const { room, aisle, focusedMember, byId, journeys, reserveDoor, finishJourney } =
    useOfficeMotion(people, enterOnMount, helpersReady, onEmpty);
  const ordered = [...byId.values()].sort((a, b) =>
    Number(Boolean(b.lead)) - Number(Boolean(a.lead)) || a.name.localeCompare(b.name) || a.definitionId.localeCompare(b.definitionId));
  // A desk belongs to a person until they cross the door. Keep coffee and
  // conversation anchors separate so a short break never reorders desks.
  const desks = useSeats(ordered);
  const seats = useSeats(ordered.filter(member => member.state === "idle" && !member.incoming?.returning));
  const singleDesk = desks.length < 2 && !ordered.some(member => member.session);
  const walking = new Set(journeys.map(journey => journey.member.definitionId));
  const visitors = new Map<string, Visit>();
  for (const member of ordered) {
    if (!member.visiting) continue;
    // Both people turn toward the gap on the aisle side of the host.
    const onLeft = (byId.get(member.visiting)?.state === "idle") !== (theme === "audio");
    visitors.set(member.visiting, { member, walking: walking.has(member.definitionId), side: onLeft ? "left" : "right" });
  }
  const breakSpot = (member: SceneMember) => <BreakSpot key={member.definitionId} member={member}
    visitor={visitors.get(member.definitionId)} onSelect={onSelect} traveling={walking.has(member.definitionId)} />;
  const sofa = ordered.find(member => member.activity === "sofa");
  const stroll = ordered.find(member => member.activity === "stroll");

  return (
    <div className={styles.scene} ref={room} data-office-scene="" data-theme={theme}
      onFocusCapture={event => {
        focusedMember.current = (event.target as HTMLElement).closest<HTMLElement>("[data-office-agent]")?.dataset.officeAgent;
      }}
      onBlurCapture={() => {
        focusedMember.current = undefined;
      }}
    >
      <BackWall theme={theme} />
      <div className={styles.floor} aria-hidden="true" />
      <div className={styles.lamplight} aria-hidden="true" />
      <OfficeDoor onNewChat={onNewChat}/>
      <OfficeTaskBoard members={members} />
      <OfficeRouter active={calling} label={routerLabel} onOpen={onRouter} />
      <div className={styles.interior}>
        <div className={styles.studio}>
          <div className={styles.workArea}>
            <div className={styles.workstations} data-office-desks="" data-single-desk={singleDesk || undefined}>
              {desks.map((id, index) => id
                ? <Workstation key={id} member={byId.get(id)!} index={index} onSelect={onSelect}
                    visitor={visitors.get(id)} traveling={walking.has(id)}/>
                : <div key={index} className={styles.deskSlot} aria-hidden="true"/>)}
            </div>
            <Succulent />
          </div>
          <Furnishings theme={theme} />
        </div>
        <div className={styles.aisle} ref={aisle}>
          {stroll && <div className={styles.byDoor}>{breakSpot(stroll)}</div>}
        </div>
        <div className={styles.breakArea}>
          <CoffeeCounter />
          <div className={styles.breakRug}>
            {seats.map((id, index) => id && !byId.get(id)?.visiting && id !== sofa?.definitionId && id !== stroll?.definitionId
              ? breakSpot(byId.get(id)!)
              : <div key={`empty-${index}`} className={styles.breakSeatGap} aria-hidden="true" />)}
          </div>
          <div className={styles.lounge}>
            <LoungeBench />
            {sofa && <div className={styles.onSofa}>{breakSpot(sofa)}</div>}
          </div>
        </div>
      </div>
      {journeys.filter(journey => byId.has(journey.member.definitionId)).map(journey =>
        <Traveler key={journey.member.definitionId} journey={journey} member={byId.get(journey.member.definitionId)!}
          onFinish={finishJourney} reserveDoor={reserveDoor} onSelect={onSelect} />)}
    </div>
  );
}
