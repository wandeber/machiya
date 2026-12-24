"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Upload } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { ActivitySource, ActivityState } from "@/lib/activity";
import { agentDefinitionHttp } from "@/lib/api";
import { shouldTryMcpApp } from "@/lib/mcp-app";
import { ActivityBot } from "./activity-bot";
import { OfficeCoffee } from "./office-coffee";
import { GoalReticle, OfficeHeadset, OfficeReceiver, OfficeRobot } from "./office-robot";
import styles from "./agent-character.module.css";

type CharacterState = ActivityState | "idle";
type Appearances = Record<string, string>;

interface CharacterProps {
  appearance?: string;
  source?: ActivitySource;
  state: CharacterState;
  size?: number;
  pose?: "standing" | "walking" | "seated" | "lounging";
  direction?: "left" | "right";
  lookAt?: "left" | "right";
  robotVariant?: "subagent";
  goalActive?: boolean;
  voiceActive?: boolean;
  phone?: string;
  drinking?: boolean;
}

const officePath = "/api/control/office";
const appearancesKey = ["office", "appearances"] as const;
const frameForState: Record<CharacterState, number> = {
  working: 0,
  waiting: 2,
  quota: 4,
  queued: 4,
  completed: 6,
  paused: 2,
  stopped: 8,
  failed: 10,
  unknown: 12,
  idle: 14
};

function spriteRows(width: number, height: number) {
  if (width > 0 && width === height) return 4;
  if (width > 0 && width * 3 === height * 2) return 6;
}

function browserOfficeAvailable() {
  return typeof window !== "undefined" && !shouldTryMcpApp();
}

export function useAgentAppearances() {
  return useQuery({
    queryKey: appearancesKey,
    queryFn: ({ signal }) => agentDefinitionHttp<Appearances>(officePath + "/appearances", { signal }),
    enabled: browserOfficeAvailable(),
    refetchOnWindowFocus: true
  });
}

export function AgentCharacter({ appearance, ...props }: CharacterProps) {
  if (appearance === "corgi") return <SpriteCharacter src="/characters/corgi.png" corgi {...props} />;
  if (appearance && /^[0-9a-f]{64}$/.test(appearance)) return <StoredCharacter hash={appearance} {...props} />;
  return <RobotCharacter {...props} />;
}

function StoredCharacter({ hash, ...props }: Omit<CharacterProps, "appearance"> & { hash: string }) {
  const { data } = useQuery({
    queryKey: ["office", "sprite", hash],
    queryFn: ({ signal }) => agentDefinitionHttp<{ png: string }>(officePath + "/sprite?hash=" + hash, { signal }),
    enabled: browserOfficeAvailable(),
    staleTime: Infinity
  });
  if (!data?.png) return <RobotCharacter {...props} />;
  const header = Uint8Array.from(atob(data.png.slice(0, 32)), byte => byte.charCodeAt(0));
  const png = new DataView(header.buffer);
  const rows = png.byteLength >= 24 ? spriteRows(png.getUint32(16), png.getUint32(20)) : undefined;
  return <SpriteCharacter src={"data:image/png;base64," + data.png} rows={rows} {...props} />;
}

