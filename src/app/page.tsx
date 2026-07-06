'use client'

import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent } from "react";
import Peer, { type DataConnection } from "peerjs";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

type Role = "menu" | "host" | "guest";

type InputState = {
  left: boolean;
  right: boolean;
  jump: boolean;
  punch: boolean;
  hook: boolean;
  dash: boolean;
};

type SkillPress = "punch" | "hook" | "dash";

type PlayerState = {
  id: number;
  name: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  face: 1 | -1;
  onGround: boolean;
  spawnX: number;
  spawnY: number;
  punchCd: number;
  hookCd: number;
  stunLeft: number;
  punchFx: number;
  hookFx: number;
  dashFx: number;
  lastHitBy: number | null;
  lastHitLeft: number;
  score: number;
  respawnTick: number;
  punchHeld: boolean;
  hookHeld: boolean;
  hookPullLeft: number;
  hookTargetX: number;
  hookTargetY: number;
  coyoteLeft: number;
  jumpBufferLeft: number;
  jumpHeld: boolean;
  dashCd: number;
  dashLeft: number;
  dashHeld: boolean;
};

type GameState = {
  mapId: string;
  customMapCode: string | null;
  matchEnded: boolean;
  winnerId: number | null;
  players: PlayerState[];
};

type NetInputMessage = {
  type: "input";
  input: InputState;
  presses?: SkillPress[];
};

type NetStateMessage = {
  type: "state";
  state: GameState;
};

type NetJoinMessage = {
  type: "join";
  nickname: string;
};

type NetStartMessage = {
  type: "start";
  playerId: number;
};

type NetResetMessage = {
  type: "reset";
};

type NetRenameMessage = {
  type: "rename";
  nickname: string;
};

type NetMessage =
  | NetInputMessage
  | NetStateMessage
  | NetJoinMessage
  | NetStartMessage
  | NetResetMessage
  | NetRenameMessage;

const ARENA_HEIGHT = 560;
const PLAYER_W = 34;
const PLAYER_H = 52;
const SCORE_TO_WIN = 50;

const GRAVITY = 1680;
const MOVE_SPEED = 340;
const JUMP_SPEED = 690;
const COYOTE_TIME = 0.03;
const JUMP_BUFFER_TIME = 0.05;
const JUMP_CUT_GRAVITY_MULT = 1.45;

const PUNCH_PUSH_X = 1000;
const PUNCH_PUSH_Y = 220;
const PUNCH_RANGE = 160;
const HOOK_RANGE = 340;
const HOOK_STUN = 0.65;
const PUNCH_COOLDOWN = 1.0;
const HOOK_COOLDOWN = 1.6;
const HOOK_PULL_TIME = 0.12;

// Dash skill (L key): burst forward at 1200px/s. Speed decays as v(t) = 1200*(1-2t)^2
// with t = elapsed seconds. The dash ends when speed decays to ~MOVE_SPEED (340),
// which solves to DASH_DURATION ≈ 0.234s. The 2.5s cooldown starts whenever the
// dash ends (natural expiry, wall/skill/hook/player-collision interruption).
const DASH_INIT_SPEED = 1200;
const DASH_END_SPEED = 340;
const DASH_DURATION = (1 - Math.sqrt(DASH_END_SPEED / DASH_INIT_SPEED)) / 2;
const DASH_COOLDOWN = 2.5;
const DASH_HIT_STUN = 0.5;

const KILL_CREDIT_TIME = 4;
const MAX_PLAYERS = 6;

const CAMERA_DEFAULT_VIEW_WIDTH = 980;
const CAMERA_MAX_SPEED = 860;
const NET_STEP = 1 / 60;
const HOST_BROADCAST_MS = 16;
const HOST_UI_SYNC_MS = 50;
const GUEST_UI_SYNC_MS = 90;
const CONTACT_GAP_X = 8;
const CONTACT_GAP_Y = 6;
const GRID_SIZE = 50;

type Platform = { x: number; y: number; w: number; h: number };
type SpawnPoint = { x: number; y: number };
type SpikeDir = "up" | "down" | "left" | "right";
type Spike = { x: number; y: number; size: number; dir: SpikeDir };

// ---- Platform graph for AI pathfinding ----
type PlatformNode = {
  id: number;
  platform: Platform;
  // Edges to other platforms. Each edge says how to reach the target.
  edges: { targetId: number; type: "walk" | "jump" | "drop"; takeoffX: number; needDash: boolean }[];
};

const JUMP_MAX_HEIGHT = (JUMP_SPEED * JUMP_SPEED) / (2 * GRAVITY); // ≈141px
const JUMP_AIR_TIME = (2 * JUMP_SPEED) / GRAVITY; // ≈0.82s
const JUMP_MAX_HORIZONTAL = MOVE_SPEED * JUMP_AIR_TIME; // ≈280px
const DASH_DISTANCE = 94; // approximate dash horizontal displacement
const JUMP_DASH_MAX_HORIZONTAL = JUMP_MAX_HORIZONTAL + DASH_DISTANCE; // ≈374px

function buildPlatformGraph(platforms: Platform[]): PlatformNode[] {
  const nodes: PlatformNode[] = platforms.map((p, i) => ({ id: i, platform: p, edges: [] }));
  for (let i = 0; i < nodes.length; i++) {
    const a = nodes[i].platform;
    for (let j = 0; j < nodes.length; j++) {
      if (i === j) continue;
      const b = nodes[j].platform;
      const dy = b.y - a.y;
      const ady = Math.abs(dy);
      // Horizontal gap between the two platforms (negative = overlap).
      const gap = Math.max(0, Math.max(a.x, b.x) - Math.min(a.x + a.w, b.x + b.w));

      if (ady < 12) {
        // Same level — walk if gap ≤ 100, jump if ≤ 280, jump+dash if ≤ 374.
        if (gap <= 100) {
          nodes[i].edges.push({ targetId: j, type: "walk", takeoffX: 0, needDash: false });
        } else if (gap <= JUMP_MAX_HORIZONTAL) {
          // Takeoff from the edge of A closest to B.
          const takeoffX = b.x > a.x ? a.x + a.w - 10 : a.x + 10;
          nodes[i].edges.push({ targetId: j, type: "jump", takeoffX, needDash: false });
        } else if (gap <= JUMP_DASH_MAX_HORIZONTAL) {
          const takeoffX = b.x > a.x ? a.x + a.w - 10 : a.x + 10;
          nodes[i].edges.push({ targetId: j, type: "jump", takeoffX, needDash: true });
        }
      } else if (dy < 0 && ady <= JUMP_MAX_HEIGHT) {
        // B is above A and reachable by jumping.
        const horizDist = gap > 0 ? gap : 0;
        if (horizDist <= JUMP_MAX_HORIZONTAL) {
          const takeoffX = b.x + b.w / 2;
          nodes[i].edges.push({ targetId: j, type: "jump", takeoffX, needDash: false });
        } else if (horizDist <= JUMP_DASH_MAX_HORIZONTAL) {
          const takeoffX = b.x > a.x ? a.x + a.w - 10 : a.x + 10;
          nodes[i].edges.push({ targetId: j, type: "jump", takeoffX, needDash: true });
        }
      } else if (dy > 0) {
        // B is below A — can drop if B is horizontally reachable from A's edge.
        const aLeft = a.x, aRight = a.x + a.w;
        const bLeft = b.x, bRight = b.x + b.w;
        // B must overlap or be within ~50px of A's horizontal extent.
        if (bRight > aLeft - 50 && bLeft < aRight + 50) {
          const takeoffX = b.x + b.w / 2 < a.x + a.w / 2 ? a.x + 10 : a.x + a.w - 10;
          nodes[i].edges.push({ targetId: j, type: "drop", takeoffX, needDash: false });
        }
      }
    }
  }
  return nodes;
}

// BFS shortest path on the platform graph. Returns platform id sequence or null.
function findPlatformPath(graph: PlatformNode[], fromId: number, toId: number): number[] | null {
  if (fromId === toId) return [fromId];
  const visited = new Set<number>([fromId]);
  const queue: { id: number; path: number[] }[] = [{ id: fromId, path: [fromId] }];
  while (queue.length > 0) {
    const { id, path } = queue.shift()!;
    const node = graph[id];
    if (!node) continue;
    for (const edge of node.edges) {
      if (visited.has(edge.targetId)) continue;
      visited.add(edge.targetId);
      const newPath = [...path, edge.targetId];
      if (edge.targetId === toId) return newPath;
      queue.push({ id: edge.targetId, path: newPath });
    }
  }
  return null;
}

// Find which platform a player is standing on (or closest to). Returns -1 if none.
function findPlayerPlatform(player: PlayerState, graph: PlatformNode[]): number {
  const feetY = player.y + PLAYER_H;
  let bestId = -1;
  let bestDist = Infinity;
  for (const node of graph) {
    const p = node.platform;
    // Player must be roughly on top of the platform.
    if (Math.abs(feetY - p.y) <= 6 && player.x + PLAYER_W > p.x + 2 && player.x < p.x + p.w - 2) {
      return node.id;
    }
    // Otherwise track closest platform by vertical distance.
    const d = Math.abs(feetY - p.y);
    if (d < bestDist) {
      bestDist = d;
      bestId = node.id;
    }
  }
  return bestId;
}

// Find the nearest platform edge to a player. Returns {x, dir} where dir is
// the direction toward the edge (-1 = left edge, 1 = right edge).
function nearestPlatformEdge(player: PlayerState, platform: Platform): { x: number; dir: -1 | 1; dist: number } {
  const leftEdge = platform.x;
  const rightEdge = platform.x + platform.w;
  const playerCenter = player.x + PLAYER_W / 2;
  const distLeft = playerCenter - leftEdge;
  const distRight = rightEdge - playerCenter;
  if (distLeft < distRight) {
    return { x: leftEdge, dir: -1, dist: distLeft };
  }
  return { x: rightEdge, dir: 1, dist: distRight };
}

// ---- Tile-based map editor (v3 map code) ----
// The map is a 512×512 grid of 20px cells. Each cell holds one tile type.
// Tile type ids are stable: adding new tile types later keeps old codes valid
// (unknown ids are ignored on decode).
//   1 = spawn anchor (green flag, no collision)
//   2 = brick (solid platform, fills the cell)
//   3 = up spike    (triangle, base on the cell's BOTTOM edge)
//   4 = down spike  (triangle, base on the cell's TOP edge)
//   5 = left spike  (triangle, base on the cell's RIGHT edge)
//   6 = right spike (triangle, base on the cell's LEFT edge)
type EditorTileId = 1 | 2 | 3 | 4 | 5 | 6;
type TileCell = [number, number, EditorTileId];
type TileMapCodePayload = {
  v: 3;
  name?: string;
  cell: number;
  grid: number;
  tiles: TileCell[];
};

type TileEntry = [number, number, number];
type MapCodePayload = { v: 1; name?: string; tiles: TileEntry[] };
type RectEntry = [number, number, number, number];
type SpawnEntry = [number, number];
type RectMapCodePayload = { v: 2; name?: string; rects: RectEntry[]; spawns: SpawnEntry[] };
type ArenaMap = {
  id: string;
  name: string;
  width: number;
  wallLeft: boolean;
  wallRight: boolean;
  spawns: SpawnPoint[];
  platforms: Platform[];
  spikes?: Spike[];
};

type RoomListEntry = {
  id: string;
  host: string;
  mapId: string;
  mapName: string;
  players: number;
  updatedAt: number;
};

const LOBBY_RELAY_ID = "parkour-lobby-relay-v1";
const ROOM_STALE_MS = 12_000;

const MAPS: ArenaMap[] = [
  {
    id: "compact",
    name: "紧凑乱斗",
    width: 1680,
    wallLeft: true,
    wallRight: true,
    spawns: [
      { x: 70, y: 470 - PLAYER_H },
      { x: 35, y: 330 - PLAYER_H },
      { x: 95, y: 330 - PLAYER_H },
      { x: 340, y: 470 - PLAYER_H },
      { x: 1170, y: 470 - PLAYER_H },
      { x: 1290, y: 360 - PLAYER_H },
      { x: 1470, y: 305 - PLAYER_H },
      { x: 1600, y: 470 - PLAYER_H },
    ],
    platforms: [
      { x: 0, y: 470, w: 140, h: 90 },
      { x: 320, y: 470, w: 220, h: 90 },
      { x: 650, y: 470, w: 350, h: 90 },
      { x: 1090, y: 470, w: 150, h: 90 },
      { x: 1590, y: 470, w: 90, h: 90 },
      { x: 0, y: 330, w: 150, h: 16 },
      { x: 400, y: 390, w: 140, h: 16 },
      { x: 760, y: 350, w: 170, h: 16 },
      { x: 1020, y: 300, w: 170, h: 16 },
      { x: 1270, y: 360, w: 180, h: 16 },
      { x: 1360, y: 470, w: 90, h: 90 },
      { x: 1450, y: 305, w: 130, h: 16 },
    ],
  },
  {
    id: "sky",
    name: "空中断层",
    width: 1680,
    wallLeft: true,
    wallRight: true,
    spawns: [
      { x: 110, y: 500 - PLAYER_H },
      { x: 170, y: 500 - PLAYER_H },
      { x: 390, y: 500 - PLAYER_H },
      { x: 450, y: 500 - PLAYER_H },
      { x: 690, y: 500 - PLAYER_H },
      { x: 750, y: 500 - PLAYER_H },
    ],
    platforms: [
      { x: 80, y: 500, w: 180, h: 18 },
      { x: 360, y: 500, w: 170, h: 18 },
      { x: 660, y: 500, w: 190, h: 18 },
      { x: 980, y: 500, w: 170, h: 18 },
      { x: 1270, y: 500, w: 180, h: 18 },
      { x: 1510, y: 500, w: 150, h: 18 },
      { x: 230, y: 390, w: 130, h: 16 },
      { x: 540, y: 390, w: 130, h: 16 },
      { x: 860, y: 390, w: 130, h: 16 },
      { x: 1170, y: 390, w: 130, h: 16 },
      { x: 1450, y: 390, w: 120, h: 16 },
      { x: 150, y: 280, w: 120, h: 16 },
      { x: 460, y: 280, w: 120, h: 16 },
      { x: 760, y: 280, w: 120, h: 16 },
      { x: 1060, y: 280, w: 120, h: 16 },
      { x: 1350, y: 280, w: 120, h: 16 },
      { x: 300, y: 170, w: 110, h: 16 },
      { x: 610, y: 170, w: 110, h: 16 },
      { x: 920, y: 170, w: 110, h: 16 },
      { x: 1220, y: 170, w: 110, h: 16 },
    ],
  },
  {
    id: "wide_void",
    name: "深渊长桥",
    width: 3200,
    wallLeft: false,
    wallRight: false,
    spawns: [
      { x: 420, y: 500 - PLAYER_H },
      { x: 520, y: 500 - PLAYER_H },
      { x: 1320, y: 500 - PLAYER_H },
      { x: 1420, y: 500 - PLAYER_H },
      { x: 2320, y: 500 - PLAYER_H },
      { x: 2420, y: 500 - PLAYER_H },
    ],
    platforms: [
      { x: 260, y: 500, w: 460, h: 20 },
      { x: 860, y: 500, w: 520, h: 20 },
      { x: 1520, y: 500, w: 480, h: 20 },
      { x: 2140, y: 500, w: 480, h: 20 },
      { x: 560, y: 400, w: 160, h: 16 },
      { x: 980, y: 380, w: 180, h: 16 },
      { x: 1360, y: 340, w: 180, h: 16 },
      { x: 1760, y: 300, w: 180, h: 16 },
      { x: 2160, y: 360, w: 180, h: 16 },
      { x: 2500, y: 420, w: 140, h: 16 },
      { x: 740, y: 250, w: 150, h: 16 },
      { x: 1160, y: 220, w: 150, h: 16 },
      { x: 1580, y: 210, w: 150, h: 16 },
      { x: 2000, y: 240, w: 150, h: 16 },
    ],
  },
  {
    // 1.5× the width of wide_void (3200 → 4800). Strictly three layers:
    // bottom (y=500), middle (y=370), top (y=240). Region flavor comes from
    // platform shape/spacing, not extra heights. No spikes, no side walls.
    id: "triple_tower",
    name: "三层深渊",
    width: 4800,
    wallLeft: false,
    wallRight: false,
    spawns: [
      { x: 360, y: 500 - PLAYER_H },
      { x: 460, y: 500 - PLAYER_H },
      { x: 1860, y: 500 - PLAYER_H },
      { x: 1960, y: 500 - PLAYER_H },
      { x: 3260, y: 500 - PLAYER_H },
      { x: 3360, y: 500 - PLAYER_H },
      { x: 4260, y: 500 - PLAYER_H },
      { x: 4360, y: 500 - PLAYER_H },
    ],
    platforms: [
      // ===== Bottom layer (y=500): bridges with varied gaps =====
      // Zone A — two medium bridges
      { x: 200, y: 500, w: 360, h: 20 },
      { x: 720, y: 500, w: 280, h: 20 },
      // Zone B — long bridge + wide gap (punishing)
      { x: 1180, y: 500, w: 420, h: 20 },
      { x: 1820, y: 500, w: 360, h: 20 },
      // Zone C — short islands
      { x: 2360, y: 500, w: 200, h: 20 },
      { x: 2740, y: 500, w: 200, h: 20 },
      { x: 3120, y: 500, w: 200, h: 20 },
      // Zone D — solid ground
      { x: 3520, y: 500, w: 420, h: 20 },
      { x: 4080, y: 500, w: 420, h: 20 },

      // ===== Middle layer (y=370): sparse, offset from bottom =====
      { x: 460, y: 370, w: 180, h: 16 },
      { x: 1000, y: 370, w: 160, h: 16 },
      { x: 1500, y: 370, w: 180, h: 16 },
      { x: 2080, y: 370, w: 160, h: 16 },
      { x: 2560, y: 370, w: 160, h: 16 },
      { x: 3020, y: 370, w: 160, h: 16 },
      { x: 3500, y: 370, w: 180, h: 16 },
      { x: 4120, y: 370, w: 200, h: 16 },

      // ===== Top layer (y=240): sparse perches =====
      { x: 640, y: 240, w: 160, h: 16 },
      { x: 1400, y: 240, w: 160, h: 16 },
      { x: 2200, y: 240, w: 160, h: 16 },
      { x: 2840, y: 240, w: 160, h: 16 },
      { x: 3800, y: 240, w: 180, h: 16 },
      { x: 4380, y: 240, w: 200, h: 16 },
    ],
  },
];

