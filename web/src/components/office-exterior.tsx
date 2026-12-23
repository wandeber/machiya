import { getPreference, setPreference } from "../lib/machiya-storage";
import { Children, isValidElement, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode, type Ref } from "react";
import { Minus, MoveHorizontal, Plus } from "lucide-react";
import type { DepartmentSignal } from "@/lib/office";
import { facadeWidths } from "@/lib/office-widget-layout";
import { Rooftop } from "./office-city";
import { OfficeWidgetGrid, type OfficeWidgetLayout } from "./office-widgets";
import styles from "./office-exterior.module.css";

export function LightKey() {
  return <div className="office-key">
    <span><i/>Working</span><span><b>?</b>Question pending</span><span><i/>At rest</span>
  </div>;
}

function NightWindow({ lit }: { lit: boolean }) {
  return <svg className={styles.glass} viewBox="0 0 96 58" shapeRendering="crispEdges" aria-hidden="true">
    <path fill="#392c40" d="M7 6h82v47H7zM3 52h90v6H3z"/>
    <path fill="#ae7261" d="M5 4h86v4H5zM7 8h4v43H7zM85 8h4v43h-4z"/>
    <path fill="#d39673" d="M5 4h86v2H5zM7 8h2v43H7zM85 8h2v43h-2z"/>
    <path fill="#28273e" d="M11 8h74v43H11z"/>
    {lit ? <>
      <path fill="#ec884b" d="M14 11h68v39H14z"/>
      <path fill="#feb858" d="M16 13h64v36H16z"/>
      <path fill="#ffdb85" d="M19 18h58v29H19z"/>
      <path fill="#ffedac" d="M26 21h41v25H26z"/>
      <path fill="#c2714a" d="M16 36h5v-6h5v8h5v10H16zM73 33h6v15h-6z"/>
      <path fill="#914c41" d="M42 10h2v6h6v2h3v3H33v-3h3v-2h6z"/>
      <path fill="#fffbc2" d="M36 21h14v2H36z"/>
      <path fill="#513348" d="M14 44h68v6H14zM64 34h10v8h-4v3h-3v-3h-3z"/>
      <path fill="#492d44" d="M35 32h10v8H35zM38 40h4v4h-4z"/>
      <path fill="#ee9362" d="M36 33h8v6h-8z"/>
      <path fill="#fff193" d="M37 34h5v1h-5zM37 36h3v1h-3z"/>
      <g className={styles.typist}>
        <path fill="#3c2c45" d="M52 27h3v3h4v2h2v7h-3v2h-9v-2h-3v-7h2v-2h5v-1h-1zM49 40h9v5h-9z"/>
        <path fill="#68829a" d="M49 31h9v2h2v4h-2v2h-9v-2h-2v-4h2z"/>
        <path fill="#a4c6cf" d="M49 31h9v1h-9z"/>
        <path fill="#25263a" d="M48 34h9v4h-9z"/>
        <path fill="#b9ffda" d="M49 35h1v2h-1zM54 35h1v2h-1zM53 27h1v1h-1z"/>
        <path fill="#815569" d="M51 41h5v2h-5z"/>
        <path className={styles.hand} fill="#45304a" d="M44 41h5v3h-5z"/>
      </g>
    </> : <>
      <path fill="#2c304f" d="M14 11h68v39H14z"/>
      <path fill="#393c61" d="M14 15h68v24H14z"/>
      <path fill="#494c6e" d="M14 32h68v11H14z"/>
      <path fill="#313552" d="M14 47V37h7v4h6v-8h8v10h6V31h7v10h8v-4h9v5h6V29h5v7h6v11z"/>
      <path fill="#555d7d" d="M15 22h3v-3h3v-3h5v3h-3v3h-3v3h-5zM46 23h3v-3h3v-3h10v3h-3v3h-3v3h-3v3h-3v3H40v-3h3v-3h3zM72 23h3v-3h3v-3h3v5h-3v3h-3v3h-3z"/>
      <path fill="#242a43" d="M14 45h68v5H14zM38 37h10v6h-4v2h-3v-2h-3zM55 41h6v4h-6z"/>
      <path fill="#515472" d="M15 13h66v3H15z"/>
    </>}
    <path fill="#342b3d" d="M14 11h68v2H14zM28 11h3v39h-3zM65 11h3v39h-3zM14 24h68v2H14z"/>
    <path fill="#9b625a" d="M28 11h1v39h-1zM65 11h1v39h-1zM14 24h68v1H14z"/>
    <path fill="#432f42" d="M3 50h90v6H3z"/>
    <path fill="#c1876b" d="M3 50h90v3H3z"/>
    <path fill={lit ? "#ffe09d" : "#c28977"} d="M7 50h82v1H7z"/>
    <g className={styles.plant}>
      <path fill="#302b40" d="M18 45h7v5h-7zM21 39h1v7h-1z"/>
      <path fill={lit ? "#4c4940" : "#293545"} d="M20 44h-3v-2h-2v-4h4v2h2v-5h3v6h1v-3h3v5h-4v2h-4z"/>
      <path fill="#8a5755" d="M17 45h9v2h-9z"/>
    </g>
  </svg>;
}