function SpriteCharacter({
  src,
  corgi = false,
  rows = 4,
  size,
  state,
  pose,
  phone,
  goalActive,
  voiceActive,
  drinking = false,
  lookAt,
  direction = lookAt ?? "right"
}: Omit<CharacterProps, "appearance"> & { src: string; corgi?: boolean; rows?: 4 | 6 }) {
  const walking = pose === "walking";
  const coffee = drinking && !phone && !walking && pose !== "seated";
  const walkFrames = walking && rows === 6;
  const coffeeFrames = coffee && !lookAt && rows === 6;
  // The original corgi atlas has two right-facing listening poses. Legacy custom
  // atlases use their upright queued pair for walking and coffee.
  const frameState = walking && corgi ? "unknown" : coffee || walking || pose === "standing" ? "queued" : state;
  // Hold a side view for the conversation. The passing pose in an extended
  // sheet has both paws under the body, while the corgi has a listening pose.
  const attentiveFrame = corgi ? frameForState.unknown : rows === 6 ? 17 : frameForState.waiting;
  const firstFrame = lookAt ? attentiveFrame : walkFrames ? 16 : coffeeFrames ? 20 : frameForState[frameState];
  const style = {
    "--character-size": size === undefined ? undefined : size + "px",
    "--frame-start-x": (firstFrame % 4) * (100 / 3) + "%",
    "--frame-end-x": ((firstFrame + 1) % 4) * (100 / 3) + "%",
    "--frame-y": Math.floor(firstFrame / 4) * (100 / (rows - 1)) + "%",
    "--sheet-height": rows * 100 + "%",
    "--sprite-image": `url("${src}")`
  } as CSSProperties;
  let sprite;
  if (walking) {
    sprite = <span aria-hidden="true" className={`${styles.character} ${styles.spriteWalker}`} data-state={state} data-pose={pose} data-direction={direction} style={style}>
      <span className={styles.stride} data-authored={walkFrames || undefined}>
        <span className={`${styles.sprite} ${styles.strideArt}`} data-corgi={corgi} />
        {corgi && <>
          <span className={`${styles.sprite} ${styles.stridePaw}`} data-side="left" />
          <span className={`${styles.sprite} ${styles.stridePaw}`} data-side="right" />
        </>}
      </span>
    </span>;
  } else if (coffee && !coffeeFrames) {
    sprite = <span aria-hidden="true" className={`${styles.character} ${styles.spriteCoffee}`} data-state={state} data-direction={direction} data-looking={lookAt} style={style}>
      <span className={styles.spriteCoffeeBody}>
        <span className={styles.sprite} />
        <svg viewBox="0 0 64 64" shapeRendering="crispEdges"><OfficeCoffee kind={corgi ? "corgi" : "custom"} /></svg>
      </span>
    </span>;
  } else {
    sprite = <span aria-hidden="true" className={`${styles.character} ${styles.sprite}`} data-state={state} data-pose={pose} data-direction={direction} data-looking={lookAt} data-coffee-frames={coffeeFrames || undefined} style={style} />;
  }
  if (!phone && !goalActive && !voiceActive) return sprite;
  return <span className={styles.spriteLayers} data-direction={direction} aria-hidden="true">
    {sprite}
    {voiceActive && <svg className={styles.spriteHeadset} viewBox="0 0 64 64" shapeRendering="crispEdges"><OfficeHeadset /></svg>}
    {phone && <svg className={styles.spriteReceiver} viewBox="0 0 64 64" shapeRendering="crispEdges"><OfficeReceiver id={phone} custom/></svg>}
    {goalActive && <svg className={styles.spriteGoal} viewBox="-8 -7 16 14" shapeRendering="crispEdges"><GoalReticle /></svg>}
  </span>;
}

function RobotCharacter({ source = "control", size, state, pose, phone, drinking, lookAt, direction = lookAt ?? "right", robotVariant, goalActive, voiceActive }: Omit<CharacterProps, "appearance">) {
  const style = { "--character-size": size === undefined ? undefined : size + "px" } as CSSProperties;
  if (pose || state === "idle" || drinking) return <span aria-hidden="true" className={styles.character} data-state={state} data-pose={pose ?? "standing"} data-direction={direction} style={style}>
    <OfficeRobot state={state} pose={pose ?? "standing"} phone={phone} drinking={drinking} looking={!!lookAt} variant={robotVariant} goalActive={goalActive} voiceActive={voiceActive} />
  </span>;
  if (size === undefined) return <ActivityBot source={source} state={state} />;
  return <span aria-hidden="true" className={`${styles.character} ${styles.robot}`} data-state={state} style={style}>
    <ActivityBot source={source} state={state} />
  </span>;
}

export function CharacterPicker({ definitionId }: { definitionId: string }) {
  const [available, setAvailable] = useState(false);
  useEffect(() => setAvailable(browserOfficeAvailable()), []);
  return available ? <BrowserCharacterPicker key={definitionId} definitionId={definitionId} /> : null;
}