const EDITOR_BLOCKS: { id: TileId; name: string; category: string }[] = [
  { id: 1, name: "重生锚", category: "复活" },
  { id: 2, name: "砖头", category: "障碍" },
  { id: 3, name: "上半砖", category: "障碍" },
  { id: 4, name: "下半砖", category: "障碍" },
  { id: 5, name: "左半砖", category: "障碍" },
  { id: 6, name: "右半砖", category: "障碍" },
  { id: 7, name: "上尖刺", category: "陷阱" },
  { id: 8, name: "下尖刺", category: "陷阱" },
  { id: 9, name: "左尖刺", category: "陷阱" },
  { id: 10, name: "右尖刺", category: "陷阱" },
];

const inputMap: Record<string, keyof InputState> = {
  KeyA: "left",
  KeyD: "right",
  KeyW: "jump",
  KeyJ: "punch",
  KeyK: "hook",
  KeyL: "dash",
};

function initialInput(): InputState {
  return { left: false, right: false, jump: false, punch: false, hook: false, dash: false };
}

function sameInput(a: InputState, b: InputState): boolean {
  return a.left === b.left && a.right === b.right && a.jump === b.jump && a.punch === b.punch && a.hook === b.hook && a.dash === b.dash;
}

function getMapById(mapId: string): ArenaMap {
  return MAPS.find((m) => m.id === mapId) ?? MAPS[0];
}

function encodeMapCode(payload: MapCodePayload): string {
  const json = JSON.stringify(payload);
  const utf8 = new TextEncoder().encode(json);
  let raw = "";
  for (const byte of utf8) raw += String.fromCharCode(byte);
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeMapCode(code: string): MapCodePayload | null {
  const trimmed = code.trim();
  if (!trimmed) return null;
  try {
    const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const raw = atob(padded);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<MapCodePayload>;
    if (parsed.v !== 1 || !Array.isArray(parsed.tiles)) return null;
    const safeTiles: TileEntry[] = [];
    for (const row of parsed.tiles) {
      if (!Array.isArray(row) || row.length !== 3) continue;
      const [x, y, id] = row;
      if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(id)) continue;
      if (id < 1 || id > 10) continue;
      safeTiles.push([x, y, id as TileId]);
    }
    return { v: 1, name: typeof parsed.name === "string" ? parsed.name.slice(0, 24) : undefined, tiles: safeTiles };
  } catch {
    return null;
  }
}