export function DepartmentWindow({ id, name, project, signal, questionPending, onEnter }: {
  id: string; name: string; project?: boolean; signal: DepartmentSignal; questionPending?: boolean; onEnter: (id: string) => void;
}) {
  const { working, waiting, caption, status } = signal;
  const alert = questionPending ? "?" : waiting ? "Ⅱ" : status === "failed" ? "!" : status === "unknown" ? "×" : status === "queued" ? "…" : "";
  const summary = name + " · " + caption + (questionPending ? " · Question pending" : "");
  return <button type="button" className={styles.bay} onClick={() => onEnter(id)}
    data-department={id} data-light={working ? "on" : "off"} data-status={status} data-question={questionPending || undefined}
    aria-label={"Enter " + summary} title={summary}>
    <span className={styles.window}>
      <NightWindow lit={working > 0}/>
      {alert && <span className={styles.flag} aria-hidden="true">{alert}</span>}
    </span>
    <span className={project ? styles.plaque + " truncate-start" : styles.plaque}>{name}</span>
  </button>;
}

function Entrance() {
  return <svg className={styles.entrance} viewBox="0 0 170 52" shapeRendering="crispEdges" aria-hidden="true">
    <path fill="#382638" d="M34 8h102v10H34zM40 18h90v32H40z"/>
    <path fill="#a56857" d="M42 19h86v30H42z"/>
    <path fill="#694252" d="M48 20h74v29H48z"/>
    <path fill="#272639" d="M57 15h56v35H57z"/>
    <path fill="#c6835a" d="M60 17h50v31H60z"/>
    <path fill="#322539" d="M62 20h46v29H62z"/>
    <path fill="#d39560" d="M65 22h18v25H65zM87 22h18v25H87z"/>
    <path fill="#ffc16b" d="M66 23h16v16H66zM88 23h16v16H88z"/>
    <path fill="#f69756" d="M66 36h6v-4h4v4h6v3H66zM88 32h8v-3h3v5h5v5H88z"/>
    <path fill="#493142" d="M73 22h2v17h-2zM95 22h2v17h-2zM65 29h18v2H65zM87 29h18v2H87zM79 34h2v9h-2zM89 34h2v9h-2z"/>
    <path fill="#ffe696" d="M79 35h1v6h-1zM89 35h1v6h-1z"/>
    <path fill="#ffbb65" d="M45 25h5v9h-5zM120 25h5v9h-5z"/>
    <path fill="#fff3ba" d="M46 26h3v6h-3zM121 26h3v6h-3z"/>
    <path fill="#2a293e" d="M33 8h4V5h4V2h88v3h4v3h4v3h3v8H30v-8h3z"/>
    <path fill="#397074" d="M35 9h4V6h4V4h84v2h4v3h4v4H35z"/>
    <path fill="#5a9990" d="M42 6h86v2H42zM33 12h104v2H33z"/>
    <path fill="#f4b46c" d="M34 15h102v1H34z"/>
    <path fill="#554054" d="M50 46h70v4H50zM45 50h80v2H45z"/>
    <path fill="#c08a79" d="M52 46h66v1H52zM47 49h76v1H47z"/>
    {[0,1].map(side=><g key={side} transform={side ? "translate(170 0) scale(-1 1)" : undefined}>
      <path fill="#25283b" d="M21 34h15v14H21zM19 33h19v4H19z"/>
      <path fill="#9e5451" d="M22 36h12v10H22z"/>
      <path fill="#d18566" d="M20 34h17v3H20z"/>
      <path fill="#1e343e" d="M19 26h3v-6h4v-5h5v5h4v5h3v8H19z"/>
      <path fill="#386462" d="M21 26h3v-6h3v-3h3v6h3v4h2v4H21z"/>
      <path fill="#609173" d="M26 20h3v3h-3zM23 27h4v2h-4zM30 25h2v3h-2z"/>
    </g>)}
  </svg>;
}

