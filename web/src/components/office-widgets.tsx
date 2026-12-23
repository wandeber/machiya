import { getPreference, setPreference } from "../lib/machiya-storage";
import { useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { GripVertical, Minus, MoveHorizontal, Plus } from "lucide-react";
import { officeCoordinates } from "@/lib/office-coordinates";
import { availableSlot, packOfficeTiles, placeOfficeGrid, projectWidget, readWidgetPositions, resizeLimits, resizeWidget, savedWidgetPlacement,
  widgetColumns, widgetFits, type GridItem, type WidgetEdge, type WidgetPositions, type WidgetSpec, type WidgetWidth } from "@/lib/office-widget-layout";
import styles from "./office-widgets.module.css";

// The DOM can use a neutral name while placement and visibility keep their saved IDs.
export type OfficeWidget = WidgetSpec & { domId?: string; label: string; content: ReactNode };
export type OfficeWidgetLayout = { widgets: OfficeWidget[]; editing: boolean; editorId: string };

type View = "windows" | "offices";
type ListRoom = { key: string; label: string; content: ReactNode };
type Tile = ListRoom & { widget?: OfficeWidget; area: GridItem };
type Preferences = { positions: WidgetPositions; hidden: string[] };
type Resize = { pointer: number; x: number; pitch: number; widget: WidgetSpec; area: GridItem; edge: WidgetEdge; delta: number };
type MovePointer = { pointer: number; handle: HTMLButtonElement; widget: OfficeWidget; x: number; y: number; offset: number; active: boolean };
type Point = Pick<MouseEvent, "clientX" | "clientY">;
const edges = ["left", "right"] as const;
const addKey = "add-widget";
const gap = 13;
const minimumHeight = 74;
const dropHeight = 40;
const directions: Record<string, [number, number]> = {
  ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [-1, 0], ArrowDown: [1, 0]
};

function readPreferences(key: string, widgets: WidgetSpec[]): Preferences {
  try {
    const positions = readWidgetPositions(getPreference(localStorage, key), widgets);
    const saved: unknown = JSON.parse(getPreference(localStorage, key + ".hidden") ?? "[]");
    return { positions, hidden: Array.isArray(saved) ? saved.filter(id => typeof id === "string") : [] };
  } catch {
    return { positions: {}, hidden: [] };
  }
}

function areaStyle({ column, span }: GridItem, top: number): CSSProperties {
  // Use the same pitch for the two edges, even at fractional widths in WebKit.
  return { left: `calc(${column} * var(--pitch))`, width: `calc(${span} * var(--pitch) - ${gap}px)`, top };
}

function arrangeTiles(widgets: OfficeWidget[], positions: WidgetPositions, rooms: ListRoom[], columns: number,
  view: View, editing: boolean, heights: Map<string, number>) {
  const placement = placeOfficeGrid(widgets, positions, rooms.length, columns, view === "offices" && rooms.length === 1);
  const ordered: Tile[] = [
    ...widgets.map(widget => ({ key: "widget/" + (widget.domId ?? widget.id), label: widget.label, widget, content: widget.content, area: placement.widgets.get(widget.id)! })),
    ...rooms.map((room, index) => ({ ...room, key: "room/" + room.key, area: placement.rooms[index] }))
  ];
  const priority = (tile: Tile) => !tile.widget ? 0 : positions[tile.widget.id] ? 2 : 1;
  ordered.sort((a, b) => a.area.row - b.area.row || priority(b) - priority(a) || a.area.column - b.area.column);
  if (editing) ordered.push({ key: addKey, label: "Add widget", content: null,
    area: availableSlot(0, columns - 2, 2, columns, ordered.map(tile => tile.area)) });

  const lastAnchor = ordered.reduce((last, tile, index) =>
    tile.key !== addKey && (tile.area.row === 0 || (tile.widget && positions[tile.widget.id])) ? index : last, -1);
  const packing = packOfficeTiles(ordered.map(({ area, key }, index) => ({
    area, height: heights.get(key) ?? minimumHeight, automatic: index > lastAnchor
  })), columns, gap);
  const tiles = ordered.map((tile, index) => ({ ...tile, ...packing.tiles[index] }));
  return { placement, tiles, height: packing.height };
}

function widthLabel(width: number) {
  return `${width} ${width === 1 ? "column" : "columns"}`;
}

export function OfficeWidgetGrid({ layout, view, rooms, bays = widgetColumns / 2, onColumnsChange }: {
  layout: OfficeWidgetLayout; view: View; rooms: ListRoom[]; bays?: number; onColumnsChange?: (columns: number) => void;
}) {
  const { editing, editorId } = layout;
  const grid = useRef<HTMLDivElement>(null);
  const movePointer = useRef<MovePointer>(undefined);
  const suppressClick = useRef(false);
  const restoreFocus = useRef<{ widget: string; control: string }>(undefined);
  const storageKey = "machiya.office.widgets." + view;
  const [{ positions: savedPositions, hidden }, setPreferences] = useState<Preferences>({ positions: {}, hidden: [] });
  const [columns, setColumns] = useState(bays * 2);
  const [heights, setHeights] = useState<Map<string, number>>(() => new Map());
  const [adding, setAdding] = useState(false);
  const [moving, setMoving] = useState<string>();
  const [drop, setDrop] = useState<GridItem>();
  const [held, setHeld] = useState<Point>();
  const [resize, setResize] = useState<Resize>();
  const [announcement, setAnnouncement] = useState("");
  const positions = resize
    ? resizeWidget(savedPositions, resize.widget, resize.area, columns, resize.edge, resize.delta)
    : savedPositions;
  const widgets = layout.widgets.filter(widget => !hidden.includes(widget.id));
  const available = layout.widgets.filter(widget => hidden.includes(widget.id));
  const widgetLabels = layout.widgets.map(widget => widget.label).join("\n");

  const { placement, tiles, height } = arrangeTiles(widgets, positions, rooms, columns, view, editing, heights);
  const keys = tiles.map(tile => tile.key).sort().join("\n");

  useLayoutEffect(() => {
    setPreferences(readPreferences(storageKey, layout.widgets));
  }, [storageKey]);

  useLayoutEffect(() => {
    const node = grid.current!;
    const items = Array.from(node.querySelectorAll<HTMLElement>(":scope > [data-office-grid-item]"));
    const measure = () => {
      const bayWidth = view === "windows" ? 156 : 280;
      setColumns(2 * Math.max(1, Math.min(bays, Math.floor((node.clientWidth + gap) / (bayWidth + gap)))));
      const measured = new Map(items.map(item => [item.dataset.officeGridItem!, item.offsetHeight]));
      setHeights(previous => previous.size === measured.size && [...measured].every(([key, height]) => previous.get(key) === height)
        ? previous : measured);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    items.forEach(item => observer.observe(item));
    return () => observer.disconnect();
  }, [keys, view, bays]);

  useLayoutEffect(() => { onColumnsChange?.(columns / 2); }, [columns, onColumnsChange]);

  useLayoutEffect(() => {
    if (resize?.pointer === undefined) return;
    const node = grid.current!;
    const id = resize.pointer;
    return () => { if (node.hasPointerCapture(id)) node.releasePointerCapture(id); };
  }, [resize?.pointer]);

  const releaseMove = () => {
    const gesture = movePointer.current;
    movePointer.current = undefined;
    if (gesture?.handle.hasPointerCapture(gesture.pointer)) gesture.handle.releasePointerCapture(gesture.pointer);
  };
  const clearMove = () => { releaseMove(); setMoving(undefined); setDrop(undefined); setHeld(undefined); };

  useLayoutEffect(() => {
    // A storage update can mask labels while a drag or keyboard move is active.
    clearMove();
    setResize(undefined);
    setAnnouncement("");
    if (!editing) setAdding(false);
    return releaseMove;
  }, [editing, columns, widgetLabels]);

  useLayoutEffect(() => {
    if (!editing) return;
    const cancel = () => {
      if (movePointer.current?.active || moving || resize) setAnnouncement("Layout change canceled.");
      clearMove();
      setResize(undefined);
      setAdding(false);
    };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.defaultPrevented) cancel(); };
    window.addEventListener("keydown", escape);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("keydown", escape);
      window.removeEventListener("blur", cancel);
    };
  }, [editing, moving, resize]);

  useLayoutEffect(() => {
    const pending = restoreFocus.current;
    if (!pending) return;
    restoreFocus.current = undefined;
    const id = widgets.find(widget => widget.id === pending.widget)?.domId ?? pending.widget;
    const tile = grid.current?.querySelector(`[data-office-widget="${CSS.escape(id)}"]`);
    const control = tile?.querySelector<HTMLElement>(`[data-control="${pending.control}"]:not(:disabled)`)
      ?? tile?.querySelector<HTMLElement>('[data-control="move"]');
    if (control !== document.activeElement) control?.focus({ preventScroll: true });
    if (pending.control === "move") control?.dispatchEvent(new Event("office-reveal", { bubbles: true }));
  }, [savedPositions]);

  const save = (next: Preferences) => {
    setPreferences(next);
    try {
      setPreference(localStorage, storageKey, JSON.stringify(next.positions));
      setPreference(localStorage, storageKey + ".hidden", JSON.stringify(next.hidden));
    } catch { /* The edit still works for the open view if storage is unavailable. */ }
  };
  const preferredWidth = (widget: OfficeWidget) => positions[widget.id]?.width ?? widget.defaultWidth ?? 1;
  const pinnedExcept = (widget: OfficeWidget) => widgets.filter(other => other.id !== widget.id && Object.hasOwn(positions, other.id))
    .map(other => placement.widgets.get(other.id)!);
  const slot = (widget: OfficeWidget, row: number, column: number, width: WidgetWidth) =>
    availableSlot(row, column, Math.min(columns, width * 2), columns, pinnedExcept(widget));
  const movePositions = (widget: OfficeWidget, area: GridItem, width: WidgetWidth) => {
    const saved = savedWidgetPlacement(area, columns, width, positions[widget.id]);
    return { ...positions, [widget.id]: saved };
  };
  const savePlacement = (widget: OfficeWidget, area: GridItem, width: WidgetWidth, nextHidden = hidden) => {
    const next = movePositions(widget, area, width);
    const visible = layout.widgets.filter(item => !nextHidden.includes(item.id));
    const destination = arrangeTiles(visible, next, rooms, columns, view, editing, heights)
      .tiles.find(tile => tile.widget?.id === widget.id)?.area ?? area;
    save({ positions: next, hidden: nextHidden });
    setAnnouncement(`${widget.label} moved to row ${destination.row + 1}, column ${destination.column / 2 + 1}.`);
    clearMove();
  };
  const addWidget = (item: OfficeWidget, area: GridItem) => {
    const nextHidden = hidden.filter(id => id !== item.id);
    const previous = positions[item.id];
    if (previous) {
      // Restore against the original grid so a narrow window cannot overwrite another pin.
      const basis = bays * 2;
      const reserved = widgets.flatMap(({ id }) => positions[id] ? [projectWidget(positions[id], basis)] : []);
      const target = projectWidget(previous, basis);
      const restored = availableSlot(target.row, target.column, target.span, basis, reserved);
      save({ positions: { ...positions, [item.id]: savedWidgetPlacement(restored, basis, previous.width, previous) }, hidden: nextHidden });
    } else {
      const width = preferredWidth(item);
      savePlacement(item, slot(item, area.row, area.column, width), width, nextHidden);
    }
    setAdding(false);
  };
  const startResize = (event: PointerEvent<HTMLDivElement>, widget: OfficeWidget, area: GridItem, edge: WidgetEdge) => {
    if (!event.isPrimary || event.button !== 0 || resize) return;
    event.preventDefault();
    event.stopPropagation();
    clearMove();
    setAdding(false);
    event.currentTarget.focus({ preventScroll: true });
    // The grid survives DOM reordering when resizing displaces other cards.
    const node = grid.current!;
    node.setPointerCapture(event.pointerId);
    const pitch = (node.offsetWidth + gap) * officeCoordinates(node).scale / columns;
    setResize({ pointer: event.pointerId, x: event.clientX, pitch, widget, area, edge, delta: 0 });
  };
  const saveResize = (widget: WidgetSpec, area: GridItem, edge: WidgetEdge, delta: number, control: string) => {
    const next = resizeWidget(savedPositions, widget, area, columns, edge, delta);
    if (next === savedPositions) return;
    if (grid.current?.contains(document.activeElement)) restoreFocus.current = { widget: widget.id, control };
    save({ positions: next, hidden });
    const label = widgets.find(item => item.id === widget.id)?.label;
    setAnnouncement(`${label} resized to ${widthLabel(next[widget.id].width)}.`);
  };
  const updateResize = (event: PointerEvent, finish: boolean) => {
    if (!resize || event.pointerId !== resize.pointer) return;
    const node = grid.current!;
    const pitch = (node.offsetWidth + gap) * officeCoordinates(node).scale / columns;
    if (Math.abs(pitch - resize.pitch) > 1) {
      setResize(undefined);
      setAnnouncement("Resize canceled because the grid changed.");
      return;
    }
    const delta = Math.round((event.clientX - resize.x) / resize.pitch);
    if (finish) {
      saveResize(resize.widget, resize.area, resize.edge, delta, resize.edge);
      setResize(undefined);
    } else if (delta !== resize.delta) setResize({ ...resize, delta });
  };
  const targetAt = ({ clientX, clientY }: Point, widget: OfficeWidget, offset?: number) => {
    const node = grid.current!;
    const hit = document.elementFromPoint(clientX, clientY);
    if (hit !== node && (!node.contains(hit) || !hit?.closest("[data-office-grid-item]"))) return;
    const coordinates = officeCoordinates(node);
    const width = preferredWidth(widget);
    const span = Math.min(columns, width * 2);
    const step = span % 2 ? 1 : 2;
    const localX = coordinates.x(clientX);
    const pitch = (node.offsetWidth + gap) / columns;
    const x = offset === undefined ? (localX + gap / 2) / pitch : (localX - offset) / pitch;
    const source = tiles.find(tile => tile.widget?.id === widget.id)!.area;
    const alignedColumn = offset === undefined ? Math.floor(x / step) * step
      : source.column + Math.round((x - source.column) / step) * step;
    const column = Math.max(0, Math.min(columns - span, alignedColumn));
    // Drop before or after a card in the destination columns, in unscaled canvas pixels.
    const y = coordinates.y(clientY);
    const row = tiles.reduce((next, tile) => {
      const { area, top } = tile;
      if (tile.widget === widget || tile.key === addKey || area.column >= column + span || area.column + area.span <= column) return next;
      return y > top + (heights.get(tile.key) ?? minimumHeight) / 2 ? Math.max(next, area.row + 1) : next;
    }, 0);
    return slot(widget, row, column, width);
  };

  const movingWidget = widgets.find(widget => widget.id === moving);
  const preview = drop && movingWidget
    ? arrangeTiles(widgets, movePositions(movingWidget, drop, preferredWidth(movingWidget)), rooms, columns, view, editing, heights)
      .tiles.find(tile => tile.widget?.id === moving)
    : undefined;
  const showTarget = (next?: GridItem) => setDrop(previous =>
    previous?.row === next?.row && previous?.column === next?.column ? previous : next);
  const startMove = (event: PointerEvent<HTMLButtonElement>, widget: OfficeWidget, area: GridItem) => {
    if (!event.isPrimary || event.button !== 0 || resize || movePointer.current) return;
    const handle = event.currentTarget;
    const node = grid.current!;
    const offset = officeCoordinates(node).x(event.clientX) - area.column * (node.offsetWidth + gap) / columns;
    handle.setPointerCapture(event.pointerId);
    movePointer.current = { pointer: event.pointerId, handle, widget, x: event.clientX, y: event.clientY, offset, active: false };
  };
  const updateMove = (event: PointerEvent, finish: boolean) => {
    const gesture = movePointer.current;
    if (!gesture || event.pointerId !== gesture.pointer) return false;
    if (!gesture.active) {
      if (finish) { releaseMove(); return true; }
      if (Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) < 5) return true;
      gesture.active = true;
      suppressClick.current = true;
      setMoving(gesture.widget.id);
      setAdding(false);
      setAnnouncement(`Holding ${gesture.widget.label}.`);
    }
    const { widget, offset } = gesture;
    const target = targetAt(event, widget, offset);
    if (finish) {
      const source = tiles.find(tile => tile.widget?.id === widget.id)?.area;
      if (target && (target.row !== source?.row || target.column !== source?.column)) {
        savePlacement(widget, target, preferredWidth(widget));
      } else {
        setAnnouncement(target ? `${widget.label} returned to its position.` : "Move canceled.");
        clearMove();
      }
    } else {
      setHeld({ clientX: event.clientX, clientY: event.clientY });
      showTarget(target);
    }
    return true;
  };
  const cancelPointer = (event: PointerEvent) => {
    if (event.pointerId === movePointer.current?.pointer) {
      if (movePointer.current.active) setAnnouncement("Move canceled.");
      clearMove();
    }
    if (event.pointerId === resize?.pointer) setResize(undefined);
  };
  const geometry = JSON.stringify([columns, editing, tiles.map(({ key, area, top }) =>
    [key, area.row, area.column, area.span, top, heights.get(key) ?? minimumHeight])]);

  return <section id={editorId} className={styles.layout} data-widget-view={view} data-office-layout={geometry}
    aria-label={view === "windows" ? "Building dashboard" : "Offices dashboard"}>
    <span className="sr-only" role="status">{announcement}</span>
    <div ref={grid} className={styles.grid} style={{
      "--pitch": `calc((100% + ${gap}px) / ${columns})`,
      height: preview ? Math.max(height, preview.top + dropHeight) : height
    } as CSSProperties}
      data-editing={editing} data-moving={!!movingWidget} data-held={!!held} data-resizing={!!resize}
      onPointerDownCapture={event => { if (event.isPrimary && event.button === 0) suppressClick.current = false; }}
      onPointerMove={event => {
        if (updateMove(event, false)) return;
        if (resize) updateResize(event, false);
        else if (movingWidget && event.pointerType === "mouse") showTarget(targetAt(event, movingWidget));
      }}
      onPointerUp={event => { if (!updateMove(event, true)) updateResize(event, true); }}
      onPointerLeave={() => { if (!movePointer.current?.active) showTarget(); }}
      onLostPointerCapture={cancelPointer}
      onPointerCancel={cancelPointer}
      onClickCapture={event => {
        if (!suppressClick.current || event.detail === 0) return;
        suppressClick.current = false;
        event.preventDefault();
        event.stopPropagation();
      }}
      onClick={event => {
        if (!movingWidget || (event.target as Element).closest("button,label,select,[role=separator]")) return;
        const target = targetAt(event, movingWidget);
        if (target) savePlacement(movingWidget, target, preferredWidth(movingWidget));
      }}>
      {tiles.map(({ key, widget, content, area, label, top }) => {
        const addingHere = key === addKey;
        const leftLimit = widget && resizeLimits(widget, area, columns, "left");
        const rightLimit = widget && resizeLimits(widget, area, columns, "right");
        const minWidth = rightLimit?.min ?? 0;
        const maxWidth = Math.max(leftLimit?.max ?? 0, rightLimit?.max ?? 0);
        return <div key={key} style={areaStyle(area, top)}
          className={addingHere ? styles.add : widget ? styles.widget : styles.room}
          data-office-grid-item={key} data-office-tile={key} data-office-tile-label={label}
          data-office-row={area.row} data-office-widget={widget?.domId ?? widget?.id} data-selected={!!widget && moving === widget.id}
          data-held={!!held && widget?.id === moving}
          data-resizing={widget && resize?.widget.id === widget.id ? resize.edge : undefined}>
          {addingHere ? <>
            <button type="button" className={styles.addButton} aria-label="Add widget" aria-expanded={adding}
              onClick={() => { clearMove(); setAdding(value => !value); }}><Plus size={19} aria-hidden="true"/></button>
            {adding && <div className={styles.picker} role="group" aria-label="Available widgets">
              {available.length ? available.map(item => <button type="button" key={item.id}
                onClick={() => addWidget(item, area)}>{item.label}</button>) : <p>All widgets are on this dashboard.</p>}
            </div>}
          </> : <>
            <div className={styles.tileBody} inert={editing}>{content}</div>
            {editing && widget && <div className={styles.tileTools}>
              <button type="button" className={styles.move} data-control="move" aria-pressed={moving === widget.id} aria-label={"Move " + label}
                aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown" title={`Move ${label} · Drag, tap to place, or use arrow keys`}
                onPointerDown={event => startMove(event, widget, area)}
                onClick={() => {
                  clearMove();
                  setAdding(false);
                  if (moving === widget.id) setAnnouncement("Move canceled.");
                  else {
                    setMoving(widget.id);
                    setAnnouncement(`Holding ${label}. Choose a place or use the arrow keys.`);
                  }
                }}
                onKeyDown={event => {
                  const direction = directions[event.key];
                  if (!direction || resize || movePointer.current) return;
                  event.preventDefault();
                  event.stopPropagation();
                  const [vertical, horizontal] = direction;
                  const reserved = pinnedExcept(widget);
                  let { row, column } = area;
                  do {
                    row += vertical;
                    column += horizontal * (area.span % 2 || column % 2 ? 1 : 2);
                    if (row < 0 || row >= 512 || column < 0 || column + area.span > columns) return;
                  } while (!widgetFits(row, column, area.span, reserved));
                  restoreFocus.current = { widget: widget.id, control: "move" };
                  savePlacement(widget, { row, column, span: area.span }, preferredWidth(widget));
                }}><GripVertical size={16} aria-hidden="true"/><span>{label}</span></button>
              <label className={styles.width}>
                <span>Width</span>
                <select data-control="width" aria-label={`Width of ${label} in columns`} value={area.span / 2}
                  disabled={minWidth >= maxWidth}
                  onChange={event => {
                    const width = Number(event.target.value);
                    const edge = width <= rightLimit!.max ? "right" : "left";
                    clearMove();
                    setAdding(false);
                    saveResize(widget, area, edge, (width * 2 - area.span) * (edge === "left" ? -1 : 1), "width");
                  }}>
                  {Array.from({ length: 1 + (maxWidth - minWidth) * 2 }, (_, index) => {
                    const width = minWidth + index / 2;
                    return <option key={width} value={width}>{width}</option>;
                  })}
                </select>
              </label>
              <button type="button" className={styles.remove} aria-label={"Remove " + label} title={"Remove " + label}
                onClick={() => { save({ positions: savedPositions, hidden: [...hidden, widget.id] }); clearMove(); }}><Minus size={16} aria-hidden="true"/></button>
            </div>}
            {editing && widget && edges.map(edge => {
              const { min, max } = resizeLimits(widget, area, columns, edge);
              if (min >= max) return null;
              return <div key={edge} className={styles.edge} data-edge={edge} data-control={edge} role="separator" aria-orientation="vertical"
                tabIndex={0} aria-label={`Resize ${label} from ${edge}`} title={`Resize ${label} · Drag or use arrow keys`}
                aria-valuemin={min} aria-valuemax={max} aria-valuenow={area.span / 2}
                aria-valuetext={widthLabel(area.span / 2)}
                onPointerDown={event => startResize(event, widget, area, edge)}
                onKeyDown={event => {
                  if (resize || movePointer.current || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
                  event.preventDefault();
                  event.stopPropagation();
                  clearMove();
                  setAdding(false);
                  saveResize(widget, area, edge, event.key === "ArrowLeft" ? -1 : 1, edge);
                }}><MoveHorizontal size={13} aria-hidden="true"/></div>;
            })}
          </>}
        </div>;
      })}
      {preview && <div className={styles.drop} aria-hidden="true" style={{ ...areaStyle(preview.area, preview.top), height: dropHeight }}>
        Drop here
      </div>}
      {held && movingWidget && createPortal(
        <div className={styles.held} aria-hidden="true" style={{ "--pointer-x": `${held.clientX}px`, "--pointer-y": `${held.clientY}px` } as CSSProperties}>
          <GripVertical size={16}/>{movingWidget.label}
        </div>, document.body
      )}
    </div>
  </section>;
}