function encodeRectMapCode(payload: RectMapCodePayload): string {
  const json = JSON.stringify(payload);
  const utf8 = new TextEncoder().encode(json);
  let raw = "";
  for (const byte of utf8) raw += String.fromCharCode(byte);
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeRectMapCode(code: string): RectMapCodePayload | null {
  const trimmed = code.trim();
  if (!trimmed) return null;
  try {
    const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const raw = atob(padded);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<RectMapCodePayload>;
    if (parsed.v !== 2 || !Array.isArray(parsed.rects) || !Array.isArray(parsed.spawns)) return null;
    const safeRects: RectEntry[] = [];
    for (const row of parsed.rects) {
      if (!Array.isArray(row) || row.length !== 4) continue;
      const [x, y, w, h] = row;
      if (![x, y, w, h].every((n) => Number.isFinite(n))) continue;
      safeRects.push([Math.round(x), Math.round(y), Math.max(8, Math.round(w)), Math.max(8, Math.round(h))]);
    }
    const safeSpawns: SpawnEntry[] = [];
    for (const row of parsed.spawns) {
      if (!Array.isArray(row) || row.length !== 2) continue;
      const [x, y] = row;
      if (![x, y].every((n) => Number.isFinite(n))) continue;
      safeSpawns.push([Math.round(x), Math.round(y)]);
    }
    return { v: 2, name: typeof parsed.name === "string" ? parsed.name.slice(0, 24) : undefined, rects: safeRects, spawns: safeSpawns };
  } catch {
    return null;
  }
}

function buildArenaMapFromCode(code: string): ArenaMap | null {
  const payload = decodeMapCode(code);
  if (!payload) return null;
  const tiles = payload.tiles;
  const unique = new Map<string, TileId>();
  for (const [gx, gy, id] of tiles) {
    unique.set(`${gx},${gy}`, id);
  }
  const cells = [...unique.entries()].map(([k, id]) => {
    const [sx, sy] = k.split(",");
    return { gx: Number(sx), gy: Number(sy), id };
  });

  const minGX = cells.length > 0 ? Math.min(...cells.map((c) => c.gx)) : 0;
  const maxGX = cells.length > 0 ? Math.max(...cells.map((c) => c.gx)) : 24;
  const shiftGX = minGX < 0 ? -minGX + 2 : 2;

  const spawns: SpawnPoint[] = [];
  const platforms: Platform[] = [];
  const spikes: Spike[] = [];

  for (const cell of cells) {
    const x = (cell.gx + shiftGX) * GRID_SIZE;
    const y = cell.gy * GRID_SIZE;
    if (cell.id === 1) {
      spawns.push({ x: x + (GRID_SIZE - PLAYER_W) / 2, y: y + GRID_SIZE - PLAYER_H });
      continue;
    }
    if (cell.id === 2) {
      platforms.push({ x, y, w: GRID_SIZE, h: GRID_SIZE });
      continue;
    }
    if (cell.id === 3) {
      platforms.push({ x, y, w: GRID_SIZE, h: GRID_SIZE / 2 });
      continue;
    }
    if (cell.id === 4) {
      platforms.push({ x, y: y + GRID_SIZE / 2, w: GRID_SIZE, h: GRID_SIZE / 2 });
      continue;
    }
    if (cell.id === 5) {
      platforms.push({ x, y, w: GRID_SIZE / 2, h: GRID_SIZE });
      continue;
    }
    if (cell.id === 6) {
      platforms.push({ x: x + GRID_SIZE / 2, y, w: GRID_SIZE / 2, h: GRID_SIZE });
      continue;
    }
    if (cell.id >= 7 && cell.id <= 10) {
      const dir: SpikeDir = cell.id === 7 ? "up" : cell.id === 8 ? "down" : cell.id === 9 ? "left" : "right";
      spikes.push({ x, y, size: GRID_SIZE, dir });
    }
  }

  if (spawns.length === 0) {
    spawns.push({ x: 220, y: 420 - PLAYER_H }, { x: 300, y: 420 - PLAYER_H });
  }

  const contentRight = (maxGX + shiftGX + 1) * GRID_SIZE;
  const width = Math.max(1600, contentRight + 400);
  return {
    id: "custom",
    name: payload.name?.trim() ? `自定义:${payload.name.trim()}` : "自定义地图",
    width,
    wallLeft: true,
    wallRight: true,
    spawns,
    platforms,
    spikes,
  };
}

// ---- v3 tile map code ----
const EDITOR_CELL = 20;
const EDITOR_GRID = 512;

const TILE_BLOCKS: { id: EditorTileId; name: string; category: string }[] = [
  { id: 1, name: "重生锚", category: "旗帜" },
  { id: 2, name: "砖头", category: "障碍物" },
  { id: 3, name: "上尖刺", category: "陷阱" },
  { id: 4, name: "下尖刺", category: "陷阱" },
  { id: 5, name: "左尖刺", category: "陷阱" },
  { id: 6, name: "右尖刺", category: "陷阱" },
];

function encodeTileMapCode(payload: TileMapCodePayload): string {
  const json = JSON.stringify(payload);
  const utf8 = new TextEncoder().encode(json);
  let raw = "";
  for (const byte of utf8) raw += String.fromCharCode(byte);
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeTileMapCode(code: string): TileMapCodePayload | null {
  const trimmed = code.trim();
  if (!trimmed) return null;
  try {
    const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const raw = atob(padded);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<TileMapCodePayload>;
    if (parsed.v !== 3 || !Array.isArray(parsed.tiles)) return null;
    const cell = typeof parsed.cell === "number" && parsed.cell > 0 ? parsed.cell : EDITOR_CELL;
    const grid = typeof parsed.grid === "number" && parsed.grid > 0 ? parsed.grid : EDITOR_GRID;
    // Deduplicate by cell coordinate, keep last write; ignore unknown tile ids
    // so old codes stay valid when new tile types are added later.
    const unique = new Map<string, EditorTileId>();
    for (const row of parsed.tiles) {
      if (!Array.isArray(row) || row.length !== 3) continue;
      const [gx, gy, id] = row;
      if (!Number.isInteger(gx) || !Number.isInteger(gy) || !Number.isInteger(id)) continue;
      if (gx < 0 || gy < 0 || gx >= grid || gy >= grid) continue;
      if (id < 1 || id > 6) continue;
      unique.set(`${gx},${gy}`, id as EditorTileId);
    }
    const tiles: TileCell[] = [...unique.entries()].map(([k, id]) => {
      const [sx, sy] = k.split(",");
      return [Number(sx), Number(sy), id] as TileCell;
    });
    return { v: 3, name: typeof parsed.name === "string" ? parsed.name.slice(0, 24) : undefined, cell, grid, tiles };
  } catch {
    return null;
  }
}

function buildArenaMapFromTileCode(code: string): ArenaMap | null {
  const payload = decodeTileMapCode(code);
  if (!payload) return null;
  const cell = payload.cell;
  const platforms: Platform[] = [];
  const spikes: Spike[] = [];
  const spawns: SpawnPoint[] = [];
  for (const [gx, gy, id] of payload.tiles) {
    const x = gx * cell;
    const y = gy * cell;
    if (id === 1) {
      // Spawn the player so its feet rest at the bottom of the flag cell.
      // The player is taller than a cell, so the body extends upward, but
      // the feet are at the flag cell's bottom edge — the player stands on
      // whatever platform is directly below the flag. This avoids spawning
      // the player embedded in the floor below.
      spawns.push({ x: x + (cell - PLAYER_W) / 2, y: y + cell - PLAYER_H });
    } else if (id === 2) {
      platforms.push({ x, y, w: cell, h: cell });
    } else if (id === 3) {
      spikes.push({ x, y, size: cell, dir: "up" });
    } else if (id === 4) {
      spikes.push({ x, y, size: cell, dir: "down" });
    } else if (id === 5) {
      spikes.push({ x, y, size: cell, dir: "left" });
    } else if (id === 6) {
      spikes.push({ x, y, size: cell, dir: "right" });
    }
  }
  if (spawns.length === 0) {
    spawns.push({ x: cell * 4 + (cell - PLAYER_W) / 2, y: cell * 20 - PLAYER_H });
  }
  const width = payload.grid * cell;
  return {
    id: "custom",
    name: payload.name?.trim() ? `自定义:${payload.name.trim()}` : "自定义地图",
    width,
    wallLeft: true,
    wallRight: true,
    spawns,
    platforms,
    spikes,
  };
}

function buildArenaMapFromRectCode(code: string): ArenaMap | null {
  const payload = decodeRectMapCode(code);
  if (!payload) return null;
  const platforms: Platform[] = payload.rects.map(([x, y, w, h]) => ({ x, y, w, h }));
  let spawns: SpawnPoint[] = payload.spawns.map(([x, y]) => ({ x, y }));
  if (spawns.length === 0) {
    spawns = [{ x: 220, y: 420 - PLAYER_H }, { x: 300, y: 420 - PLAYER_H }];
  }
  const maxRight = platforms.reduce((m, p) => Math.max(m, p.x + p.w), 0);
  const width = Math.max(1600, maxRight + 400);
  return {
    id: "custom",
    name: payload.name?.trim() ? `自定义:${payload.name.trim()}` : "自定义地图",
    width,
    wallLeft: true,
    wallRight: true,
    spawns,
    platforms,
  };
}

function mapFromState(state: GameState): ArenaMap {
  if (!state.customMapCode) return getMapById(state.mapId);
  return buildArenaMapFromTileCode(state.customMapCode) ?? getMapById(state.mapId);
}

type LobbyMessage =
  | { type: "lobby-sync"; rooms: RoomListEntry[] }
  | { type: "lobby-upsert"; entry: RoomListEntry }
  | { type: "lobby-remove"; roomId: string }
  | { type: "lobby-refresh" };

function sanitizeRoomList(input: RoomListEntry[]): RoomListEntry[] {
  const now = Date.now();
  const newestById = new Map<string, RoomListEntry>();
  for (const room of input) {
    const prev = newestById.get(room.id);
    if (!prev || room.updatedAt > prev.updatedAt) {
      newestById.set(room.id, room);
    }
  }
  return [...newestById.values()]
    .filter((r) => now - r.updatedAt < ROOM_STALE_MS)
    // Keep ordering stable so room cards do not jump around on every heartbeat.
    .sort((a, b) => a.id.localeCompare(b.id))
    .slice(0, 64);
}

function isGroundedSpawn(spawn: SpawnPoint, map: ArenaMap): boolean {
  const feetY = spawn.y + PLAYER_H;
  return map.platforms.some((p) => {
    const onTop = Math.abs(feetY - p.y) <= 3;
    const hasFootSupport = spawn.x + PLAYER_W > p.x + 4 && spawn.x < p.x + p.w - 4;
    return onTop && hasFootSupport;
  });
}

function getSafeSpawns(map: ArenaMap): SpawnPoint[] {
  const safe = map.spawns.filter((spawn) => isGroundedSpawn(spawn, map));
  return safe.length > 0 ? safe : map.spawns;
}

function getSpawnFromMap(index: number, map: ArenaMap, randomize = false) {
  const safeSpawns = getSafeSpawns(map);
  if (randomize) {
    return safeSpawns[Math.floor(Math.random() * safeSpawns.length)];
  }
  return safeSpawns[index % safeSpawns.length];
}

function makePlayer(id: number, name: string, mapId: string, mapOverride?: ArenaMap): PlayerState {
  const map = mapOverride ?? getMapById(mapId);
  const spawn = getSpawnFromMap(id - 1, map, true);
  return {
    id,
    name,
    x: spawn.x,
    y: spawn.y,
    vx: 0,
    vy: 0,
    face: 1,
    onGround: false,
    spawnX: spawn.x,
    spawnY: spawn.y,
    punchCd: 0,
    hookCd: 0,
    stunLeft: 0,
    punchFx: 0,
    hookFx: 0,
    dashFx: 0,
    lastHitBy: null,
    lastHitLeft: 0,
    score: 0,
    respawnTick: 0,
    punchHeld: false,
    hookHeld: false,
    hookPullLeft: 0,
    hookTargetX: spawn.x,
    hookTargetY: spawn.y,
    coyoteLeft: 0,
    jumpBufferLeft: 0,
    jumpHeld: false,
    dashCd: 0,
    dashLeft: 0,
    dashHeld: false,
  };
}

function makeHostGame(hostName: string, mapId: string, customMapCode: string | null = null): GameState {
  const arena = customMapCode ? buildArenaMapFromTileCode(customMapCode) ?? getMapById(mapId) : getMapById(mapId);
  return {
    mapId,
    customMapCode,
    matchEnded: false,
    winnerId: null,
    players: [makePlayer(1, hostName, mapId, arena)],
  };
}

function respawnPlayer(player: PlayerState, map: ArenaMap) {
  const spawn = getSpawnFromMap(player.id - 1, map, true);
  player.spawnX = spawn.x;
  player.spawnY = spawn.y;
  player.x = spawn.x;
  // Preset maps spawn 260px above and fall in (visual effect). Custom maps
  // (from the tile editor) spawn directly at the anchor — they may have no
  // platform below the spawn, so falling would cause infinite death loops.
  player.y = map.id === "custom" ? spawn.y : spawn.y - 260;
  player.vx = 0;
  player.vy = 0;
  // Respawn fully resets every skill cooldown so the player can fight back immediately.
  player.punchCd = 0;
  player.hookCd = 0;
  player.stunLeft = 0;
  player.lastHitBy = null;
  player.lastHitLeft = 0;
  player.respawnTick += 1;
  player.punchHeld = false;
  player.hookHeld = false;
  player.hookPullLeft = 0;
  player.hookTargetX = spawn.x;
  player.hookTargetY = spawn.y;
  player.coyoteLeft = 0;
  player.jumpBufferLeft = 0;
  player.jumpHeld = false;
  player.dashCd = 0;
  player.dashLeft = 0;
  player.dashHeld = false;
  player.dashFx = 0;
}

function overlap(a: PlayerState, b: PlayerState): boolean {
  return a.x < b.x + PLAYER_W && a.x + PLAYER_W > b.x && a.y < b.y + PLAYER_H && a.y + PLAYER_H > b.y;
}

function isNearBodyContact(a: { x: number; y: number }, b: { x: number; y: number }): boolean {
  const leftA = a.x;
  const rightA = a.x + PLAYER_W;
  const topA = a.y;
  const bottomA = a.y + PLAYER_H;
  const leftB = b.x;
  const rightB = b.x + PLAYER_W;
  const topB = b.y;
  const bottomB = b.y + PLAYER_H;
  const gapX = Math.max(0, Math.max(leftA, leftB) - Math.min(rightA, rightB));
  const gapY = Math.max(0, Math.max(topA, topB) - Math.min(bottomA, bottomB));
  const overlapY = Math.min(bottomA, bottomB) - Math.max(topA, topB);
  return gapX <= CONTACT_GAP_X && gapY <= CONTACT_GAP_Y && overlapY > PLAYER_H * 0.3;
}

function pointInTriangle(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
): boolean {
  const v0x = cx - ax;
  const v0y = cy - ay;
  const v1x = bx - ax;
  const v1y = by - ay;
  const v2x = px - ax;
  const v2y = py - ay;
  const dot00 = v0x * v0x + v0y * v0y;
  const dot01 = v0x * v1x + v0y * v1y;
  const dot02 = v0x * v2x + v0y * v2y;
  const dot11 = v1x * v1x + v1y * v1y;
  const dot12 = v1x * v2x + v1y * v2y;
  const inv = 1 / (dot00 * dot11 - dot01 * dot01 || 1);
  const u = (dot11 * dot02 - dot01 * dot12) * inv;
  const v = (dot00 * dot12 - dot01 * dot02) * inv;
  return u >= 0 && v >= 0 && u + v <= 1;
}

function playerHitsSpike(player: PlayerState, spike: Spike): boolean {
  const boxLeft = player.x;
  const boxTop = player.y;
  const boxRight = player.x + PLAYER_W;
  const boxBottom = player.y + PLAYER_H;
  if (boxRight <= spike.x || boxLeft >= spike.x + spike.size || boxBottom <= spike.y || boxTop >= spike.y + spike.size) {
    return false;
  }

  const sx = spike.x;
  const sy = spike.y;
  const s = spike.size;
  const tri =
    spike.dir === "up"
      ? [sx, sy + s, sx + s, sy + s, sx + s / 2, sy]
      : spike.dir === "down"
        ? [sx, sy, sx + s, sy, sx + s / 2, sy + s]
        : spike.dir === "left"
          ? [sx, sy, sx, sy + s, sx + s, sy + s / 2]
          : [sx + s, sy, sx + s, sy + s, sx, sy + s / 2];

  const samples: [number, number][] = [
    [boxLeft + 2, boxTop + 2],
    [boxRight - 2, boxTop + 2],
    [boxLeft + 2, boxBottom - 2],
    [boxRight - 2, boxBottom - 2],
    [(boxLeft + boxRight) / 2, (boxTop + boxBottom) / 2],
  ];

  for (const [px, py] of samples) {
    if (pointInTriangle(px, py, tri[0], tri[1], tri[2], tri[3], tri[4], tri[5])) {
      return true;
    }
  }
  return false;
}

function dashSpeed(player: PlayerState): number {
  if (player.dashLeft <= 0) return 0;
  const elapsed = Math.max(0, DASH_DURATION - player.dashLeft);
  const t = Math.min(DASH_DURATION, elapsed);
  return DASH_INIT_SPEED * (1 - 2 * t) * (1 - 2 * t);
}

function endDash(player: PlayerState) {
  player.dashLeft = 0;
  player.dashCd = DASH_COOLDOWN;
}

function updatePlayerPhysics(player: PlayerState, input: InputState, dt: number, map: ArenaMap): number | null {
  const wasDashing = player.dashLeft > 0;

  player.punchCd = Math.max(0, player.punchCd - dt);
  player.hookCd = Math.max(0, player.hookCd - dt);
  player.stunLeft = Math.max(0, player.stunLeft - dt);
  player.punchFx = Math.max(0, player.punchFx - dt);
  player.hookFx = Math.max(0, player.hookFx - dt);
  player.dashFx = Math.max(0, player.dashFx - dt);
  player.lastHitLeft = Math.max(0, player.lastHitLeft - dt);
  player.hookPullLeft = Math.max(0, player.hookPullLeft - dt);
  player.coyoteLeft = Math.max(0, player.coyoteLeft - dt);
  player.jumpBufferLeft = Math.max(0, player.jumpBufferLeft - dt);
  player.dashCd = Math.max(0, player.dashCd - dt);
  player.dashLeft = Math.max(0, player.dashLeft - dt);
  if (player.lastHitLeft <= 0) {
    player.lastHitBy = null;
  }

  // A dash that ran out naturally starts its cooldown now.
  if (wasDashing && player.dashLeft <= 0) {
    player.dashCd = DASH_COOLDOWN;
  }

  const isDashing = player.dashLeft > 0;
  // While dashing, A/D/W are disabled — the dash drives horizontal motion.
  const disabled = player.stunLeft > 0 || isDashing;
  const left = !disabled && input.left;
  const right = !disabled && input.right;
  const jump = !disabled && input.jump;
  const jumpPressed = jump && !player.jumpHeld;
  player.jumpHeld = jump;

  if (jumpPressed) {
    player.jumpBufferLeft = JUMP_BUFFER_TIME;
  }
  // Allow hold-to-jump: while W is held, keep a small jump buffer so landing can chain into the next jump.
  if (jump) {
    player.jumpBufferLeft = Math.max(player.jumpBufferLeft, JUMP_BUFFER_TIME);
  }

  if (player.hookPullLeft > 0) {
    // Pull the hooked player toward the target over a few frames to avoid camera snap-jumps.
    const pullT = Math.min(1, dt * 24);
    player.x += (player.hookTargetX - player.x) * pullT;
    player.y += (player.hookTargetY - player.y) * pullT;
    player.vx = 0;
    player.vy = 0;
    player.onGround = false;
  }

  if (isDashing) {
    // Dash overrides horizontal velocity with the decaying dash speed.
    player.vx = player.face * dashSpeed(player);
  } else if (left === right) {
    player.vx *= player.onGround ? 0.75 : 0.94;
  } else {
    player.vx = (left ? -1 : 1) * MOVE_SPEED;
    player.face = left ? -1 : 1;
  }

  if (player.onGround) {
    player.coyoteLeft = COYOTE_TIME;
  }

  // No jumping while dashing.
  if (!isDashing && player.jumpBufferLeft > 0 && player.onGround) {
    player.vy = -JUMP_SPEED;
    player.onGround = false;
    player.coyoteLeft = 0;
    player.jumpBufferLeft = 0;
  }

  if (player.hookPullLeft <= 0) {
    player.vy += GRAVITY * dt;
    if (!isDashing && !jump && player.vy < 0) {
      player.vy += GRAVITY * (JUMP_CUT_GRAVITY_MULT - 1) * dt;
    }
  }

  const prevX = player.x;
  const prevY = player.y;

  if (player.hookPullLeft <= 0) {
    player.x += player.vx * dt;
  }

  for (const p of map.platforms) {
    const overlaps = player.x < p.x + p.w && player.x + PLAYER_W > p.x && player.y < p.y + p.h && player.y + PLAYER_H > p.y;
    if (!overlaps) continue;
    const prevRight = prevX + PLAYER_W;
    const prevLeft = prevX;
    const currRight = player.x + PLAYER_W;
    const currLeft = player.x;
    const overlapVert = player.y + PLAYER_H > p.y + 1 && player.y < p.y + p.h - 1;
    if (!overlapVert) continue;

    if (player.vx > 0 && prevRight <= p.x && currRight >= p.x) {
      player.x = p.x - PLAYER_W;
      player.vx = 0;
      // Hitting a wall interrupts an active dash.
      if (player.dashLeft > 0) endDash(player);
    } else if (player.vx < 0 && prevLeft >= p.x + p.w && currLeft <= p.x + p.w) {
      player.x = p.x + p.w;
      player.vx = 0;
      if (player.dashLeft > 0) endDash(player);
    }
  }

  const prevYAfterX = player.y;
  if (player.hookPullLeft <= 0) {
    player.y += player.vy * dt;
    player.onGround = false;
  }

  for (const p of map.platforms) {
    const overlaps = player.x < p.x + p.w && player.x + PLAYER_W > p.x && player.y < p.y + p.h && player.y + PLAYER_H > p.y;
    if (!overlaps) continue;
    const prevBottom = prevYAfterX + PLAYER_H;
    const prevTop = prevYAfterX;
    const currBottom = player.y + PLAYER_H;
    const currTop = player.y;
    const overlapHoriz = player.x + PLAYER_W > p.x + 1 && player.x < p.x + p.w - 1;
    if (!overlapHoriz) continue;

    if (player.vy > 0 && prevBottom <= p.y && currBottom >= p.y) {
      player.y = p.y - PLAYER_H;
      player.vy = 0;
      player.onGround = true;
    } else if (player.vy < 0 && prevTop >= p.y + p.h && currTop <= p.y + p.h) {
      player.y = p.y + p.h;
      player.vy = 0;
    }
  }

  // Fallback depenetration for rare edge-cases after knockback/hook snaps.
  for (const p of map.platforms) {
    const overlaps = player.x < p.x + p.w && player.x + PLAYER_W > p.x && player.y < p.y + p.h && player.y + PLAYER_H > p.y;
    if (!overlaps) continue;
    const ox = Math.min(player.x + PLAYER_W, p.x + p.w) - Math.max(player.x, p.x);
    const oy = Math.min(player.y + PLAYER_H, p.y + p.h) - Math.max(player.y, p.y);
    if (ox <= 0 || oy <= 0) continue;
    if (ox < oy) {
      if (prevX + PLAYER_W / 2 <= p.x + p.w / 2) {
        player.x -= ox + 0.01;
      } else {
        player.x += ox + 0.01;
      }
      player.vx = 0;
      if (player.dashLeft > 0) endDash(player);
    } else {
      if (prevY + PLAYER_H / 2 <= p.y + p.h / 2) {
        player.y -= oy + 0.01;
        player.onGround = true;
      } else {
        player.y += oy + 0.01;
      }
      player.vy = 0;
    }
  }

  if (map.wallLeft && player.x < 0) {
    player.x = 0;
    if (player.dashLeft > 0) endDash(player);
  }
  if (map.wallRight && player.x > map.width - PLAYER_W) {
    player.x = map.width - PLAYER_W;
    if (player.dashLeft > 0) endDash(player);
  }

  const outLeftVoid = !map.wallLeft && player.x < -220;
  const outRightVoid = !map.wallRight && player.x > map.width + 220;
  const touchSpike = (map.spikes ?? []).some((sp) => playerHitsSpike(player, sp));
  // Death threshold scales with the map's vertical extent so players on tall
  // custom maps don't instantly die when they spawn far below y=880.
  const mapBottom = mapVerticalBounds(map).bottom;
  const deathY = Math.max(ARENA_HEIGHT + 320, mapBottom + 320);
  if (player.y > deathY || outLeftVoid || outRightVoid || touchSpike) {
    const killerId = player.lastHitLeft > 0 ? player.lastHitBy : null;
    respawnPlayer(player, map);
    return killerId;
  }

  return null;
}

function pickTarget(actor: PlayerState, players: PlayerState[], range: number, verticalRange: number): PlayerState | null {
  let chosen: PlayerState | null = null;
  let bestDist = Number.POSITIVE_INFINITY;

  for (const candidate of players) {
    if (candidate.id === actor.id) continue;
    const dx = candidate.x + PLAYER_W / 2 - (actor.x + PLAYER_W / 2);
    const dy = Math.abs(candidate.y - actor.y);
    if (Math.abs(dx) > range || dy > verticalRange) continue;
    if (Math.sign(dx) !== actor.face) continue;

    const dist = Math.abs(dx);
    if (dist < bestDist) {
      bestDist = dist;
      chosen = candidate;
    }
  }

  return chosen;
}

function processCombat(actor: PlayerState, players: PlayerState[], input: InputState, pressed: Set<SkillPress>) {
  // Edge detection via a press queue (not input.X && !actor.XHeld): a skill key
  // that was pressed AND released between two simulation steps still registers
  // a press here, so quick taps are never lost.
  const wantsPunch = pressed.has("punch");
  const wantsHook = pressed.has("hook");
  const wantsDash = pressed.has("dash");
  actor.punchHeld = input.punch;
  actor.hookHeld = input.hook;
  actor.dashHeld = input.dash;

  if (actor.stunLeft > 0) return;

  // Using another skill interrupts an active dash (and starts its cooldown).
  if (actor.dashLeft > 0 && (wantsPunch || wantsHook)) {
    endDash(actor);
  }

  // Start a dash forward (current facing). Blocked by stun, an ongoing dash, or cooldown.
  if (wantsDash && actor.dashLeft <= 0 && actor.dashCd <= 0) {
    actor.dashLeft = DASH_DURATION;
    actor.dashFx = 0.25;
    actor.vx = actor.face * DASH_INIT_SPEED;
  }

  if (wantsPunch && actor.punchCd <= 0) {
    actor.punchCd = PUNCH_COOLDOWN;
    actor.punchFx = 0.15;
    const target = pickTarget(actor, players, PUNCH_RANGE, 56);
    if (target) {
      // Cancel any in-progress hook pull so the knockback velocity is not
      // immediately zeroed by the pull on the next physics step.
      target.hookPullLeft = 0;
      target.vx = actor.face * PUNCH_PUSH_X;
      target.vy = -PUNCH_PUSH_Y;
      target.lastHitBy = actor.id;
      target.lastHitLeft = KILL_CREDIT_TIME;
    }
  }

  if (wantsHook && actor.hookCd <= 0) {
    actor.hookCd = HOOK_COOLDOWN;
    actor.hookFx = 0.2;
    const target = pickTarget(actor, players, HOOK_RANGE, 76);
    if (target) {
      // Hooking a dashing player interrupts their dash (and starts its cooldown),
      // but the pull is ignored — only the stun lands.
      if (target.dashLeft > 0) {
        endDash(target);
        target.stunLeft = HOOK_STUN;
        target.lastHitBy = actor.id;
        target.lastHitLeft = KILL_CREDIT_TIME;
      } else {
        target.hookTargetX = actor.x + actor.face * (PLAYER_W + 10);
        target.hookTargetY = actor.y;
        target.hookPullLeft = HOOK_PULL_TIME;
        target.vx = 0;
        target.vy = 0;
        target.stunLeft = HOOK_STUN;
        target.lastHitBy = actor.id;
        target.lastHitLeft = KILL_CREDIT_TIME;
      }
    }
  }
}

function resolveDashCollisions(players: PlayerState[]) {
  // A dashing player who overlaps another player rams them: the dash ends, both
  // are stunned, and the victim is knocked back.
  for (const dasher of players) {
    if (dasher.dashLeft <= 0) continue;
    for (const other of players) {
      if (other.id === dasher.id) continue;
      if (!overlap(dasher, other)) continue;
      // d.vx at the instant of impact is the dash velocity (face * dashSpeed(t));
      // the victim inherits 0.6 of it plus a fixed upward pop.
      const dasherVx = dasher.vx;
      endDash(dasher);
      dasher.stunLeft = DASH_HIT_STUN;
      dasher.vx *= 0.4;
      other.stunLeft = DASH_HIT_STUN;
      other.hookPullLeft = 0;
      other.vx = dasherVx * 0.6;
      other.vy = -150;
      other.lastHitBy = dasher.id;
      other.lastHitLeft = KILL_CREDIT_TIME;
      break;
    }
  }
}

// Whether moving the player horizontally by `dx` would put them inside a
// platform (a vertical wall). Used by resolvePlayerCollisions so a player
// pinned against a wall isn't pushed into it and then vertically squeezed
// through the wall's top.
function blockedByPlatform(player: PlayerState, map: ArenaMap, dx: number): boolean {
  return blockedByPlatformAt({ ...player, x: player.x + dx }, map, 0);
}

// Whether a player at the given state overlaps any platform. `dx` is an extra
// horizontal offset applied for the check (0 = use the player's own x).
function blockedByPlatformAt(player: PlayerState, map: ArenaMap, dx: number): boolean {
  const nx = player.x + dx;
  const left = nx;
  const right = nx + PLAYER_W;
  const top = player.y + 1;
  const bottom = player.y + PLAYER_H - 1;
  for (const p of map.platforms) {
    if (right <= p.x || left >= p.x + p.w) continue;
    if (bottom <= p.y || top >= p.y + p.h) continue;
    return true;
  }
  return false;
}

function resolvePlayerCollisions(
  players: PlayerState[],
  map: ArenaMap,
  prevPosById: Map<number, { x: number; y: number }>,
) {
  // Run a few passes so fast pushes do not leave unresolved overlap.
  for (let pass = 0; pass < 3; pass += 1) {
    let changed = false;
    for (let i = 0; i < players.length; i += 1) {
      for (let j = i + 1; j < players.length; j += 1) {
        const a = players[i];
        const b = players[j];
        // Dashing players phase through others; their collisions are handled by
        // `resolveDashCollisions` (stun + knockback), not by body-push.
        if (a.dashLeft > 0 || b.dashLeft > 0) continue;
        const prevA = prevPosById.get(a.id) ?? { x: a.x, y: a.y };
        const prevB = prevPosById.get(b.id) ?? { x: b.x, y: b.y };

        if (!overlap(a, b)) {
          // Prevent same-frame horizontal cross-through when two players body-push each other.
          const prevDelta = prevA.x + PLAYER_W / 2 - (prevB.x + PLAYER_W / 2);
          const currDelta = a.x + PLAYER_W / 2 - (b.x + PLAYER_W / 2);
          const verticalOverlap = Math.min(a.y + PLAYER_H, b.y + PLAYER_H) - Math.max(a.y, b.y);
          if (verticalOverlap > 10 && prevDelta !== 0 && Math.sign(prevDelta) !== Math.sign(currDelta)) {
            const keepAOnLeft = prevDelta < 0;
            const centerMid = (a.x + PLAYER_W / 2 + (b.x + PLAYER_W / 2)) / 2;
            if (keepAOnLeft) {
              a.x = centerMid - PLAYER_W - 0.02;
              b.x = centerMid + 0.02;
              if (a.vx > 0) a.vx = 0;
              if (b.vx < 0) b.vx = 0;
            } else {
              b.x = centerMid - PLAYER_W - 0.02;
              a.x = centerMid + 0.02;
              if (a.vx < 0) a.vx = 0;
              if (b.vx > 0) b.vx = 0;
            }
            changed = true;
          }
          continue;
        }

        const overlapX = Math.min(a.x + PLAYER_W, b.x + PLAYER_W) - Math.max(a.x, b.x);
        const overlapY = Math.min(a.y + PLAYER_H, b.y + PLAYER_H) - Math.max(a.y, b.y);
        if (overlapX <= 0 || overlapY <= 0) continue;

        const slop = 0.35;
        const fixX = Math.max(0.01, overlapX - slop);
        const fixY = Math.max(0.01, overlapY - 0.2);

        const aAboveB = a.y + PLAYER_H / 2 <= b.y + PLAYER_H / 2;
        const top = aAboveB ? a : b;
        const bottom = aAboveB ? b : a;
        const prevTop = aAboveB ? prevA : prevB;
        const prevBottom = aAboveB ? prevB : prevA;
        const headPenetration = top.y + PLAYER_H - bottom.y;
        const topWasAbove = prevTop.y + PLAYER_H <= prevBottom.y + 4;
        const bottomWasBelow = prevBottom.y >= prevTop.y + PLAYER_H - 4;

        // Stable stomp: when the top player is landing on the bottom one from
        // above. Skip this when the bottom player is jumping up into the top
        // player (bottom.vy < 0) — that's a head-bump, handled below, and
        // must not lift the top player onto the bottom player's head.
        if (topWasAbove && top.vy >= 0 && bottom.vy >= 0 && headPenetration <= 16) {
          // Only place the top player above the bottom one if there's no
          // platform immediately above (else we'd push them through a wall).
          const newY = bottom.y - PLAYER_H - 0.01;
          if (!blockedByPlatformAt({ ...top, y: newY }, map, 0)) {
            top.y = newY;
            top.vy = 0;
            top.onGround = true;
            changed = true;
          }
          continue;
        }

        // Head bump from below: stop upward motion, never convert it into
        // horizontal shove. This applies whether P2 is still below P1's center
        // or has already passed it — either way P2 came from below and should
        // be pushed back down, not shove P1 sideways.
        if (bottomWasBelow && bottom.vy < 0) {
          bottom.y = top.y + PLAYER_H + 0.01;
          bottom.vy = 0;
          changed = true;
          continue;
        }

        const prevCenterA = prevA.x + PLAYER_W / 2;
        const prevCenterB = prevB.x + PLAYER_W / 2;
        const nearVerticalStack =
          Math.abs(prevCenterA - prevCenterB) < PLAYER_W * 0.45 &&
          (topWasAbove || bottomWasBelow || overlapY < overlapX * 0.72);
        if (nearVerticalStack) {
          // In tight vertical stacks, do not force the upper player upward (causes squeeze-launch bugs).
          if (top.vy > 0) {
            const newY = top.y - (fixY + 0.01);
            // Don't push the top player up into a platform/wall above.
            if (!blockedByPlatformAt({ ...top, y: newY }, map, 0)) {
              top.y = newY;
              top.vy = 0;
              top.onGround = true;
              changed = true;
            }
            continue;
          }
          if (bottom.vy < 0) {
            bottom.y += fixY + 0.01;
            bottom.vy = 0;
            changed = true;
            continue;
          }
          // If both are almost vertically stacked and neither is actively moving vertically,
          // keep the relation vertical-only so the lower player cannot side-push the upper one.
          const restingStack = Math.abs(top.vy) < 20 && Math.abs(bottom.vy) < 20;
          if (restingStack && top.y + PLAYER_H > bottom.y) {
            const newY = bottom.y - PLAYER_H - 0.01;
            if (!blockedByPlatformAt({ ...top, y: newY }, map, 0)) {
              top.y = newY;
              if (top.vy > 0) top.vy = 0;
              top.onGround = true;
              changed = true;
            }
            continue;
          }
        }

        // Default to horizontal separation to avoid jump+push teleport artifacts.
        const sep = fixX / 2 + 0.01;
        const aLeftOfB =
          Math.abs(prevCenterA - prevCenterB) > 0.1
            ? prevCenterA <= prevCenterB
            : a.x + PLAYER_W / 2 <= b.x + PLAYER_W / 2;
        // If a player is blocked by a side wall or a vertical platform, push
        // only the other player (double distance) so we never fall back to
        // vertical separation that could launch a player through the wall's top.
        const aBlockedLeft = (map.wallLeft && a.x <= 0.01) || blockedByPlatform(a, map, -sep);
        const aBlockedRight = (map.wallRight && a.x >= map.width - PLAYER_W - 0.01) || blockedByPlatform(a, map, sep);
        const bBlockedLeft = (map.wallLeft && b.x <= 0.01) || blockedByPlatform(b, map, -sep);
        const bBlockedRight = (map.wallRight && b.x >= map.width - PLAYER_W - 0.01) || blockedByPlatform(b, map, sep);
        if (aLeftOfB) {
          const aCanMove = !aBlockedLeft;
          const bCanMove = !bBlockedRight;
          if (aCanMove && bCanMove) {
            a.x -= sep;
            b.x += sep;
          } else if (bCanMove) {
            b.x += sep * 2;
          } else if (aCanMove) {
            a.x -= sep * 2;
          }
          if (a.vx > 0) a.vx = 0;
          if (b.vx < 0) b.vx = 0;
        } else {
          const aCanMove = !aBlockedRight;
          const bCanMove = !bBlockedLeft;
          if (aCanMove && bCanMove) {
            a.x += sep;
            b.x -= sep;
          } else if (bCanMove) {
            b.x -= sep * 2;
          } else if (aCanMove) {
            a.x += sep * 2;
          }
          if (a.vx < 0) a.vx = 0;
          if (b.vx > 0) b.vx = 0;
        }

        changed = true;
      }
    }

    for (const p of players) {
      if (map.wallLeft) p.x = Math.max(0, p.x);
      if (map.wallRight) p.x = Math.min(map.width - PLAYER_W, p.x);
    }
    if (!changed) break;
  }
}

function buildPressesByPlayer(arrays: Record<number, SkillPress[]>): Record<number, Set<SkillPress>> {
  const result: Record<number, Set<SkillPress>> = {};
  for (const [pid, arr] of Object.entries(arrays)) {
    if (arr && arr.length > 0) {
      result[Number(pid)] = new Set(arr);
    }
  }
  return result;
}

function simulate(state: GameState, inputs: Record<number, InputState>, dt: number, pressesByPlayer?: Record<number, Set<SkillPress>>): GameState {
  if (state.matchEnded) {
    return state;
  }

  const map = mapFromState(state);
  const next: GameState = {
    mapId: state.mapId,
    customMapCode: state.customMapCode,
    matchEnded: state.matchEnded,
    winnerId: state.winnerId,
    players: state.players.map((p) => ({ ...p })),
  };
  const prevPosById = new Map(next.players.map((p) => [p.id, { x: p.x, y: p.y }]));

  const killsByPlayer: Record<number, number> = {};

  for (const pl of next.players) {
    const killerId = updatePlayerPhysics(pl, inputs[pl.id] ?? initialInput(), dt, map);
    if (killerId && killerId !== pl.id) {
      killsByPlayer[killerId] = (killsByPlayer[killerId] ?? 0) + 1;
    }
  }

  resolveDashCollisions(next.players);

  for (const pl of next.players) {
    processCombat(pl, next.players, inputs[pl.id] ?? initialInput(), pressesByPlayer?.[pl.id] ?? new Set<SkillPress>());
  }

  resolvePlayerCollisions(next.players, map, prevPosById);

  if (Object.keys(killsByPlayer).length > 0) {
    next.players = next.players.map((pl) => {
      const gain = killsByPlayer[pl.id] ?? 0;
      return gain > 0 ? { ...pl, score: pl.score + gain } : pl;
    });

    const winner = next.players.find((p) => p.score >= SCORE_TO_WIN);
    if (winner) {
      next.matchEnded = true;
      next.winnerId = winner.id;
    }
  }

  return next;
}

function clampView(v: number, worldWidth: number, viewWidth: number): number {
  const maxX = Math.max(0, worldWidth - viewWidth);
  return Math.max(0, Math.min(v, maxX));
}

// Vertical extent of a map: top of the highest platform to bottom of the
// lowest. Used to clamp the camera's Y so players on tall custom maps stay
// on screen.
function mapVerticalBounds(map: ArenaMap): { top: number; bottom: number } {
  if (map.platforms.length === 0) return { top: 0, bottom: ARENA_HEIGHT };
  let top = Infinity;
  let bottom = -Infinity;
  for (const p of map.platforms) {
    top = Math.min(top, p.y);
    bottom = Math.max(bottom, p.y + p.h);
  }
  // Include spawn points too (they may sit above platforms).
  for (const s of map.spawns) {
    top = Math.min(top, s.y);
    bottom = Math.max(bottom, s.y + PLAYER_H);
  }
  return { top, bottom };
}

function clampViewY(v: number, map: ArenaMap, viewHeight: number): number {
  const { top, bottom } = mapVerticalBounds(map);
  const minY = Math.min(top - 40, 0);
  const maxY = Math.max(bottom + 40, ARENA_HEIGHT) - viewHeight;
  if (maxY <= minY) return minY;
  return Math.max(minY, Math.min(v, maxY));
}

function clampPlayerXToMap(x: number, map: ArenaMap): number {
  let nextX = x;
  if (map.wallLeft) nextX = Math.max(0, nextX);
  if (map.wallRight) nextX = Math.min(map.width - PLAYER_W, nextX);
  return nextX;
}

function stepCamera(current: number, target: number, dt: number): number {
  const maxDelta = CAMERA_MAX_SPEED * dt;
  const delta = target - current;
  if (Math.abs(delta) <= maxDelta) return target;
  return current + Math.sign(delta) * maxDelta;
}

function stepCameraWithSpeed(current: number, target: number, dt: number, speed: number): number {
  const maxDelta = speed * dt;
  const delta = target - current;
  if (Math.abs(delta) <= maxDelta) return target;
  return current + Math.sign(delta) * maxDelta;
}

function playerColor(id: number): string {
  const hue = (id * 67) % 360;
  return `hsl(${hue} 85% 62%)`;
}

type VisualPlayer = {
  id: number;
  x: number;
  y: number;
};

type RenderFrame = {
  visualPlayers: VisualPlayer[];
  viewX: number;
  viewY: number;
};

function toVisualPlayers(players: PlayerState[]): VisualPlayer[] {
  return players.map((p) => ({ id: p.id, x: p.x, y: p.y }));
}

// Detect whether we are on the client (after hydration) without calling
// setState inside an effect. useSyncExternalStore returns the server snapshot
// (`false`) during SSR and the initial client render, then the client snapshot
// (`true`) afterwards — so the real game UI only renders post-hydration, which
// avoids mismatches from Math.random() spawn points in the initial game state.
const emptySubscribe = () => () => {};
const isClient = () => true;
const isServer = () => false;

export default function Home() {
  const mounted = useSyncExternalStore(emptySubscribe, isClient, isServer);

  const [role, setRole] = useState<Role>("menu");
  const [status, setStatus] = useState("输入昵称后创建或加入房间");
  const [nickname, setNickname] = useState("玩家");
  const [roomId, setRoomId] = useState("");
  const [roomList, setRoomList] = useState<RoomListEntry[]>([]);
  const [selectedMapId, setSelectedMapId] = useState(MAPS[0].id);
  const [createMapCode, setCreateMapCode] = useState("");
  const [editorOpen, setEditorOpen] = useState(false);
  const [editorMapName, setEditorMapName] = useState("我的地图");
  const [editorCodeInput, setEditorCodeInput] = useState("");
  // editorTiles: cell-key "gx,gy" → tile id. Stored as a plain object for cheap updates.
  // Starts empty — the editor opens to a blank map.
  const [editorTiles, setEditorTiles] = useState<Record<string, EditorTileId>>({});
  const [editorSelectedTile, setEditorSelectedTile] = useState<EditorTileId | null>(2);
  const [editorCategory, setEditorCategory] = useState<string>("全部");
  const [editorZoom, setEditorZoom] = useState(1);
  const [editorPan, setEditorPan] = useState({ x: 0, y: 0 });
  // Middle-mouse (wheel button) drag pans the editor canvas.
  const editorPanDragRef = useRef<{ startX: number; startY: number; panX: number; panY: number } | null>(null);
  // Left-mouse paint drag: track whether we're currently painting (placing/clearing).
  const editorPaintingRef = useRef<{ active: boolean }>({ active: false });
  // Last cell painted during the current drag, so fast mouse moves can be
  // interpolated (Bresenham line) instead of leaving gaps.
  const editorLastCellRef = useRef<{ gx: number; gy: number } | null>(null);
  // Mirror editorZoom for use inside the non-passive wheel listener closure.
  const editorZoomRef = useRef(1);
  useEffect(() => { editorZoomRef.current = editorZoom; }, [editorZoom]);
  const [myPlayerId, setMyPlayerId] = useState<number>(1);
  const [game, setGame] = useState<GameState>(() => makeHostGame("玩家", MAPS[0].id));
  const [renderFrame, setRenderFrame] = useState<RenderFrame>(() => ({
    visualPlayers: toVisualPlayers(makeHostGame("玩家", MAPS[0].id).players),
    viewX: 0,
    viewY: 0,
  }));
  const [cameraWidth, setCameraWidth] = useState(CAMERA_DEFAULT_VIEW_WIDTH);

  const peerRef = useRef<Peer | null>(null);
  const connRef = useRef<DataConnection | null>(null);
  const hostConnsRef = useRef<Map<number, DataConnection>>(new Map());
  const connToPlayerRef = useRef<Map<string, number>>(new Map());
  const nextPlayerIdRef = useRef(2);
  // AI player ids managed by the host. Their inputs are generated each tick.
  const aiPlayerIdsRef = useRef<Set<number>>(new Set());
  // Per-AI state: cruise (patrol between platforms) / combat (chase + attack).
  const aiStateRef = useRef<Map<number, {
    // Mode: "cruise" (no enemy nearby) or "combat" (enemy locked).
    mode: "cruise" | "combat";
    // Cruise state.
    cruiseTargetPlatform: number;       // platform id to navigate to.
    cruiseTimer: number;                 // time until next cruise target pick.
    patrolDir: 1 | -1;                  // patrol direction on current platform.
    // Combat state.
    lockedTargetId: number | null;      // locked enemy player id.
    retargetTimer: number;              // time until re-locking.
    attackIn: number;                   // attack cooldown.
    pushDir: 1 | -1;                    // direction to push enemy (toward edge).
    // Combo state.
    combo: SkillPress[];                // queued skill presses.
    comboIn: number;                    // time until next combo press.
    needJump: boolean;                  // combo starts with a jump.
    jumpTriggered: boolean;             // jump already triggered in this combo.
    // Jump navigation state.
    jumpTargetX: number;                // takeoff x for platform jump.
    jumpType: "none" | "jump" | "drop"; // how to reach next platform.
    jumpNeedDash: boolean;              // need to dash in air.
    jumpDashTriggered: boolean;         // dash already triggered in this jump.
    // Platform graph cache (rebuilt when map changes).
    graphCacheKey: string;
  }>>(new Map());
  // Cached platform graph, keyed by map identity.
  const aiGraphRef = useRef<{ key: string; graph: PlatformNode[] }>({ key: "", graph: [] });

  const localInputRef = useRef<InputState>(initialInput());
  // Skill key presses (punch/hook/dash) are queued here on keydown so a quick
  // tap that is fully pressed+released between two simulation ticks is not lost.
  const localPressesRef = useRef<SkillPress[]>([]);
  const hostInputsRef = useRef<Record<number, InputState>>({ 1: initialInput() });
  const hostPressesRef = useRef<Record<number, SkillPress[]>>({});
  const gameRef = useRef<GameState>(game);
  const lastSentNicknameRef = useRef("");
  const lastSentInputRef = useRef<InputState>(initialInput());
  const lastInputSentAtRef = useRef(0);
  const lastHostUiSyncAtRef = useRef(0);
  const lastGuestUiSyncAtRef = useRef(0);
  const lastRespawnTickRef = useRef(0);
  const lastServerSampleRef = useRef<Map<number, { x: number; y: number; vx: number; vy: number; onGround: boolean }>>(new Map());
  const lastGroundYRef = useRef<Map<number, number>>(new Map());
  const lobbyPeerRef = useRef<Peer | null>(null);
  const lobbyConnRef = useRef<DataConnection | null>(null);
  const lobbyClientsRef = useRef<Map<string, DataConnection>>(new Map());
  const lobbyRoomsRef = useRef<Map<string, RoomListEntry>>(new Map());
  const lobbyIsRelayRef = useRef(false);
  const lobbyReconnectTimerRef = useRef<number | null>(null);
  const arenaRef = useRef<HTMLDivElement | null>(null);
  const editorViewportRef = useRef<HTMLDivElement | null>(null);

  function applyLobbyRooms(silent = true) {
    const cleaned = sanitizeRoomList([...lobbyRoomsRef.current.values()]);
    lobbyRoomsRef.current = new Map(cleaned.map((room) => [room.id, room]));
    setRoomList(cleaned);
    if (!silent) {
      setStatus(cleaned.length > 0 ? `房间列表已刷新，共 ${cleaned.length} 个` : "房间列表已刷新，暂无可用房间");
    }
  }

  function broadcastLobbySync() {
    if (!lobbyIsRelayRef.current) return;
    const rooms = sanitizeRoomList([...lobbyRoomsRef.current.values()]);
    const msg: LobbyMessage = { type: "lobby-sync", rooms };
    for (const conn of lobbyClientsRef.current.values()) {
      if (conn.open) conn.send(msg);
    }
    applyLobbyRooms(true);
  }

  function upsertLobbyEntry(entry: RoomListEntry) {
    lobbyRoomsRef.current.set(entry.id, entry);
    if (lobbyIsRelayRef.current) {
      broadcastLobbySync();
      return;
    }
    const msg: LobbyMessage = { type: "lobby-upsert", entry };
    if (lobbyConnRef.current?.open) {
      lobbyConnRef.current.send(msg);
    }
    applyLobbyRooms(true);
  }

  function removeLobbyEntry(roomKey: string) {
    lobbyRoomsRef.current.delete(roomKey);
    if (lobbyIsRelayRef.current) {
      broadcastLobbySync();
      return;
    }
    const msg: LobbyMessage = { type: "lobby-remove", roomId: roomKey };
    if (lobbyConnRef.current?.open) {
      lobbyConnRef.current.send(msg);
    }
    applyLobbyRooms(true);
  }

  async function refreshRooms(silent = false) {
    const request: LobbyMessage = { type: "lobby-refresh" };
    if (lobbyIsRelayRef.current) {
      broadcastLobbySync();
      if (!silent) {
        applyLobbyRooms(false);
      }
      return;
    }
    if (lobbyConnRef.current?.open) {
      lobbyConnRef.current.send(request);
      if (!silent) {
        setStatus("正在刷新房间列表...");
      }
      return;
    }
    applyLobbyRooms(silent);
    if (!silent) {
      setStatus("大厅连接中，请稍后再刷新");
    }
  }

  function publishRoomSnapshot(targetRoomId: string) {
    const host = gameRef.current.players.find((p) => p.id === 1);
    const map = mapFromState(gameRef.current);
    upsertLobbyEntry({
      id: targetRoomId,
      host: host?.name ?? "主机",
      mapId: gameRef.current.customMapCode ? "custom" : map.id,
      mapName: map.name,
      players: gameRef.current.players.length,
      updatedAt: Date.now(),
    });
  }

  function applyIncomingGuestState(nextState: GameState) {
    const prev = gameRef.current;
    gameRef.current = nextState;
    const now = performance.now();
    const majorChanged =
      prev.mapId !== nextState.mapId ||
      prev.players.length !== nextState.players.length ||
      prev.matchEnded !== nextState.matchEnded ||
      prev.winnerId !== nextState.winnerId;
    if (majorChanged || now - lastGuestUiSyncAtRef.current > GUEST_UI_SYNC_MS) {
      lastGuestUiSyncAtRef.current = now;
      setGame(nextState);
    }
  }

  // The lobby peer effect below sends a `lobby-refresh` once connected, so an
  // explicit mount refresh is unnecessary (the room list starts empty anyway).

  useEffect(() => {
    let stopped = false;

    const clearLobbyHandles = () => {
      lobbyConnRef.current?.close();
      lobbyConnRef.current = null;
      for (const conn of lobbyClientsRef.current.values()) {
        conn.close();
      }
      lobbyClientsRef.current.clear();
      lobbyPeerRef.current?.destroy();
      lobbyPeerRef.current = null;
      lobbyIsRelayRef.current = false;
      if (lobbyReconnectTimerRef.current) {
        window.clearTimeout(lobbyReconnectTimerRef.current);
        lobbyReconnectTimerRef.current = null;
      }
    };

    const scheduleReconnect = () => {
      if (stopped || lobbyReconnectTimerRef.current) return;
      lobbyReconnectTimerRef.current = window.setTimeout(() => {
        lobbyReconnectTimerRef.current = null;
        initLobbyPeer();
      }, 1200);
    };

    const handleLobbyMessage = (msg: LobbyMessage, conn?: DataConnection) => {
      if (msg.type === "lobby-sync") {
        lobbyRoomsRef.current = new Map(msg.rooms.map((r) => [r.id, r]));
        applyLobbyRooms(true);
        return;
      }
      if (msg.type === "lobby-upsert") {
        lobbyRoomsRef.current.set(msg.entry.id, msg.entry);
        if (lobbyIsRelayRef.current) {
          broadcastLobbySync();
        } else {
          applyLobbyRooms(true);
        }
        return;
      }
      if (msg.type === "lobby-remove") {
        lobbyRoomsRef.current.delete(msg.roomId);
        if (lobbyIsRelayRef.current) {
          broadcastLobbySync();
        } else {
          applyLobbyRooms(true);
        }
        return;
      }
      if (msg.type === "lobby-refresh" && lobbyIsRelayRef.current && conn?.open) {
        const rooms = sanitizeRoomList([...lobbyRoomsRef.current.values()]);
        conn.send({ type: "lobby-sync", rooms } as LobbyMessage);
      }
    };

    const initClientPeer = () => {
      const peer = new Peer();
      lobbyPeerRef.current = peer;
      lobbyIsRelayRef.current = false;

      peer.on("open", () => {
        const conn = peer.connect(LOBBY_RELAY_ID);
        lobbyConnRef.current = conn;
        conn.on("open", () => {
          conn.send({ type: "lobby-refresh" } as LobbyMessage);
        });
        conn.on("data", (raw) => handleLobbyMessage(raw as LobbyMessage));
        conn.on("close", scheduleReconnect);
        conn.on("error", scheduleReconnect);
      });

      peer.on("error", scheduleReconnect);
      peer.on("disconnected", scheduleReconnect);
      peer.on("close", scheduleReconnect);
    };

    const initLobbyPeer = () => {
      if (stopped) return;
      clearLobbyHandles();
      const relayPeer = new Peer(LOBBY_RELAY_ID);
      lobbyPeerRef.current = relayPeer;

      relayPeer.on("open", () => {
        lobbyIsRelayRef.current = true;
        applyLobbyRooms(true);
      });

      relayPeer.on("connection", (conn) => {
        lobbyClientsRef.current.set(conn.peer, conn);
        conn.on("open", () => {
          const rooms = sanitizeRoomList([...lobbyRoomsRef.current.values()]);
          conn.send({ type: "lobby-sync", rooms } as LobbyMessage);
        });
        conn.on("data", (raw) => handleLobbyMessage(raw as LobbyMessage, conn));
        conn.on("close", () => {
          lobbyClientsRef.current.delete(conn.peer);
        });
      });

      relayPeer.on("error", (err) => {
        if (err.type === "unavailable-id") {
          clearLobbyHandles();
          initClientPeer();
          return;
        }
        scheduleReconnect();
      });

      relayPeer.on("close", scheduleReconnect);
      relayPeer.on("disconnected", scheduleReconnect);
    };

    initLobbyPeer();

    return () => {
      stopped = true;
      clearLobbyHandles();
    };
  }, []);

  useEffect(() => {
    if (role !== "host" || !roomId) return;
    const tick = window.setInterval(() => {
      publishRoomSnapshot(roomId);
    }, 1500);
    return () => window.clearInterval(tick);
  }, [role, roomId, game.mapId, game.customMapCode]);

  useEffect(() => {
    const onUnload = () => {
      if (role === "host" && roomId) {
        removeLobbyEntry(roomId);
      }
    };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [role, roomId]);

  useEffect(() => {
    gameRef.current = game;
  }, [game]);

  useEffect(() => {
    const el = arenaRef.current;
    if (!el) return;
    const updateWidth = () => {
      setCameraWidth(Math.max(320, Math.round(el.clientWidth)));
    };
    updateWidth();
    const observer = new ResizeObserver(updateWidth);
    observer.observe(el);
    window.addEventListener("resize", updateWidth);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", updateWidth);
    };
  }, []);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent, down: boolean) => {
      // Don't hijack keys when the user is typing in an input/textarea, or
      // when a modifier (Ctrl/Cmd/Alt) is held (so Ctrl+A select etc. work).
      const target = ev.target as HTMLElement | null;
      const isTypingTarget =
        target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
      if (isTypingTarget || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      const key = inputMap[ev.code];
      if (!key) return;
      ev.preventDefault();
      // Queue skill presses on keydown so a tap fully released before the next
      // simulation tick still registers as an edge.
      if (down && (key === "punch" || key === "hook" || key === "dash")) {
        localPressesRef.current.push(key as SkillPress);
      }
      localInputRef.current = { ...localInputRef.current, [key]: down };
    };

    const kd = (ev: KeyboardEvent) => onKey(ev, true);
    const ku = (ev: KeyboardEvent) => onKey(ev, false);
    const resetInput = () => {
      localInputRef.current = initialInput();
    };
    window.addEventListener("keydown", kd);
    window.addEventListener("keyup", ku);
    window.addEventListener("blur", resetInput);
    document.addEventListener("visibilitychange", resetInput);
    return () => {
      window.removeEventListener("keydown", kd);
      window.removeEventListener("keyup", ku);
      window.removeEventListener("blur", resetInput);
      document.removeEventListener("visibilitychange", resetInput);
    };
  }, []);

  useEffect(() => {
    if (role !== "host") return;

    let prev = performance.now();
    let accumulator = 0;
    let lastBroadcast = 0;

    const timer = window.setInterval(() => {
      const now = performance.now();
      const frame = Math.min(1, (now - prev) / 1000);
      prev = now;
      accumulator += frame;

      hostInputsRef.current[1] = localInputRef.current;
      // Drain queued local presses into the host's press buffer.
      if (localPressesRef.current.length > 0) {
        hostPressesRef.current[1] = [...(hostPressesRef.current[1] ?? []), ...localPressesRef.current];
        localPressesRef.current = [];
      }

      // Generate inputs for AI players each tick.
      const map = mapFromState(gameRef.current);
      for (const aiId of aiPlayerIdsRef.current) {
        const ai = gameRef.current.players.find((p) => p.id === aiId);
        if (!ai) continue;
        const { input, presses } = generateAiInput(ai, gameRef.current.players, map, frame / 1000);
        hostInputsRef.current[aiId] = input;
        if (presses.length > 0) {
          hostPressesRef.current[aiId] = [...(hostPressesRef.current[aiId] ?? []), ...presses];
        }
      }

      let steps = 0;
      let next = gameRef.current;
      while (accumulator >= NET_STEP && steps < 120) {
        // Presses are consumed on the first step only (no repeat triggers).
        const pressesForStep = steps === 0 ? buildPressesByPlayer(hostPressesRef.current) : undefined;
        if (steps === 0) hostPressesRef.current = {};
        next = simulate(next, hostInputsRef.current, NET_STEP, pressesForStep);
        accumulator -= NET_STEP;
        steps += 1;
      }

      if (steps > 0) {
        gameRef.current = next;
        if (now - lastHostUiSyncAtRef.current >= HOST_UI_SYNC_MS) {
          lastHostUiSyncAtRef.current = now;
          setGame(next);
        }
      }

      if (now - lastBroadcast > HOST_BROADCAST_MS) {
        const msg: NetStateMessage = { type: "state", state: gameRef.current };
        for (const conn of hostConnsRef.current.values()) {
          if (conn.open) conn.send(msg);
        }
        lastBroadcast = now;
      }

      if (accumulator > NET_STEP * 6) {
        accumulator = NET_STEP * 2;
      }
    }, 16);

    return () => {
      window.clearInterval(timer);
    };
  }, [role]);

  useEffect(() => {
    if (role !== "guest" || !connRef.current) return;
    const timer = window.setInterval(() => {
      if (!connRef.current?.open) return;
      const now = performance.now();
      const changed = !sameInput(localInputRef.current, lastSentInputRef.current);
      const queuedPresses = localPressesRef.current;
      const hasPresses = queuedPresses.length > 0;
      if (!changed && !hasPresses && now - lastInputSentAtRef.current < 50) return;
      const msg: NetInputMessage = { type: "input", input: localInputRef.current };
      if (hasPresses) {
        msg.presses = [...queuedPresses];
        localPressesRef.current = [];
      }
      connRef.current.send(msg);
      lastSentInputRef.current = { ...localInputRef.current };
      lastInputSentAtRef.current = now;
    }, 16);
    return () => window.clearInterval(timer);
  }, [role]);

  useEffect(() => {
    const trimmed = nickname.trim().slice(0, 14);

    if (role === "host") {
      const nextName = trimmed || "主机";
      setGame((prev) => {
        const hasHost = prev.players.some((p) => p.id === 1);
        if (!hasHost) return prev;
        const host = prev.players.find((p) => p.id === 1);
        if (!host || host.name === nextName) return prev;
        const next = {
          ...prev,
          players: prev.players.map((p) => (p.id === 1 ? { ...p, name: nextName } : p)),
        };
        gameRef.current = next;
        return next;
      });
      return;
    }

    if (role !== "guest" || !connRef.current?.open) return;
    const rename = trimmed || "玩家";
    if (lastSentNicknameRef.current === rename) return;
    lastSentNicknameRef.current = rename;
    const msg: NetRenameMessage = { type: "rename", nickname: rename };
    connRef.current.send(msg);
  }, [nickname, role]);

  // Reset only refs when returning to menu (no setState → no cascading render).
  // The menu view itself is derived during render (see `visualPlayers`/`viewX`).
  useEffect(() => {
    if (role === "menu") {
      lastRespawnTickRef.current = 0;
      lastServerSampleRef.current.clear();
      lastGroundYRef.current.clear();
    }
  }, [role]);

  useEffect(() => {
    if (role === "menu") return;

    let raf = 0;
    let prevNow = performance.now();
    const tick = () => {
      const targets = gameRef.current.players;
      const map = mapFromState(gameRef.current);
      const now = performance.now();
      const dt = Math.min(0.033, (now - prevNow) / 1000);
      prevNow = now;
      setRenderFrame((prev) => {
        if (role === "host") {
          const me = targets.find((p) => p.id === myPlayerId) ?? targets[0];
          let nextView = prev.viewX;
          let nextViewY = prev.viewY;
          if (me) {
            const targetViewY = clampViewY(me.y + PLAYER_H / 2 - ARENA_HEIGHT / 2, map, ARENA_HEIGHT);
            // Snap the camera when the local player just respawned so we don't
            // smoothly pan across the whole arena from the death location.
            if (me.respawnTick !== lastRespawnTickRef.current) {
              lastRespawnTickRef.current = me.respawnTick;
              nextView = clampView(me.x + PLAYER_W / 2 - cameraWidth / 2, map.width, cameraWidth);
              nextViewY = targetViewY;
            } else {
              const targetView = clampView(me.x + PLAYER_W / 2 - cameraWidth / 2, map.width, cameraWidth);
              nextView = stepCameraWithSpeed(prev.viewX, targetView, dt, 2400);
              nextViewY = stepCameraWithSpeed(prev.viewY, targetViewY, dt, 2400);
            }
          }
          return { visualPlayers: toVisualPlayers(targets), viewX: nextView, viewY: nextViewY };
        }

        const prevMap = new Map(prev.visualPlayers.map((p) => [p.id, p]));
        const meServer = targets.find((p) => p.id === myPlayerId) ?? targets[0];
        const localInContact = !!meServer && targets.some((p) => p.id !== meServer.id && isNearBodyContact(p, meServer));
        let meVisualX: number | undefined;
        const nextVisual = targets.map((target) => {
          const cur = prevMap.get(target.id);
          const isLocal = target.id === myPlayerId;
          const prevServer = lastServerSampleRef.current.get(target.id);
          if (target.onGround) {
            lastGroundYRef.current.set(target.id, target.y);
          }
          const leadX = role === "guest" && isLocal ? (localInContact ? 0 : 0.02) : 0;
          const tx = clampPlayerXToMap(target.x + target.vx * leadX, map);
          // Keep a tiny airborne Y lead so local motion stays smooth, but still snap cleanly on landing.
          const leadY = role === "guest" && isLocal && !target.onGround ? Math.max(-10, Math.min(10, target.vy * 0.012)) : 0;
          const ty = target.y + leadY;
          if (!cur) {
            if (isLocal) meVisualX = tx;
            return { id: target.id, x: tx, y: ty };
          }
          const closeToLocal = role === "guest" && !isLocal && !!meServer && isNearBodyContact(target, meServer);
          const contactBoost = role === "guest" && (closeToLocal || (isLocal && localInContact));
          // Contact moments use higher lerp, not hard snapping, to avoid magnetic pull artifacts.
          const lerpX = 1 - Math.exp(-((isLocal ? 22 : closeToLocal ? 20 : 13) + (contactBoost ? 11 : 0)) * dt);
          const lerpY = 1 - Math.exp(-((isLocal ? (target.onGround ? 22 : 16) : 12) + (contactBoost ? 8 : 0)) * dt);
          const nx = cur.x + (tx - cur.x) * lerpX;
          const ny = cur.y + (ty - cur.y) * lerpY;
          const finalX = clampPlayerXToMap(Math.abs(tx - nx) < 0.15 ? tx : nx, map);
          let finalY = Math.abs(ty - ny) < 0.15 ? ty : ny;
          if (isLocal) {
            const justJumped = !!prevServer && prevServer.vy > -30 && target.vy < -140;
            const justLanded = !!prevServer && !prevServer.onGround && target.onGround;
            if (target.onGround) {
              // Strong ground settling, but avoid hard snapping every frame which feels stiff.
              const settleY = 1 - Math.exp(-34 * dt);
              finalY = cur.y + (target.y - cur.y) * settleY;
              if (Math.abs(finalY - target.y) < 0.7 || justLanded) {
                finalY = target.y;
              }
            } else {
              const airY = 1 - Math.exp(-18 * dt);
              finalY = cur.y + (ty - cur.y) * airY;
              if (justJumped) {
                // Prevent the visual "not landed but already jumped" illusion on chained jumps.
                const groundY = lastGroundYRef.current.get(target.id);
                if (groundY !== undefined && cur.y < groundY - 2) {
                  finalY = Math.max(finalY, groundY - 0.5);
                }
                finalY += (target.y - finalY) * 0.65;
              }
            }
          }
          if (isLocal) meVisualX = finalX;
          return {
            id: target.id,
            x: finalX,
            y: finalY,
          };
        });

        const stabilizedVisual = nextVisual;

        const meX = role === "guest" ? meVisualX ?? meServer?.x : meServer?.x;
        let nextView = prev.viewX;
        let nextViewY = prev.viewY;
        const meY = meServer?.y;
        if (meServer && meServer.respawnTick !== lastRespawnTickRef.current) {
          // Snap the camera on respawn for the guest too.
          lastRespawnTickRef.current = meServer.respawnTick;
          nextView = clampView(meServer.x + PLAYER_W / 2 - cameraWidth / 2, map.width, cameraWidth);
          if (meY !== undefined) nextViewY = clampViewY(meY + PLAYER_H / 2 - ARENA_HEIGHT / 2, map, ARENA_HEIGHT);
        } else {
          if (meX !== undefined) {
            const targetView = clampView(meX + PLAYER_W / 2 - cameraWidth / 2, map.width, cameraWidth);
            // Keep guest camera smooth to avoid hard snap when network updates jump (e.g. hook pull).
            nextView = role === "guest" ? stepCameraWithSpeed(prev.viewX, targetView, dt, 1900) : stepCamera(prev.viewX, targetView, dt);
          }
          if (meY !== undefined) {
            const targetViewY = clampViewY(meY + PLAYER_H / 2 - ARENA_HEIGHT / 2, map, ARENA_HEIGHT);
            nextViewY = stepCameraWithSpeed(prev.viewY, targetViewY, dt, 1900);
          }
        }

        const serverSnapshot = new Map<number, { x: number; y: number; vx: number; vy: number; onGround: boolean }>();
        for (const p of targets) {
          serverSnapshot.set(p.id, { x: p.x, y: p.y, vx: p.vx, vy: p.vy, onGround: p.onGround });
        }
        lastServerSampleRef.current = serverSnapshot;

        return { visualPlayers: stabilizedVisual, viewX: nextView, viewY: nextViewY };
      });

      raf = requestAnimationFrame(tick);
    };

    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [role, myPlayerId, game.mapId, game.customMapCode, cameraWidth]);

  useEffect(() => {
    return () => {
      connRef.current?.close();
      peerRef.current?.destroy();
    };
  }, []);

  function closeOnline() {
    if (role === "host" && roomId) {
      removeLobbyEntry(roomId);
    }
    connRef.current?.close();
    connRef.current = null;
    for (const conn of hostConnsRef.current.values()) conn.close();
    hostConnsRef.current.clear();
    connToPlayerRef.current.clear();
    peerRef.current?.destroy();
    peerRef.current = null;
    hostInputsRef.current = { 1: initialInput() };
    hostPressesRef.current = {};
    localPressesRef.current = [];
    aiPlayerIdsRef.current.clear();
    aiStateRef.current.clear();
    nextPlayerIdRef.current = 2;
    lastSentInputRef.current = initialInput();
    lastInputSentAtRef.current = 0;
  }

  function handleHostDisconnect(conn: DataConnection) {
    const pid = connToPlayerRef.current.get(conn.peer);
    if (!pid) return;
    connToPlayerRef.current.delete(conn.peer);
    hostConnsRef.current.delete(pid);
    delete hostInputsRef.current[pid];
    delete hostPressesRef.current[pid];

    const nextGame: GameState = {
      ...gameRef.current,
      players: gameRef.current.players.filter((p) => p.id !== pid),
    };
    gameRef.current = nextGame;
    setGame(nextGame);
    if (role === "host" && roomId) {
      void publishRoomSnapshot(roomId);
    }
  }

  // Get or build the platform graph for the current map (cached).
  function getPlatformGraph(map: ArenaMap): PlatformNode[] {
    const key = `${map.id}:${map.platforms.length}:${map.platforms.map((p) => `${p.x},${p.y},${p.w},${p.h}`).join("|")}`;
    if (aiGraphRef.current.key === key) return aiGraphRef.current.graph;
    const graph = buildPlatformGraph(map.platforms);
    aiGraphRef.current = { key, graph };
    return graph;
  }

  // Generate an AI's input + queued skill presses for one simulation step.
  // Two-phase AI: cruise (patrol platforms) → combat (chase + attack + combo).
  function generateAiInput(ai: PlayerState, players: PlayerState[], map: ArenaMap, dt: number): { input: InputState; presses: SkillPress[] } {
    const input = initialInput();
    const presses: SkillPress[] = [];
    if (ai.stunLeft > 0 || ai.dashLeft > 0) return { input, presses };

    const graph = getPlatformGraph(map);

    // Get or init AI state.
    let st = aiStateRef.current.get(ai.id);
    if (!st) {
      st = {
        mode: "cruise", cruiseTargetPlatform: 0, cruiseTimer: 0, patrolDir: 1,
        lockedTargetId: null, retargetTimer: 0, attackIn: 0, pushDir: 1,
        combo: [], comboIn: 0, needJump: false, jumpTriggered: false,
        jumpTargetX: 0, jumpType: "none", jumpNeedDash: false, jumpDashTriggered: false,
        graphCacheKey: "",
      };
      aiStateRef.current.set(ai.id, st);
    }
    st.cruiseTimer -= dt;
    st.retargetTimer -= dt;
    st.attackIn -= dt;
    st.comboIn -= dt;

    // --- Enemy detection: find nearest other player within perception range ---
    let enemy: PlayerState | null = null;
    let enemyDist = Infinity;
    for (const p of players) {
      if (p.id === ai.id) continue;
      const adx = Math.abs(p.x - ai.x);
      const ady = Math.abs(p.y - ai.y);
      if (adx > 600 || ady > 350) continue;
      const d = adx + ady;
      if (d < enemyDist) {
        enemyDist = d;
        enemy = p;
      }
    }

    // --- Mode switching ---
    if (enemy && enemyDist < 400) {
      st.mode = "combat";
    } else if (st.mode === "combat" && (!enemy || enemyDist > 600)) {
      st.mode = "cruise";
      st.combo = [];
      st.needJump = false;
      st.jumpTriggered = false;
      st.jumpType = "none";
    }

    if (st.mode === "combat" && enemy) {
      return generateCombatInput(ai, enemy, players, map, graph, st, input, presses, dt);
    }
    return generateCruiseInput(ai, players, map, graph, st, input, dt);
  }

  // --- Cruise: patrol between platforms, looking for enemies ---
  function generateCruiseInput(
    ai: PlayerState, players: PlayerState[], map: ArenaMap, graph: PlatformNode[],
    st: NonNullable<ReturnType<typeof aiStateRef.current.get>>,
    input: InputState, dt: number,
  ): { input: InputState; presses: SkillPress[] } {
    const presses: SkillPress[] = [];
    const myPlatformId = findPlayerPlatform(ai, graph);

    // Pick a new cruise target every 2-4 seconds.
    if (st.cruiseTimer <= 0 && myPlatformId >= 0) {
      st.cruiseTimer = 2 + Math.random() * 2;
      const myNode = graph[myPlatformId];
      if (myNode && myNode.edges.length > 0) {
        const edge = myNode.edges[Math.floor(Math.random() * myNode.edges.length)];
        st.cruiseTargetPlatform = edge.targetId;
        st.jumpTargetX = edge.takeoffX;
        st.jumpType = edge.type === "walk" ? "none" : edge.type;
        st.jumpNeedDash = edge.needDash;
        st.jumpDashTriggered = false;
      } else {
        st.cruiseTargetPlatform = myPlatformId;
        st.jumpType = "none";
      }
      st.patrolDir = Math.random() < 0.5 ? 1 : -1;
    }

    const targetNode = graph[st.cruiseTargetPlatform];

    if (myPlatformId === st.cruiseTargetPlatform || !targetNode) {
      if (st.patrolDir > 0) input.right = true;
      else input.left = true;
      if (ai.onGround && Math.random() < 0.01) input.jump = true;
    } else {
      const path = findPlatformPath(graph, myPlatformId, st.cruiseTargetPlatform);
      if (path && path.length >= 2) {
        const nextPlatformId = path[1];
        const myNode = graph[myPlatformId];
        const edge = myNode?.edges.find((e) => e.targetId === nextPlatformId);
        if (edge) {
          navigateToPlatform(ai, edge, graph, st, input);
          // Trigger dash for long gaps in cruise.
          if (edge.needDash && !ai.onGround && !st.jumpDashTriggered && ai.dashCd <= 0) {
            presses.push("dash");
            st.jumpDashTriggered = true;
          }
        } else {
          const targetP = graph[nextPlatformId].platform;
          if (targetP.x + targetP.w / 2 > ai.x + PLAYER_W / 2) input.right = true;
          else input.left = true;
        }
      } else {
        if (st.patrolDir > 0) input.right = true;
        else input.left = true;
      }
    }

    // Jump if blocked by a wall.
    if (ai.onGround) {
      const dir = input.right ? 1 : input.left ? -1 : 0;
      if (dir !== 0) {
        const aheadX = ai.x + (dir > 0 ? PLAYER_W + 4 : -4);
        const blocked = map.platforms.some((p) =>
          aheadX < p.x + p.w && aheadX + 2 > p.x && ai.y + PLAYER_H > p.y + 2 && ai.y < p.y + p.h - 2);
        if (blocked) input.jump = true;
      }
    }

    return { input, presses };
  }

  // --- Navigate to an adjacent platform via walk/jump/drop ---
  function navigateToPlatform(
    ai: PlayerState,
    edge: { targetId: number; type: "walk" | "jump" | "drop"; takeoffX: number; needDash: boolean },
    graph: PlatformNode[],
    st: NonNullable<ReturnType<typeof aiStateRef.current.get>>,
    input: InputState,
  ) {
    const targetP = graph[edge.targetId].platform;
    const targetCenter = targetP.x + targetP.w / 2;
    const aiCenter = ai.x + PLAYER_W / 2;

    if (edge.type === "walk") {
      // Walk toward the target platform.
      if (targetCenter > aiCenter) input.right = true;
      else input.left = true;
    } else if (edge.type === "jump") {
      // Move to takeoff point, then jump.
      if (Math.abs(aiCenter - edge.takeoffX) > 8) {
        if (edge.takeoffX > aiCenter) input.right = true;
        else input.left = true;
      } else if (ai.onGround) {
        // At takeoff point — jump toward the target.
        input.jump = true;
        if (targetCenter > aiCenter) input.right = true;
        else input.left = true;
        st.jumpDashTriggered = false;
      } else {
        // In air — keep moving toward target, dash if needed.
        if (targetCenter > aiCenter) input.right = true;
        else input.left = true;
        if (edge.needDash && !st.jumpDashTriggered) {
          // We can't press dash from here (presses is in combat only), but
          // we can set a flag for the caller. For cruise, just skip dash.
        }
      }
    } else if (edge.type === "drop") {
      // Walk toward the drop point (edge of current platform).
      if (edge.takeoffX > aiCenter) input.right = true;
      else input.left = true;
      // Keep walking — gravity will drop us to the target.
    }
  }

  // --- Combat: chase enemy, push toward edge, execute combos ---
  function generateCombatInput(
    ai: PlayerState, enemy: PlayerState, players: PlayerState[], map: ArenaMap,
    graph: PlatformNode[], st: NonNullable<ReturnType<typeof aiStateRef.current.get>>,
    input: InputState, presses: SkillPress[], dt: number,
  ): { input: InputState; presses: SkillPress[] } {
    const dx = enemy.x - ai.x;
    const adx = Math.abs(dx);
    const dy = enemy.y - ai.y;
    const ady = Math.abs(dy);

    // Re-lock target periodically.
    if (st.retargetTimer <= 0) {
      st.retargetTimer = 0.5 + Math.random() * 0.5;
      st.lockedTargetId = enemy.id;
    }

    // --- Combo execution: drain queued presses ---
    if (st.combo.length > 0) {
      // Keep pressing A/D toward push direction during combo.
      if (st.pushDir > 0) input.right = true;
      else input.left = true;

      // Trigger jump if combo needs it and AI is grounded.
      if (st.needJump && !st.jumpTriggered && ai.onGround) {
        input.jump = true;
        st.jumpTriggered = true;
      }

      // Release the next combo press when timer allows.
      if (st.comboIn <= 0 && (!st.needJump || st.jumpTriggered)) {
        // If still grounded after jump trigger, wait a bit more.
        if (st.needJump && ai.onGround) {
          // Jump hasn't lifted yet, wait.
        } else {
          presses.push(st.combo.shift()!);
          st.comboIn = 0.05; // ~50ms between combo hits (very short)
        }
      }
      return { input, presses };
    }

    // --- Determine push direction (toward nearest platform edge of enemy) ---
    const enemyPlatformId = findPlayerPlatform(enemy, graph);
    if (enemyPlatformId >= 0) {
      const edge = nearestPlatformEdge(enemy, graph[enemyPlatformId].platform);
      st.pushDir = edge.dir;
    } else {
      // Enemy not on a platform — push toward where they came from.
      st.pushDir = dx > 0 ? 1 : -1;
    }

    const enemyEdgeDist = enemyPlatformId >= 0
      ? nearestPlatformEdge(enemy, graph[enemyPlatformId].platform).dist
      : Infinity;

    // --- Movement: get to attack range, on the side away from the edge ---
    if (ady < 60) {
      // Same level — position to attack.
      // AI should be on the opposite side of the push direction (push enemy toward edge).
      const desiredSide = -st.pushDir; // AI stands opposite to push direction.
      const desiredX = enemy.x + desiredSide * PUNCH_RANGE * 0.5;
      if (Math.abs(ai.x - desiredX) > 10) {
        if (desiredX > ai.x) input.right = true;
        else input.left = true;
      } else {
        // In position — face the enemy (toward push direction).
        if (st.pushDir > 0) input.right = true;
        else input.left = true;
      }
    } else {
      // Different level — navigate to enemy's platform.
      const myPlatformId = findPlayerPlatform(ai, graph);
      if (myPlatformId >= 0 && enemyPlatformId >= 0 && myPlatformId !== enemyPlatformId) {
        const path = findPlatformPath(graph, myPlatformId, enemyPlatformId);
        if (path && path.length >= 2) {
          const edge = graph[myPlatformId]?.edges.find((e) => e.targetId === path![1]);
          if (edge) {
            navigateToPlatform(ai, edge, graph, st, input);
            return { input, presses };
          }
        }
      }
      // Fallback: move toward enemy horizontally.
      if (adx > 12) {
        if (dx > 0) input.right = true;
        else input.left = true;
      }
      if (ai.onGround && dy < -30) input.jump = true;
    }

    // --- Attack decision ---
    if (st.attackIn <= 0 && ady < 60) {
      const allReady = ai.hookCd <= 0 && ai.punchCd <= 0 && ai.dashCd <= 0;
      const kjReady = ai.hookCd <= 0 && ai.punchCd <= 0;
      const kReady = ai.hookCd <= 0;

      // Face the push direction (toward edge) so attacks push enemy that way.
      if (st.pushDir > 0) input.right = true;
      else input.left = true;

      if (adx < PUNCH_RANGE) {
        // In punch range — decide which combo based on edge distance.
        if (enemyEdgeDist <= 60 && kReady) {
          // K only — hook to pull enemy off edge.
          presses.push("hook");
          st.attackIn = 0.5 + Math.random() * 0.3;
        } else if (enemyEdgeDist <= 160 && kjReady) {
          // K → J combo.
          st.combo = ["hook", "punch"];
          st.comboIn = 0;
          st.needJump = false;
          st.jumpTriggered = false;
          st.attackIn = 0.6 + Math.random() * 0.3;
          presses.push(st.combo.shift()!);
          st.comboIn = 0.05;
        } else if (enemyEdgeDist <= 280 && allReady) {
          // Jump + K + J + L combo (full air combo to push off edge).
          st.combo = ["hook", "punch", "dash"];
          st.comboIn = 0;
          st.needJump = true;
          st.jumpTriggered = false;
          st.attackIn = 0.8 + Math.random() * 0.4;
          // Trigger jump immediately.
          if (ai.onGround) {
            input.jump = true;
            st.jumpTriggered = true;
          }
        } else {
          // Enemy not near edge — use single attacks to push toward edge.
          if (ai.punchCd <= 0) {
            presses.push("punch");
            st.attackIn = 0.3 + Math.random() * 0.2;
          } else if (kReady) {
            presses.push("hook");
            st.attackIn = 0.4 + Math.random() * 0.3;
          }
        }
      } else if (adx < HOOK_RANGE && kReady) {
        // In hook range but not punch range — hook to pull closer.
        presses.push("hook");
        st.attackIn = 0.5 + Math.random() * 0.3;
      }
    }

    return { input, presses };
  }

  function addAiPlayer() {
    if (gameRef.current.players.length >= MAX_PLAYERS) {
      setStatus(`房间已满(${MAX_PLAYERS})`);
      return;
    }
    const playerId = nextPlayerIdRef.current;
    nextPlayerIdRef.current += 1;
    aiPlayerIdsRef.current.add(playerId);
    const name = `AI ${playerId}`;
    const arena = mapFromState(gameRef.current);
    const nextGame: GameState = {
      ...gameRef.current,
      players: [...gameRef.current.players, makePlayer(playerId, name, gameRef.current.mapId, arena)],
    };
    gameRef.current = nextGame;
    setGame(nextGame);
    hostInputsRef.current[playerId] = initialInput();
    setStatus(`AI ${playerId} 已加入，当前 ${nextGame.players.length}/${MAX_PLAYERS}`);
    if (roomId) void publishRoomSnapshot(roomId);
  }

  function removeAiPlayer() {
    // Remove the most recently added AI.
    const aiIds = [...aiPlayerIdsRef.current];
    if (aiIds.length === 0) {
      setStatus("没有 AI 可移除");
      return;
    }
    const removeId = aiIds[aiIds.length - 1];
    aiPlayerIdsRef.current.delete(removeId);
    aiStateRef.current.delete(removeId);
    delete hostInputsRef.current[removeId];
    delete hostPressesRef.current[removeId];
    const nextGame: GameState = {
      ...gameRef.current,
      players: gameRef.current.players.filter((p) => p.id !== removeId),
    };
    gameRef.current = nextGame;
    setGame(nextGame);
    setStatus(`AI ${removeId} 已移除，当前 ${nextGame.players.length}/${MAX_PLAYERS}`);
    if (roomId) void publishRoomSnapshot(roomId);
  }

  function addGuestPlayer(conn: DataConnection, joinedName: string) {
    if (gameRef.current.players.length >= MAX_PLAYERS) {
      setStatus(`房间已满(${MAX_PLAYERS})`);
      conn.close();
      return;
    }

    const playerId = nextPlayerIdRef.current;
    nextPlayerIdRef.current += 1;

    connToPlayerRef.current.set(conn.peer, playerId);
    hostConnsRef.current.set(playerId, conn);
    hostInputsRef.current[playerId] = initialInput();

    const name = joinedName.trim().slice(0, 14) || `玩家${playerId}`;
    const arena = mapFromState(gameRef.current);
    const nextGame: GameState = {
      ...gameRef.current,
      players: [...gameRef.current.players, makePlayer(playerId, name, gameRef.current.mapId, arena)],
    };
    gameRef.current = nextGame;
    setGame(nextGame);

    const startMsg: NetStartMessage = { type: "start", playerId };
    conn.send(startMsg);
    const stateMsg: NetStateMessage = { type: "state", state: nextGame };
    conn.send(stateMsg);
    setStatus(`${name} 已加入，当前 ${nextGame.players.length}/${MAX_PLAYERS}`);
    if (roomId) {
      void publishRoomSnapshot(roomId);
    }
  }

  function createRoom() {
    const hostName = nickname.trim().slice(0, 14) || "主机";
    const pickedMap = getMapById(selectedMapId);
    const trimmedCode = createMapCode.trim();
    const customCode = trimmedCode ? (decodeTileMapCode(trimmedCode) ? trimmedCode : null) : null;
    if (trimmedCode && !customCode) {
      setStatus("地图码无效，请先修正再创建房间");
      return;
    }
    closeOnline();
    const id = `parkour-${Math.random().toString(36).slice(2, 7)}`;
    setRoomId(id);
    setStatus("正在创建房间...");

    const fresh = makeHostGame(hostName, pickedMap.id, customCode);
    gameRef.current = fresh;
    setGame(fresh);
    setRenderFrame({ visualPlayers: toVisualPlayers(fresh.players), viewX: 0, viewY: 0 });
    setMyPlayerId(1);
    setRole("host");
    void publishRoomSnapshot(id);

    const peer = new Peer(id);
    peerRef.current = peer;

    peer.on("open", () => {
      setStatus(`房间 ${id} 已创建，等待玩家加入`);
    });

    peer.on("connection", (conn) => {
      conn.on("data", (raw) => {
        const msg = raw as NetMessage;
        if (msg.type === "join") {
          addGuestPlayer(conn, msg.nickname);
          return;
        }

        if (msg.type === "input") {
          const pid = connToPlayerRef.current.get(conn.peer);
          if (!pid) return;
          hostInputsRef.current[pid] = msg.input;
          if (msg.presses && msg.presses.length > 0) {
            hostPressesRef.current[pid] = [...(hostPressesRef.current[pid] ?? []), ...msg.presses];
          }
          return;
        }

        if (msg.type === "rename") {
          const pid = connToPlayerRef.current.get(conn.peer);
          if (!pid) return;
          const safeName = msg.nickname.trim().slice(0, 14) || `玩家${pid}`;
          const nextGame: GameState = {
            ...gameRef.current,
            players: gameRef.current.players.map((p) => (p.id === pid ? { ...p, name: safeName } : p)),
          };
          gameRef.current = nextGame;
          setGame(nextGame);
        }
      });

      conn.on("close", () => handleHostDisconnect(conn));
    });

    peer.on("error", (err) => {
      setStatus(`创建失败: ${err.message}`);
      setRole("menu");
      closeOnline();
    });
  }

  function joinRoom(targetRoomId?: string) {
    const joinName = nickname.trim().slice(0, 14) || "玩家";
    const roomTarget = (targetRoomId ?? roomId).trim();
    if (!roomTarget) {
      setStatus("请输入房间号");
      return;
    }

    setRoomId(roomTarget);

    closeOnline();
    setStatus("正在加入房间...");

    const peer = new Peer();
    peerRef.current = peer;

    peer.on("open", () => {
      const conn = peer.connect(roomTarget);
      connRef.current = conn;

      // If the host is unreachable, the connection never opens. Time out after
      // a few seconds so the guest isn't left waiting forever.
      const connectTimeout = window.setTimeout(() => {
        if (!conn.open) {
          setStatus(`加入失败: 房间 ${roomTarget} 无响应（主机可能已离开）`);
          setRole("menu");
          closeOnline();
        }
      }, 6000);

      conn.on("open", () => {
        window.clearTimeout(connectTimeout);
        setRole("guest");
        setStatus("已连接，等待主机分配角色");
        const joinMsg: NetJoinMessage = { type: "join", nickname: joinName };
        conn.send(joinMsg);
      });

      conn.on("data", (raw) => {
        const msg = raw as NetMessage;
        if (msg.type === "start") {
          setMyPlayerId(msg.playerId);
          setStatus(`已加入，编号 P${msg.playerId}`);
        }
        if (msg.type === "state") {
          applyIncomingGuestState(msg.state);
        }
        if (msg.type === "reset") {
          const refreshed = makeHostGame(nickname.trim().slice(0, 14) || "玩家", MAPS[0].id, null);
          gameRef.current = refreshed;
          setGame(refreshed);
        }
      });

      conn.on("close", () => {
        window.clearTimeout(connectTimeout);
        setStatus("连接断开，已返回菜单");
        setRole("menu");
      });
    });

    peer.on("error", (err) => {
      setStatus(`加入失败: ${err.message}`);
      setRole("menu");
      closeOnline();
    });
  }

  function backToMenu() {
    closeOnline();
    setRole("menu");
    setStatus("输入昵称后创建或加入房间");
    setRenderFrame((prev) => ({ ...prev, viewX: 0, viewY: 0 }));
    void refreshRooms(true);
  }

  function startMatchWithMap(mapId: string) {
    if (role !== "host") return;
    const chosenMap = getMapById(mapId);
    const refreshedPlayers = gameRef.current.players.map((p) => {
      const fresh = makePlayer(p.id, p.name, chosenMap.id, chosenMap);
      return fresh;
    });
    const nextGame: GameState = {
      mapId: chosenMap.id,
      customMapCode: null,
      matchEnded: false,
      winnerId: null,
      players: refreshedPlayers,
    };
    gameRef.current = nextGame;
    setGame(nextGame);
    setRenderFrame({ visualPlayers: toVisualPlayers(nextGame.players), viewX: 0, viewY: 0 });
    setStatus(`地图已切换: ${chosenMap.name}`);
  }

  // Render from React state. The 60fps visual smoothness comes from the
  // requestAnimationFrame loop that drives `renderFrame`; the player objects
  // (face / effects / score) only need ~20fps which the state sync covers.
  const activeGame = game;
  const myPlayer = useMemo(() => activeGame.players.find((p) => p.id === myPlayerId) ?? null, [activeGame.players, myPlayerId]);
  const currentMap = useMemo(() => mapFromState(activeGame), [activeGame]);
  // In menu mode the rAF loop is paused, so derive a static view from the
  // current game state directly during render (no setState needed).
  const visualPlayers = role === "menu" ? toVisualPlayers(game.players) : renderFrame.visualPlayers;
  const viewX = role === "menu" ? 0 : renderFrame.viewX;
  const viewY = role === "menu" ? 0 : renderFrame.viewY;
  const visualById = useMemo(() => new Map(visualPlayers.map((p) => [p.id, p])), [visualPlayers]);
  const localSelf = activeGame.players.find((p) => p.id === myPlayerId) ?? null;
  const worldPlayers = useMemo(
    () => activeGame.players.filter((p) => p.id !== myPlayerId),
    [activeGame.players, myPlayerId],
  );
  const winner = useMemo(
    () => activeGame.players.find((p) => p.id === activeGame.winnerId) ?? null,
    [activeGame.players, activeGame.winnerId],
  );
  const leaderboard = useMemo(
    () => activeGame.players.slice().sort((a, b) => (b.score !== a.score ? b.score - a.score : a.id - b.id)),
    [activeGame.players],
  );
  function exportEditorCode() {
    const tiles: TileCell[] = Object.entries(editorTiles).map(([k, id]) => {
      const [sx, sy] = k.split(",");
      return [Number(sx), Number(sy), id] as TileCell;
    });
    const payload: TileMapCodePayload = {
      v: 3,
      name: editorMapName.trim() || "我的地图",
      cell: EDITOR_CELL,
      grid: EDITOR_GRID,
      tiles,
    };
    const code = encodeTileMapCode(payload);
    setEditorCodeInput(code);
    setCreateMapCode(code);
    setStatus("地图码已导出并填入创建房间输入框");
  }

  function importEditorCode() {
    const parsed = decodeTileMapCode(editorCodeInput);
    if (!parsed) {
      setStatus("地图码无效，导入失败");
      return;
    }
    const next: Record<string, EditorTileId> = {};
    for (const [gx, gy, id] of parsed.tiles) {
      next[`${gx},${gy}`] = id;
    }
    setEditorTiles(next);
    setEditorMapName(parsed.name?.trim() || "我的地图");
    setCreateMapCode(editorCodeInput.trim());
    setStatus("地图码导入成功");
  }

  // Convert screen coords (within the viewport) to world coords, accounting
  // for the current zoom and pan.
  function editorWorldCoords(clientX: number, clientY: number): { x: number; y: number } {
    const rect = editorViewportRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return {
      x: (clientX - rect.left) / editorZoom + editorPan.x,
      y: (clientY - rect.top) / editorZoom + editorPan.y,
    };
  }

  function paintCells(cells: { gx: number; gy: number }[]) {
    if (cells.length === 0) return;
    setEditorTiles((prev) => {
      const next = { ...prev };
      for (const { gx, gy } of cells) {
        if (gx < 0 || gy < 0 || gx >= EDITOR_GRID || gy >= EDITOR_GRID) continue;
        const key = `${gx},${gy}`;
        if (editorSelectedTile === null) {
          delete next[key];
        } else {
          next[key] = editorSelectedTile;
        }
      }
      return next;
    });
  }

  // Bresenham line between two cells so fast drags don't leave gaps.
  function lineCells(a: { gx: number; gy: number }, b: { gx: number; gy: number }): { gx: number; gy: number }[] {
    const cells: { gx: number; gy: number }[] = [];
    let x0 = a.gx, y0 = a.gy;
    const x1 = b.gx, y1 = b.gy;
    const dx = Math.abs(x1 - x0);
    const dy = Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1;
    const sy = y0 < y1 ? 1 : -1;
    let err = dx - dy;
    for (;;) {
      cells.push({ gx: x0, gy: y0 });
      if (x0 === x1 && y0 === y1) break;
      const e2 = 2 * err;
      if (e2 > -dy) { err -= dy; x0 += sx; }
      if (e2 < dx) { err += dx; y0 += sy; }
    }
    return cells;
  }

  function paintAtClient(clientX: number, clientY: number) {
    const { x, y } = editorWorldCoords(clientX, clientY);
    const gx = Math.floor(x / EDITOR_CELL);
    const gy = Math.floor(y / EDITOR_CELL);
    const last = editorLastCellRef.current;
    if (last && (last.gx !== gx || last.gy !== gy)) {
      paintCells(lineCells(last, { gx, gy }));
    } else {
      paintCells([{ gx, gy }]);
    }
    editorLastCellRef.current = { gx, gy };
  }

  function onEditorMouseDown(ev: MouseEvent<HTMLDivElement>) {
    // Middle mouse button (wheel button) drags to pan the canvas.
    if (ev.button === 1) {
      ev.preventDefault();
      editorPanDragRef.current = { startX: ev.clientX, startY: ev.clientY, panX: editorPan.x, panY: editorPan.y };
      return;
    }
    if (ev.button !== 0) return;
    // Left click: paint the cell under the cursor and begin a drag-paint.
    editorPaintingRef.current.active = true;
    editorLastCellRef.current = null;
    paintAtClient(ev.clientX, ev.clientY);
  }

  function onEditorMouseMove(ev: MouseEvent<HTMLDivElement>) {
    // Middle-mouse pan takes priority over painting.
    const pan = editorPanDragRef.current;
    if (pan) {
      // Grab-and-drag: the content follows the cursor (drag down → content
      // moves down → you see content above). This is the opposite of wheel
      // pan, where scrolling down reveals lower content.
      setEditorPan({ x: pan.panX - (ev.clientX - pan.startX) / editorZoom, y: pan.panY - (ev.clientY - pan.startY) / editorZoom });
      return;
    }
    if (editorPaintingRef.current.active) {
      paintAtClient(ev.clientX, ev.clientY);
    }
  }

  function onEditorMouseUp(ev: MouseEvent<HTMLDivElement>) {
    if (ev.button === 1) {
      editorPanDragRef.current = null;
      return;
    }
    editorPaintingRef.current.active = false;
    editorLastCellRef.current = null;
  }

  // Global mouseup catches middle-button releases that happen outside the
  // viewport (otherwise the pan drag would stick and follow the cursor).
  useEffect(() => {
    if (!editorOpen) return;
    const onUp = (ev: MouseEvent) => {
      if (ev.button === 1) editorPanDragRef.current = null;
      if (ev.button === 0) {
        editorPaintingRef.current.active = false;
        editorLastCellRef.current = null;
      }
    };
    window.addEventListener("mouseup", onUp);
    return () => window.removeEventListener("mouseup", onUp);
  }, [editorOpen]);

  // Delete key clears the held tile (but not while typing in an input).
  useEffect(() => {
    if (!editorOpen) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.code === "Delete" || ev.code === "Backspace") {
        const target = ev.target as HTMLElement | null;
        const isTypingTarget =
          target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
        if (isTypingTarget) return;
        if (editorSelectedTile !== null) {
          ev.preventDefault();
          setEditorSelectedTile(null);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editorOpen, editorSelectedTile]);

  // Attach a non-passive wheel listener so Ctrl+wheel can preventDefault and
  // stop the browser from zooming the page. React's onWheel is passive.
  useEffect(() => {
    const el = editorViewportRef.current;
    if (!el || !editorOpen) return;
    const handler = (ev: WheelEvent) => {
      if (ev.ctrlKey || ev.metaKey) {
        ev.preventDefault();
        const delta = ev.deltaY < 0 ? 1 : -1;
        setEditorZoom((prev) => Math.max(0.2, Math.min(4, prev + delta * 0.15)));
        return;
      }
      ev.preventDefault();
      // Invert delta so scrolling down reveals lower (larger y) world content,
      // matching trackpad/touchscreen pan intuition.
      setEditorPan((prev) => ({ x: prev.x + ev.deltaX / editorZoomRef.current, y: prev.y + ev.deltaY / editorZoomRef.current }));
    };
    el.addEventListener("wheel", handler, { passive: false });
    return () => el.removeEventListener("wheel", handler);
  }, [editorOpen]);

  function renderEditorTile(tile: EditorTileId) {
    if (tile === 1) {
      // spawn anchor: green flag, contained inside the cell (relative parent)
      return (
        <div className="relative h-full w-full overflow-hidden bg-emerald-500/15">
          <div className="absolute bg-emerald-400" style={{ left: "20%", top: "15%", width: "8%", height: "70%" }} />
          <div className="absolute" style={{ left: "28%", top: "15%", width: "45%", height: "35%", background: "#34d399" }} />
        </div>
      );
    }
    if (tile === 2) return <div className="h-full w-full bg-black" />;
    if (tile === 3) return <div className="h-full w-full bg-red-500" style={{ clipPath: "polygon(0% 100%,100% 100%,50% 0%)" }} />;
    if (tile === 4) return <div className="h-full w-full bg-red-500" style={{ clipPath: "polygon(0% 0%,100% 0%,50% 100%)" }} />;
    if (tile === 5) return <div className="h-full w-full bg-red-500" style={{ clipPath: "polygon(0% 0%,0% 100%,100% 50%)" }} />;
    return <div className="h-full w-full bg-red-500" style={{ clipPath: "polygon(100% 0%,100% 100%,0% 50%)" }} />;
  }

  const editorTileEntries = useMemo(
    () =>
      Object.entries(editorTiles).map(([key, id]) => {
        const [sx, sy] = key.split(",");
        return { gx: Number(sx), gy: Number(sy), id };
      }),
    [editorTiles],
  );

  const editorCategories = useMemo(() => {
    const set = new Set<string>(["全部"]);
    for (const b of TILE_BLOCKS) set.add(b.category);
    return [...set];
  }, []);
  const editorFilteredBlocks = useMemo(
    () => (editorCategory === "全部" ? TILE_BLOCKS : TILE_BLOCKS.filter((b) => b.category === editorCategory)),
    [editorCategory],
  );

  function renderPlayerBody(pl: PlayerState, px: number, py: number) {
    // Keep the avatar shape and effects consistent for world-space and screen-space rendering.
    const pupilShift = pl.face > 0 ? 3 : -3;
    const facingMarkerLeft = pl.face > 0 ? PLAYER_W - 5 : 1;
    return (
      <>
        <div className="absolute rounded-sm" style={{ left: px, top: py, width: PLAYER_W, height: PLAYER_H, background: playerColor(pl.id) }}>
          <div className="absolute h-4 w-1.5 rounded bg-zinc-950/85" style={{ left: facingMarkerLeft, top: 16 }} />
          <div className="absolute h-[8px] w-[10px] rounded-full bg-zinc-100" style={{ left: 6, top: 11 }} />
          <div className="absolute h-[8px] w-[10px] rounded-full bg-zinc-100" style={{ left: 18, top: 11 }} />
          <div className="absolute h-[4px] w-[4px] rounded-full bg-zinc-900" style={{ left: 9 + pupilShift, top: 13 }} />
          <div className="absolute h-[4px] w-[4px] rounded-full bg-zinc-900" style={{ left: 21 + pupilShift, top: 13 }} />
        </div>
        <div
          className="pointer-events-none absolute -translate-x-1/2 whitespace-nowrap text-xs font-semibold text-white"
          style={{ left: px + PLAYER_W / 2, top: py - 20 }}
        >
          {pl.name}
        </div>
        {pl.punchFx > 0 && (
          <div className="absolute h-3 bg-rose-400" style={{ width: 48, left: px + (pl.face > 0 ? PLAYER_W : -48), top: py + 18 }} />
        )}
        {pl.hookFx > 0 && (
          <div
            className="absolute h-[2px] bg-cyan-300"
            style={{ width: 130, left: px + (pl.face > 0 ? PLAYER_W : -130), top: py + 25 }}
          />
        )}
        {pl.dashFx > 0 && (
          <div
            className="pointer-events-none absolute h-7 rounded-full bg-purple-800"
            style={{ width: 28, left: px + (pl.face > 0 ? -28 : PLAYER_W), top: py + 12 }}
          />
        )}
        {pl.stunLeft > 0 && (
          <div
            className="pointer-events-none absolute"
            style={{ left: px + PLAYER_W / 2 - 13, top: py - 32, width: 26, height: 8 }}
          >
            <div className="stun-star absolute h-2 w-2 rounded-full bg-yellow-300" style={{ top: 0, animationDelay: "0s" }} />
            <div className="stun-star absolute h-2 w-2 rounded-full bg-yellow-300" style={{ top: 0, animationDelay: "-0.3s" }} />
            <div className="stun-star absolute h-2 w-2 rounded-full bg-yellow-300" style={{ top: 0, animationDelay: "-0.6s" }} />
          </div>
        )}
      </>
    );
  }

  const mapSelectClass =
    "rounded-md bg-zinc-900 px-3 py-2 text-sm text-zinc-100 outline-none ring-1 ring-zinc-700 focus:ring-zinc-500";
  const mapSelectSmClass =
    "rounded-md bg-zinc-900 px-3 py-1.5 text-sm text-zinc-100 outline-none ring-1 ring-zinc-700 focus:ring-zinc-500";

  if (!mounted) {
    // SSR / first paint skeleton (dark, matches the game shell — no flash).
    return (
      <div className="dark min-h-screen bg-zinc-950 text-zinc-100 flex flex-col">
        <div className="mx-auto flex w-full max-w-7xl flex-1 flex-col gap-4 p-4 md:p-6">
          <div className="h-9 w-64 animate-pulse rounded-md bg-zinc-900" />
          <div className="h-4 w-72 animate-pulse rounded bg-zinc-900" />
          <div className="h-[560px] w-full animate-pulse rounded-md border border-zinc-800 bg-zinc-900" />
        </div>
        <footer className="mt-auto border-t border-zinc-800 bg-zinc-950 px-4 py-3 text-center text-xs text-zinc-600">
          多人互坑乱斗 · 加载中…
        </footer>
      </div>
    );
  }

  return (
    <div className="dark min-h-screen bg-zinc-950 text-zinc-100 flex flex-col">
      <div className="mx-auto flex w-full max-w-7xl flex-1 flex-col gap-4 p-4 md:p-6">
        <header className="flex items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold tracking-tight md:text-3xl">多人互坑乱斗</h1>
            <p className="text-xs text-zinc-400 md:text-sm">
              WebRTC P2P · 房主权威模拟 60Hz · 客户端插值 · 自定义地图
            </p>
          </div>
          <Button
            onClick={backToMenu}
            variant="secondary"
            className="bg-zinc-800 text-zinc-100 hover:bg-zinc-700"
          >
            返回菜单
          </Button>
        </header>

        <div className="text-sm text-zinc-300" role="status" aria-live="polite">
          {status}
        </div>

        {role === "menu" ? (
          <section className="flex flex-wrap items-center gap-3">
            <Input
              value={nickname}
              onChange={(e) => setNickname(e.target.value)}
              placeholder="输入昵称"
              className="max-w-[180px] bg-zinc-900 text-zinc-100 ring-1 ring-zinc-700 placeholder:text-zinc-500"
            />
            <div className="min-w-[220px] rounded-md bg-zinc-900 px-3 py-2 text-sm text-zinc-400 ring-1 ring-zinc-800">
              大厅自动同步已开启
            </div>
            <select
              value={selectedMapId}
              onChange={(e) => setSelectedMapId(e.target.value)}
              className={mapSelectClass}
              aria-label="选择预设地图"
            >
              {MAPS.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
            <Button
              onClick={createRoom}
              className="bg-emerald-500 text-white hover:bg-emerald-400"
            >
              创建多人房间{createMapCode.trim() ? "（用地图码）" : ""}
            </Button>
            <Button
              onClick={() => setEditorOpen((v) => !v)}
              className="bg-amber-500 text-zinc-950 hover:bg-amber-400"
            >
              {editorOpen ? "关闭地图编辑" : "打开地图编辑"}
            </Button>
            <Input
              value={roomId}
              onChange={(e) => setRoomId(e.target.value)}
              placeholder="输入房间号（加入时用，不要填地图码）"
              className="max-w-[260px] bg-zinc-900 text-zinc-100 ring-1 ring-zinc-700 placeholder:text-zinc-500"
            />
            <Button
              onClick={() => joinRoom()}
              className="bg-sky-500 text-white hover:bg-sky-400"
            >
              加入房间
            </Button>
            <Button
              onClick={() => void refreshRooms()}
              variant="secondary"
              className="bg-zinc-700 text-white hover:bg-zinc-600"
            >
              刷新房间列表
            </Button>
            <Textarea
              value={createMapCode}
              onChange={(e) => setCreateMapCode(e.target.value)}
              placeholder="在此粘贴地图码，然后点上方「创建多人房间」即可用该地图开局（留空则用上方预设地图）"
              className="h-24 w-full bg-zinc-900 text-xs text-zinc-100 ring-1 ring-zinc-700 placeholder:text-zinc-500"
            />
            <div className="w-full text-sm text-zinc-300">
              大厅说明: 直接点刷新即可，会自动同步当前在线玩家创建的房间。
            </div>
            <div className="w-full text-sm text-zinc-300">
              可加入房间:
              {roomList.length === 0 ? (
                <span className="ml-2 text-zinc-500">暂无可见房间</span>
              ) : (
                <div className="mt-2 flex max-h-40 flex-wrap gap-2 overflow-y-auto">
                  {roomList.map((entry) => (
                    <button
                      key={entry.id}
                      onClick={() => joinRoom(entry.id)}
                      className="rounded-md bg-zinc-800 px-3 py-2 text-left text-xs leading-5 text-zinc-100 transition-colors hover:bg-zinc-700"
                    >
                      {entry.id} | {entry.host} | {entry.mapName} | {entry.players}/{MAX_PLAYERS}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </section>
        ) : (
          <section className="flex flex-wrap items-center gap-4 text-sm text-zinc-300">
            <div>操作: A/D 移动, W 跳跃, J 推, K 钩, L 冲刺</div>
            <Input
              value={nickname}
              onChange={(e) => setNickname(e.target.value)}
              placeholder="修改昵称"
              className="max-w-[160px] bg-zinc-900 text-sm text-zinc-100 ring-1 ring-zinc-700 placeholder:text-zinc-500"
            />
            {myPlayer && (
              <div>
                你的冷却: 拳 {myPlayer.punchCd.toFixed(1)}s, 钩 {myPlayer.hookCd.toFixed(1)}s, 冲刺 {myPlayer.dashCd.toFixed(1)}s
              </div>
            )}
            <div>计分规则: 先到 {SCORE_TO_WIN} 杀获胜</div>
            <div>当前地图: {currentMap.name}</div>
            {role === "host" && (
              <>
                <Button onClick={addAiPlayer} className="bg-fuchsia-600 text-white hover:bg-fuchsia-500" size="sm">
                  + 加入 AI
                </Button>
                <Button onClick={removeAiPlayer} variant="secondary" className="bg-zinc-700 text-zinc-100 hover:bg-zinc-600" size="sm">
                  − 移除 AI
                </Button>
              </>
            )}
            {role === "host" && activeGame.matchEnded && (
              <>
                <select
                  value={selectedMapId}
                  onChange={(e) => setSelectedMapId(e.target.value)}
                  className={mapSelectSmClass}
                  aria-label="重新选择地图"
                >
                  {MAPS.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
                <Button
                  onClick={() => startMatchWithMap(selectedMapId)}
                  className="bg-amber-500 text-zinc-950 hover:bg-amber-400"
                  size="sm"
                >
                  重新开始
                </Button>
              </>
            )}
          </section>
        )}

        {role === "menu" && editorOpen && (
          <div className="fixed inset-0 z-40 flex flex-col bg-zinc-950">
            {/* Top toolbar */}
            <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800 bg-zinc-950 px-4 py-2 text-sm">
              <Input
                value={editorMapName}
                onChange={(e) => setEditorMapName(e.target.value)}
                placeholder="地图名"
                className="max-w-[200px] bg-zinc-900 text-zinc-100 ring-1 ring-zinc-700 placeholder:text-zinc-500"
              />
              <Button onClick={exportEditorCode} className="bg-emerald-500 text-white hover:bg-emerald-400" size="sm">
                导出地图码
              </Button>
              <Button onClick={importEditorCode} className="bg-sky-500 text-white hover:bg-sky-400" size="sm">
                导入地图码
              </Button>
              <Button
                onClick={() => setEditorTiles({})}
                variant="secondary"
                className="bg-zinc-700 text-zinc-100 hover:bg-zinc-600"
                size="sm"
              >
                清空全部
              </Button>
              <span className="text-zinc-400">
                左键拖拽放置 · 中键拖拽平移 · Ctrl+滚轮缩放 · Delete 取消选择 ·
                当前方块：{editorSelectedTile === null ? "无（清空模式）" : TILE_BLOCKS.find((b) => b.id === editorSelectedTile)?.name}
              </span>
              <Button
                onClick={() => setEditorOpen(false)}
                variant="secondary"
                className="ml-auto bg-zinc-700 text-zinc-100 hover:bg-zinc-600"
                size="sm"
              >
                关闭编辑
              </Button>
            </div>

            {/* Full-screen canvas */}
            <div className="relative flex-1 overflow-hidden bg-zinc-900">
              <div
                ref={editorViewportRef}
                onMouseDown={onEditorMouseDown}
                onMouseMove={onEditorMouseMove}
                onMouseUp={onEditorMouseUp}
                onMouseLeave={() => {
                  editorPanDragRef.current = null;
                  editorPaintingRef.current.active = false;
                  editorLastCellRef.current = null;
                }}
                className="absolute inset-0 cursor-crosshair bg-zinc-900"
              >
                {/* Tiles + grid (rendered in a zoom-scaled world layer, clipped
                    to the 512×512 map area so no grid shows outside the map) */}
                <div
                  className="absolute left-0 top-0 origin-top-left overflow-hidden border-2 border-zinc-600"
                  style={{
                    width: `${EDITOR_GRID * EDITOR_CELL}px`,
                    height: `${EDITOR_GRID * EDITOR_CELL}px`,
                    transform: `translate(${-editorPan.x * editorZoom}px, ${-editorPan.y * editorZoom}px) scale(${editorZoom})`,
                    // Layered grid: 1×1 (faint), 2×2 (medium), 8×8 (bold).
                    // Stacked bottom-to-top so the bolder lines sit on top.
                    backgroundImage: [
                      "linear-gradient(to right, rgba(255,255,255,0.32) 2px, transparent 2px)",
                      "linear-gradient(to bottom, rgba(255,255,255,0.32) 2px, transparent 2px)",
                      "linear-gradient(to right, rgba(255,255,255,0.16) 1.5px, transparent 1.5px)",
                      "linear-gradient(to bottom, rgba(255,255,255,0.16) 1.5px, transparent 1.5px)",
                      "linear-gradient(to right, rgba(255,255,255,0.08) 1px, transparent 1px)",
                      "linear-gradient(to bottom, rgba(255,255,255,0.08) 1px, transparent 1px)",
                    ].join(", "),
                    backgroundSize: [
                      `${EDITOR_CELL * 8}px 100%`,
                      `100% ${EDITOR_CELL * 8}px`,
                      `${EDITOR_CELL * 2}px 100%`,
                      `100% ${EDITOR_CELL * 2}px`,
                      `${EDITOR_CELL}px 100%`,
                      `100% ${EDITOR_CELL}px`,
                    ].join(", "),
                    backgroundPosition: "0 0",
                  }}
                >
                  {editorTileEntries.map((cell) => (
                    <div
                      key={`${cell.gx}-${cell.gy}`}
                      className="absolute"
                      style={{ left: cell.gx * EDITOR_CELL, top: cell.gy * EDITOR_CELL, width: EDITOR_CELL, height: EDITOR_CELL }}
                    >
                      {renderEditorTile(cell.id)}
                    </div>
                  ))}
                </div>
              </div>

              {/* Zoom controls (top-right) */}
              <div className="absolute right-3 top-3 flex flex-col gap-1 rounded-md border border-zinc-700 bg-zinc-950/90 p-1 text-xs text-zinc-200 backdrop-blur">
                <div className="px-2 py-1 text-center font-mono">{Math.round(editorZoom * 100)}%</div>
                <button
                  onClick={() => setEditorZoom((z) => Math.min(4, z + 0.2))}
                  className="rounded px-3 py-1 text-lg leading-none hover:bg-zinc-800"
                  aria-label="放大"
                >
                  +
                </button>
                <button
                  onClick={() => setEditorZoom((z) => Math.max(0.2, z - 0.2))}
                  className="rounded px-3 py-1 text-lg leading-none hover:bg-zinc-800"
                  aria-label="缩小"
                >
                  −
                </button>
                <button
                  onClick={() => { setEditorZoom(1); setEditorPan({ x: 0, y: 0 }); }}
                  className="rounded px-2 py-1 text-[10px] hover:bg-zinc-800"
                >
                  复位
                </button>
              </div>
            </div>

            {/* Bottom: category filter + tile selector */}
            <div className="border-t border-zinc-800 bg-zinc-950 px-4 py-2">
              <div className="mb-2 flex items-center gap-2 text-xs text-zinc-400">
                <span>筛选：</span>
                {editorCategories.map((cat) => (
                  <button
                    key={cat}
                    onClick={() => setEditorCategory(cat)}
                    className={`rounded px-2 py-1 transition-colors ${editorCategory === cat ? "bg-amber-500 text-zinc-950" : "bg-zinc-800 text-zinc-100 hover:bg-zinc-700"}`}
                  >
                    {cat}
                  </button>
                ))}
              </div>
              <div className="flex gap-2 overflow-x-auto pb-1">
                {editorFilteredBlocks.map((blk) => (
                  <button
                    key={blk.id}
                    onClick={() => setEditorSelectedTile((prev) => (prev === blk.id ? null : blk.id))}
                    className={`flex min-w-[80px] flex-col items-center gap-1 rounded-md px-3 py-2 text-xs transition-colors ${editorSelectedTile === blk.id ? "bg-amber-500 text-zinc-950" : "bg-zinc-800 text-zinc-100 hover:bg-zinc-700"}`}
                  >
                    <div className="h-6 w-6 overflow-hidden rounded-sm border border-zinc-600">
                      {renderEditorTile(blk.id)}
                    </div>
                    {blk.name}
                  </button>
                ))}
              </div>
            </div>

            {/* Map code textarea */}
            <Textarea
              value={editorCodeInput}
              onChange={(e) => setEditorCodeInput(e.target.value)}
              placeholder="地图码（导出后显示于此，也可粘贴地图码后点导入）"
              className="h-20 w-full rounded-none border-0 border-t border-zinc-800 bg-zinc-900 text-xs text-zinc-100 ring-0 placeholder:text-zinc-500 focus-visible:ring-0"
            />
          </div>
        )}
        {role !== "menu" && (
          <>
            <div className="flex flex-wrap items-center gap-2 text-sm text-zinc-200">
              <span className="font-semibold text-zinc-100">击杀排行榜:</span>
              {leaderboard.map((p, idx) => (
                <div key={p.id} className={p.id === myPlayerId ? "text-amber-300" : "text-zinc-200"}>
                  #{idx + 1} {p.name}(P{p.id}) {p.score}
                </div>
              ))}
            </div>

            <div ref={arenaRef} className="relative h-[560px] w-full overflow-hidden rounded-md border border-zinc-800 bg-zinc-900">
              <div className="absolute inset-0 bg-[linear-gradient(to_bottom,rgba(14,22,40,0.8),rgba(10,10,10,0.6))]" />

              <div
                className="absolute left-0 top-0 will-change-transform"
                style={{
                  width: `${currentMap.width}px`,
                  height: `${Math.max(ARENA_HEIGHT, mapVerticalBounds(currentMap).bottom + 80)}px`,
                  transform: `translate3d(${-viewX}px, ${-viewY}px, 0)`,
                }}
              >
                {currentMap.wallLeft && <div className="absolute left-0 top-0 h-full w-1 bg-cyan-300/70" />}
                {currentMap.wallRight && (
                  <div className="absolute top-0 h-full w-1 bg-cyan-300/70" style={{ left: currentMap.width - 1 }} />
                )}
                {currentMap.platforms.map((p, idx) => (
                  <div key={idx} className="absolute bg-zinc-700" style={{ left: p.x, top: p.y, width: p.w, height: p.h }} />
                ))}
                {(currentMap.spikes ?? []).map((sp, idx) => (
                  <div
                    key={`sp-${idx}`}
                    className="absolute bg-red-500"
                    style={{
                      left: sp.x,
                      top: sp.y,
                      width: sp.size,
                      height: sp.size,
                      clipPath:
                        sp.dir === "up"
                          ? "polygon(0% 100%,100% 100%,50% 0%)"
                          : sp.dir === "down"
                            ? "polygon(0% 0%,100% 0%,50% 100%)"
                            : sp.dir === "left"
                              ? "polygon(0% 0%,0% 100%,100% 50%)"
                              : "polygon(100% 0%,100% 100%,0% 50%)",
                    }}
                  />
                ))}

                {worldPlayers.map((pl) => (
                  <div key={pl.id}>
                    {(() => {
                      const visual = visualById.get(pl.id);
                      const px = visual?.x ?? pl.x;
                      const py = visual?.y ?? pl.y;
                      return renderPlayerBody(pl, px, py);
                    })()}
                  </div>
                ))}
              </div>
              {localSelf && (() => {
                const visual = visualById.get(localSelf.id);
                const worldX = visual?.x ?? localSelf.x;
                const worldY = visual?.y ?? localSelf.y;
                const screenX = worldX - viewX;
                const screenY = worldY - viewY;
                return <div className="absolute left-0 top-0 h-full w-full">{renderPlayerBody(localSelf, screenX, screenY)}</div>;
              })()}
              {activeGame.matchEnded && (
                <div className="absolute inset-0 flex items-center justify-center bg-black/55 text-center">
                  <div className="space-y-2">
                    <div className="text-3xl font-bold text-amber-300">{winner ? `${winner.name} 获胜` : "对局结束"}</div>
                    <div className="text-sm text-zinc-200">已达到 {SCORE_TO_WIN} 击杀</div>
                    {role === "host" ? (
                      <div className="text-sm text-zinc-300">房主可在上方选择地图后重新开始</div>
                    ) : (
                      <div className="text-sm text-zinc-300">等待房主选择地图并开新局</div>
                    )}
                  </div>
                </div>
              )}
            </div>

            <div className="text-sm text-zinc-400">掉出地图或碰到尖刺会重生，被你在 4 秒内击中过的玩家死亡会计入你的击杀。</div>
          </>
        )}
      </div>

      <footer className="mt-auto border-t border-zinc-800 bg-zinc-950/95 px-4 py-3 text-center text-xs text-zinc-500 backdrop-blur">
        多人互坑乱斗 · 基于 Next.js 16 + peerjs (WebRTC P2P) · 房主权威 60Hz 模拟 + 客户端插值 · 操作 A/D/W/J/K/L
      </footer>
    </div>
  );
}