// The street follows the ground floor as the company grows. Its lights stay
// below the windows so they can't be mistaken for activity.
function Street() {
  return <div className={styles.street} aria-hidden="true">
    {["west","east"].map(side => <svg key={side} viewBox="0 0 220 124" shapeRendering="crispEdges">
      <path fill="#161c30" d="M0 79h18v-5h32v7h16v6h25v-9h19v-8h14v8h14v9h22v-5h15v5h19v5h20v7h6v21H0z"/>
      <path fill="#19243a" d="M0 83h15v-4h23v-5h8v-9h13v-8h10V43h8V30h9V18h10v-7h14v9h9v12h9v11h10v11h7v10h8v16h-9v9h-12v7H59v-7H0z"/>
      <path fill="#24374a" d="M58 67V56h9V44h9V31h9V18h10v-7h16v9h9v11h8v12h10v9h-12v8h-11v-7h-5V39h-9v11h-8v13h-9v4z"/>
      <path fill="#365259" d="M110 20h10v11h8v12h10v11h7v9h-10v-8h-8V45h-5V34h-6v-8h-6zM98 11h13v6H98zM111 62h11v5h-11zM118 69h12v6h-12z"/>
      <path fill="#13192c" d="M95 114V88h-9v-8h-8v-8h13v6h6V60h5v15h10v-7h5v12h-9v5h-4v29zM0 96h43v-6h10v-6h14v9h8v10h28v-4h11v-5h11v-7h15v6h8v-5h11v7h11v10h11v7h39v6H0z"/>
      <path fill="#294048" d="M109 104h7v-7h10v-6h12v4h10v-4h9v6h11v7h-10v-4h-12v5h-14v-5h-13v8h-10zM53 88h13v6h8v5H62v-5h-9z"/>
      <path fill="#43565a" d="M152 92h5v4h-5zM128 91h10v3h-10zM160 97h6v4h-6zM67 94h5v4h-5z"/>
      <path fill="#191a2d" d="M173 114v-5h4V52h-4v-3h-2V35h-3v-4h4v-3h5v-4h4v4h5v3h4v4h-3v14h-2v3h-4v57h4v5h2v3h-16v-3z"/>
      <path fill="#79535d" d="M179 54h2v52h-2zM175 110h9v2h-9zM183 29h3v3h-3z"/>
      <path className={styles.lantern} fill="#f3aa66" d="M173 35h12v12h-12z"/>
      <path fill="#ffe5a0" d="M175 35h3v9h-3zM180 35h3v9h-3z"/>
      <path fill="#f3b275" d="M174 51h10v1h-10zM169 32h20v1h-20z"/>
      {side === "west" ? <>
        <path fill="#171b2e" d="M26 104v-6h2V87h-2v-3h54v3h-2v11h3v6h-5v12h-5v-12H38v12h-5v-12z"/>
        <path fill="#6a4853" d="M28 86h50v4H28zM28 92h50v4H28zM26 99h55v4H26z"/>
        <path fill="#ad6b61" d="M28 86h50v1H28zM26 99h55v1H26zM73 105h2v10h-2z"/>
      </> : <>
        <path fill="#161c2e" d="M38 115V79h-3v-8h3v-5h4v-4h14v4h4v5h3v8h-3v36z"/>
        <path fill="#8a4552" d="M40 107V69h4v-4h10v4h4v38z"/>
        <path fill="#c27062" d="M40 69h3v36h-3zM44 65h10v3H44zM39 74h21v3H39z"/>
        <path fill="#272236" d="M43 81h12v4H43zM40 108h18v5H40z"/>
        <path fill="#e2b075" d="M46 89h7v4h-7z"/>
      </>}
    </svg>)}
  </div>;
}