function BrowserCharacterPicker({ definitionId }: { definitionId: string }) {
  const appearances = useAgentAppearances();
  const client = useQueryClient();
  const fileInput = useRef<HTMLInputElement>(null);
  const [preparing, setPreparing] = useState(false);
  const [fileError, setFileError] = useState<string>();
  const save = useMutation({
    mutationFn: (sprite: string) => agentDefinitionHttp<Appearances>(officePath + "/appearance", {
      method: "POST",
      body: JSON.stringify({ definitionId, sprite })
    }),
    onSuccess: async next => {
      await client.cancelQueries({ queryKey: appearancesKey });
      client.setQueryData<Appearances>(appearancesKey, current => {
        const updated = { ...(current ?? next) };
        if (next[definitionId]) updated[definitionId] = next[definitionId];
        else delete updated[definitionId];
        return updated;
      });
      return client.invalidateQueries({ queryKey: appearancesKey });
    }
  });

  async function upload(file: File) {
    setPreparing(true);
    setFileError(undefined);
    save.reset();
    try {
      save.mutate(await prepareSprite(file));
    } catch (error) {
      setFileError(error instanceof Error ? error.message : "The PNG could not be read.");
    } finally {
      setPreparing(false);
    }
  }

  const appearance = appearances.data?.[definitionId];
  const custom = Boolean(appearance && appearance !== "corgi");
  const unavailable = !appearances.data;
  const disabled = unavailable || preparing || save.isPending;

  return <fieldset className={styles.picker}>
    <legend>Office character</legend>
    <div className={styles.options}>
      {(["robot", "corgi"] as const).map(sprite => <button
        key={sprite}
        type="button"
        className={styles.option}
        aria-pressed={!unavailable && sprite === (appearance ?? "robot")}
        disabled={disabled}
        onClick={() => {
          setFileError(undefined);
          if (sprite !== (appearance ?? "robot")) save.mutate(sprite);
        }}
      >
        <AgentCharacter appearance={sprite} state="queued" size={40} pose="standing" />
        {sprite === "robot" ? "Robot" : "Corgi"}
      </button>)}
      <button type="button" className={styles.option} data-current={custom} disabled={disabled} onClick={() => fileInput.current?.click()}>
        {custom ? <AgentCharacter appearance={appearance} state="queued" size={40} /> : <Upload className={styles.uploadIcon} size={19} aria-hidden="true" />}
        {custom ? "Replace custom PNG" : "Upload custom PNG"}
      </button>
      <input hidden ref={fileInput} type="file" accept=".png,image/png" aria-label="Custom character PNG" disabled={disabled} onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (file) void upload(file);
      }} />
    </div>
    <p className={styles.hint}>Use a transparent PNG with a 4 × 4 frame grid, or 4 × 6 for dedicated walking and coffee poses.</p>
    {unavailable && appearances.isPending ? <p className={styles.hint} role="status">Loading character…</p> : null}
    {preparing || save.isPending ? <p className={styles.hint} role="status">{preparing ? "Preparing PNG…" : "Saving character…"}</p> : null}
    {fileError || save.error ? <p className={styles.error} role="alert">{fileError ?? save.error?.message}</p> : null}
    {unavailable && appearances.isError ? <p className={styles.error} role="alert">
      {appearances.error.message} <button type="button" onClick={() => void appearances.refetch()}>Retry</button>
    </p> : null}
  </fieldset>;
}

async function prepareSprite(file: File) {
  const header = new DataView(await file.slice(0, 24).arrayBuffer());
  const invalidFormat = "Choose a transparent PNG with a 4 × 4 or 4 × 6 grid of square cells.";
  if (header.byteLength !== 24 || header.getUint32(0) !== 0x89504e47 || header.getUint32(4) !== 0x0d0a1a0a) {
    throw new Error(invalidFormat);
  }
  const width = header.getUint32(16);
  const height = header.getUint32(20);
  const rows = spriteRows(width, height);
  if (!rows) throw new Error(invalidFormat);
  if (Math.max(width, height) > 8192) throw new Error("Choose a PNG no larger than 8192 pixels per side.");

  const image = await createImageBitmap(file).catch(() => { throw new Error("The PNG could not be read."); });
  try {
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("This browser could not prepare the PNG.");

    const minCell = 32;
    let cellSize = Math.min(Math.floor(2048 / rows), Math.max(minCell, Math.round(width / 4)));
    for (;;) {
      canvas.width = cellSize * 4;
      canvas.height = cellSize * rows;
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
      if (!pixels.some((alpha, index) => index % 4 === 3 && alpha < 255)) throw new Error(invalidFormat);
      const base64 = canvas.toDataURL("image/png").split(",")[1];
      // The service accepts a decoded PNG up to 2 MiB.
      if (base64 && base64.length <= 4 * Math.floor((2 * 1024 * 1024) / 3)) return base64;
      if (cellSize === minCell) throw new Error("This PNG could not be resized below 2 MiB.");
      cellSize = Math.max(minCell, Math.floor(cellSize * 0.75));
    }
  } finally {
    image.close();
  }
}