function SignFrontage({ children }: { children: ReactNode }) {
  return <div className={styles.signTrack}><div className={styles.signFrontage} data-office-billboard>{children}</div></div>;
}

function gridRooms(children: ReactNode) {
  return Children.toArray(children).map((content, index) => {
    const room = isValidElement<{ name?: string; department?: { name: string }; "aria-label"?: string }>(content) ? content : undefined;
    return { key: room?.key ?? String(index), label: room?.props.name ?? room?.props.department?.name ?? room?.props["aria-label"] ?? "Office", content };
  });
}

export function OfficeFloor({ sign, floor, children, widgetLayout, overlay }: {
  sign: ReactNode; floor?: Ref<HTMLDivElement>; children: ReactNode; widgetLayout?: OfficeWidgetLayout; overlay?: ReactNode;
}) {
  const building = <div className={styles.interior} data-canvas={!!widgetLayout}>
    <Rooftop/>
    <SignFrontage>{sign}</SignFrontage>
    <div className="office-floor" ref={floor}>
      {widgetLayout ? <OfficeWidgetGrid layout={widgetLayout} view="offices" rooms={gridRooms(children)}/> : children}
      {overlay}
    </div>
  </div>;
  return building;
}

const facadeWidthKey = "machiya.office.widgets.windows.bays";
const minBays = facadeWidths[0];
const maxBays = facadeWidths[facadeWidths.length - 1];

function readFacadeWidth() {
  try {
    const saved = Number(getPreference(localStorage, facadeWidthKey));
    if (facadeWidths.includes(saved)) return saved;
  } catch { /* Use the default when preferences are unavailable. */ }
  return facadeWidths[0];
}

export function Facade({ name, count, sign, widgetLayout, children }: {
  name: string; count: number; sign: ReactNode; widgetLayout?: OfficeWidgetLayout; children: ReactNode;
}) {
  const [bays, setBays] = useState(minBays);
  const [draftBays, setDraftBays] = useState<number>();
  const [visibleBays, setVisibleBays] = useState(bays);
  const tower = useRef<HTMLDivElement>(null);
  const resize = useRef<{ pointer: number; x: number; step: number; grip: HTMLDivElement }>(undefined);
  const editing = !!widgetLayout?.editing;
  const preferredBays = draftBays ?? bays;
  const columns = widgetLayout ? preferredBays : count <= 3 ? count : count === 4 ? 2 : count <= 6 || count === 9 ? 3 : count <= 16 ? 4 : count <= 20 ? 5 : 6;
  const clampBays = (value: number) => Math.max(minBays, Math.min(maxBays, value));
  const saveBays = (value: number) => {
    const next = clampBays(value);
    if (next === bays) return;
    setBays(next);
    try { setPreference(localStorage, facadeWidthKey, String(next)); } catch { /* Keep the change for this view. */ }
  };
  const releaseGrip = () => {
    const gesture = resize.current;
    resize.current = undefined;
    if (gesture?.grip.hasPointerCapture(gesture.pointer)) gesture.grip.releasePointerCapture(gesture.pointer);
  };
  const cancelResize = () => { releaseGrip(); setDraftBays(undefined); };
  useLayoutEffect(() => { setBays(readFacadeWidth()); }, []);
  useLayoutEffect(() => {
    if (!editing) {
      cancelResize();
      return;
    }
    const escape = (event: KeyboardEvent) => { if (resize.current && event.key === "Escape") cancelResize(); };
    window.addEventListener("keydown", escape);
    window.addEventListener("blur", cancelResize);
    return () => {
      releaseGrip();
      window.removeEventListener("keydown", escape);
      window.removeEventListener("blur", cancelResize);
    };
  }, [editing]);
  const updateResize = (event: PointerEvent<HTMLDivElement>, finish: boolean) => {
    const gesture = resize.current;
    if (!gesture || event.pointerId !== gesture.pointer) return;
    const next = clampBays(bays + Math.round((event.clientX - gesture.x) / gesture.step));
    if (finish) {
      saveBays(next);
      cancelResize();
    } else setDraftBays(next);
  };
  const columnText = visibleBays < preferredBays
    ? `${visibleBays} of ${preferredBays} columns fit`
    : `${preferredBays} columns`;

  return <div ref={tower} className={styles.tower} data-tall={count > 16} data-widgets={!!widgetLayout}
    data-resizing={draftBays !== undefined} style={{ "--bays": Math.max(1, columns) } as CSSProperties}>
    <Street/>
    <Rooftop/>
    <div className={styles.cornice} data-editing={editing}>
      <strong title={name}>{name}</strong>
      {editing && <div className={styles.columns} role="group" aria-label="Building width">
        <div className={styles.columnCount}>
          <span>Building width</span>
          <span role="status">{columnText}</span>
        </div>
        <div className={styles.columnActions}>
          <button type="button" aria-label="Remove column" title="Remove column" aria-disabled={preferredBays === minBays}
            onClick={() => { if (!resize.current) saveBays(bays - 1); }}><Minus size={16} aria-hidden="true"/></button>
          <button type="button" aria-disabled={preferredBays === maxBays}
            onClick={() => { if (!resize.current) saveBays(bays + 1); }}><Plus size={16} aria-hidden="true"/>Add column</button>
        </div>
      </div>}
      {editing && <div className={styles.resizeGrip} role="separator" aria-orientation="vertical" aria-label="Resize building"
        title="Resize building · Drag or use arrow keys" tabIndex={0} aria-valuemin={minBays} aria-valuemax={maxBays}
        aria-valuenow={preferredBays} aria-valuetext={columnText}
        onPointerDown={event => {
          if (!event.isPrimary || event.button !== 0 || resize.current) return;
          event.preventDefault();
          const grip = event.currentTarget;
          grip.focus({ preventScroll: true });
          grip.setPointerCapture(event.pointerId);
          // A centered facade grows by about half a column at each edge.
          const step = Math.max(36, tower.current!.getBoundingClientRect().width / Math.max(1, visibleBays) / 2);
          resize.current = { pointer: event.pointerId, x: event.clientX, step, grip };
          setDraftBays(bays);
        }}
        onPointerMove={event => updateResize(event, false)}
        onPointerUp={event => updateResize(event, true)}
        onPointerCancel={event => { if (event.pointerId === resize.current?.pointer) cancelResize(); }}
        onLostPointerCapture={event => { if (event.pointerId === resize.current?.pointer) cancelResize(); }}
        onKeyDown={event => {
          if (resize.current) return;
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
          event.preventDefault();
          if (event.key === "Home") saveBays(minBays);
          else if (event.key === "End") saveBays(maxBays);
          else saveBays(bays + (event.key === "ArrowLeft" ? -1 : 1));
        }}><MoveHorizontal size={16} aria-hidden="true"/></div>}
    </div>
    <SignFrontage>{sign}</SignFrontage>
    <div className={styles.wall}>
      {widgetLayout ? <OfficeWidgetGrid layout={widgetLayout} view="windows" rooms={gridRooms(children)}
        bays={preferredBays} onColumnsChange={setVisibleBays}/> : children}
    </div>
    <div className={styles.lobby} aria-hidden="true">
      <span className={styles.shutter}/><Entrance/><span className={styles.shutter}/>
    </div>
    <div className={styles.sidewalk} aria-hidden="true"/>
  </div>;
}
