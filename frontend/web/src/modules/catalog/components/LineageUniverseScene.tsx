import {
  AimOutlined,
  DragOutlined,
  MinusOutlined,
  PlusOutlined,
  ReloadOutlined,
  RetweetOutlined,
} from '@ant-design/icons';
import type { LineageEdge, LineageNode } from '@shared/api/generated';
import { Button, Segmented, Space, Tooltip } from 'antd';
import { useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { ruAssetLabel } from '../ruLabels';
import LineageUniverseHud, { type LineageUniverseHudHandle } from './LineageUniverseHud';
import { STAGE_ORDER, TYPE_ACCENT, buildFlowEdges } from './lineageFlow';
import './lineageUniverse.css';
import { schemaGroups, schemaPatches } from './schemaNebulae';

export type UniverseOrigin = { x: number; y: number; z: number };

export type UniverseSceneControls = {
  zoomIn: () => void;
  zoomOut: () => void;
  resetView: () => void;
  nudge: (dx: number, dy: number) => void;
  flyTo: (assetId: string) => void;
  flyToLetter: (letter: string) => void;
};

type Props = {
  nodes: LineageNode[];
  edges: LineageEdge[];
  selectedAssetId?: string;
  /** Roots catalogue: open a source chain. Asset chain: open the Lineage page. */
  mode: 'roots' | 'chain';
  /** World point of the clicked ring node — animates chain unfold from here. */
  enterOrigin?: UniverseOrigin | null;
  /** Highlight this asset from the results list (no camera move). */
  focusAssetId?: string | null;
  /** Optional handle for search rail / letter chips. */
  sceneApiRef?: MutableRefObject<UniverseSceneControls | null>;
  onSelect?: (assetId: string, origin?: UniverseOrigin) => void;
  /** Clear search / selection in the page chrome (Reset). */
  onReset?: () => void;
  /** Active kind filter from the page (badge highlight). */
  kindFilter?: string | null;
  /** Click kind badge → filter catalogue by that kind (toggle). */
  onFilterKind?: (kind: string) => void;
  /**
   * Roots idle: stable ids currently in the front observation cone
   * (debounced / hysteresis — safe for a React list without flicker).
   */
  onFrontParade?: (assetIds: string[]) => void;
};

type DragTool = 'orbit' | 'pan';

type SceneControls = UniverseSceneControls;

type SectionGuide = {
  label: string;
  x: number;
  y: number;
  z: number;
  /** Island core (fly-to target); badge may sit outward. */
  coreX: number;
  coreZ: number;
  count?: number;
};

type GuideHit = {
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
  z: number;
};

const letterBucket = (name: string): string => {
  const ch = (name || '?').trim().charAt(0).toLocaleUpperCase('en-US');
  if (ch >= 'A' && ch <= 'Z') {
    return ch;
  }
  return '#';
};

/**
 * Prototype of future data_source_items.kind
 * (e.g. «Котировки», «Внутренний рынок», «Экспорт», «Производство»).
 * Missing → single «Прочее» island.
 */
const kindBucket = (node: LineageNode): string => {
  const raw = node.kind?.trim();
  return raw ? raw.toLocaleLowerCase('ru-RU') : 'прочее';
};

type DownstreamStats = {
  extraction: number;
  process: number;
  table: number;
  view: number;
};

const statsFromNode = (node: LineageNode): DownstreamStats | null => {
  if (
    node.extraction_source_count == null &&
    node.process_count == null &&
    node.table_count == null &&
    node.view_count == null
  ) {
    return null;
  }
  return {
    extraction: node.extraction_source_count ?? 0,
    process: node.process_count ?? 0,
    table: node.table_count ?? 0,
    view: node.view_count ?? 0,
  };
};

/** Soft mass for log sizing — extractions weigh most. */
const statsMass = (stats: DownstreamStats | null | undefined) => {
  if (!stats) {
    return 0;
  }
  return stats.extraction + stats.process * 0.5 + stats.table * 0.25 + stats.view * 0.25;
};

/** log1p boost capped so giants stay readable next to small sources. */
const logSizeBoost = (mass: number, maxBoost = 14) =>
  Math.min(maxBoost, 4.2 * Math.log1p(Math.max(0, mass)));

const formatStatsLine = (stats: DownstreamStats | null | undefined) => {
  if (!stats) {
    return '';
  }
  const bits: string[] = [];
  if (stats.extraction) {
    bits.push(`Источники: ${stats.extraction}`);
  }
  if (stats.process) {
    bits.push(`Процессы: ${stats.process}`);
  }
  if (stats.table) {
    bits.push(`Таблицы: ${stats.table}`);
  }
  if (stats.view) {
    bits.push(`Представления: ${stats.view}`);
  }
  return bits.length ? bits.join(' · ') : 'нет потребителей';
};

type Body = {
  id: string;
  label: string;
  type: string;
  color: string;
  unresolved?: boolean;
  hubId: string | null;
  shell: number;
  /** VIEW/TABLE fed by 2+ DATA_SOURCE hubs. */
  bridgeHubIds?: string[];
  stats?: DownstreamStats | null;
  /** Roots ring: base polar angle / radius for slow spin. */
  ringAngle?: number;
  ringRadius?: number;
  /** Chain enter morph start pose. */
  fromX?: number;
  fromY?: number;
  fromZ?: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  r: number;
  homeX: number;
  homeY: number;
  homeZ: number;
};

const EXIT_MS = 720;
const ENTER_MS = 1100;
/** Resume auto-spin this long after the last Move (pan/nudge). */
const ROOTS_SPIN_RESUME_MS = 10_000;
const ROOTS_VIEW_YAW = 0.72;
const ROOTS_VIEW_PITCH = 0.82;
/** Shift cloud left — right side has the names filter overlay. */
const ROOTS_UI_RIGHT_PAD_PX = 168;
/** Slight screen lift (panY down-positive → negative = higher). */
const ROOTS_UI_NUDGE_UP_PX = 54;

const clamp01 = (value: number) => Math.max(0, Math.min(1, value));
const easeOutCubic = (t: number) => 1 - (1 - clamp01(t)) ** 3;
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

type Link = {
  id: string;
  source: string;
  target: string;
  label: string;
  relationshipType?: string;
};

/** Schema panorama: a framed grid of one relation kind inside one schema row. */
type CompactRegion = {
  name: string;
  type: string;
  count: number;
  x: number;
  z: number;
  w: number;
  h: number;
  color: string;
  primary: boolean;
};

type ScreenHit = {
  id: string;
  x: number;
  y: number;
  r: number;
  glyph: number;
  z: number;
  shell: number;
};
type LabelHit = {
  id: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
  z: number;
  shell: number;
};

/**
 * Flat steel glyphs: object kind is encoded by shape (box / diamond / disc),
 * not by glow. Screen-facing, so the meaning survives camera orbit.
 * Shared by the scene and legend.
 */
const drawAssetGlyph = (
  ctx: CanvasRenderingContext2D,
  type: string,
  color: string,
  x: number,
  y: number,
  radius: number,
  active = false,
  unresolved = false
) => {
  ctx.save();
  ctx.translate(x, y);
  const z = Math.max(2, radius);
  const w = type === 'SCHEMA' ? z * 2.15 : z * 1.6;
  const h = type === 'SCHEMA' ? z * 1.3 : z * 1.23;
  const round = (rx: number, ry: number, rw: number, rh: number, rad: number) => {
    ctx.beginPath();
    ctx.roundRect(rx, ry, rw, rh, Math.min(rad, rw / 2, rh / 2));
  };
  ctx.lineWidth = active ? 1.6 : Math.max(0.7, Math.min(1, z / 8));
  ctx.strokeStyle = active ? '#245b9b' : color;
  ctx.fillStyle = active ? '#245b9b' : type === 'VIEW' ? '#c2d5ea' : color;
  if (type === 'MATERIALIZED_VIEW') {
    // Stacked pair of frames: a stored copy behind the view.
    round(-w / 2 + 1.8, -h / 2 - 2, w, h, 2);
    ctx.fillStyle = '#d7e3f0';
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = active ? '#245b9b' : '#91a9c4';
  }
  if (type === 'PROCESS' || type === 'EXTRACTION_SOURCE') {
    ctx.beginPath();
    ctx.moveTo(0, -z * 0.8);
    ctx.lineTo(z * 0.8, 0);
    ctx.lineTo(0, z * 0.8);
    ctx.lineTo(-z * 0.8, 0);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  } else if (type === 'DATA_SOURCE' || type === 'STORAGE_LOCATION') {
    ctx.beginPath();
    ctx.arc(0, 0, z * 0.68, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  } else {
    round(-w / 2, -h / 2, w, h, Math.max(1, z * 0.16));
    ctx.fill();
    ctx.stroke();
    if (type === 'SCHEMA' && z > 9) {
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.2;
      for (let j = 0; j < 2; j += 1) {
        for (let l = 0; l < 3; l += 1) {
          ctx.beginPath();
          ctx.roundRect(-w * 0.33 + l * w * 0.25, -h * 0.27 + j * h * 0.34, w * 0.15, h * 0.18, 1);
          ctx.stroke();
        }
      }
    }
  }
  if (active) {
    ctx.strokeStyle = '#245b9b';
    ctx.lineWidth = 1.3;
    round(-w / 2 - 4, -h / 2 - 4, w + 8, h + 8, 4);
    ctx.stroke();
  }
  if (unresolved) {
    ctx.fillStyle = '#a16207';
    ctx.font = 'bold 12px system-ui';
    ctx.fillText('?', w / 2, -h / 2);
  }
  ctx.restore();
};

const FOCAL = 820;
/** Stronger perspective on roots turntable — front islands read closer. */
const FOCAL_ROOTS = 640;
const DRAG = 0.88;
const HOME_PULL = 0.055;
const CHARGE = 1100;
/** Same cyan as KIND chip border — tint for the active kind spiral. */
/** World X columns: DATA_SOURCE → … → TABLE → VIEW → MAT_VIEW (left → right). */
const FLOW_STAGE_X = [-720, -480, -240, 0, 280, 540, 800] as const;
const FLOW_STAGE_LABELS = [
  'SOURCE',
  'EXTRACT',
  'STORAGE',
  'PROCESS',
  'TABLE',
  'VIEW',
  'MAT_VIEW',
] as const;
const NODE_GAP_Z = 78;
const LANE_PAD_Z = 120;
/** Screen chrome + long labels so chain nodes stay inside the canvas. */
const CHAIN_PAD_L = 150;
const CHAIN_PAD_R = 190;
const CHAIN_PAD_T = 156;
const CHAIN_PAD_B = 128;
const LAST_STAGE = FLOW_STAGE_X.length - 1;

const clamp = (value: number, min: number, max: number) =>
  Math.max(min, Math.min(max, value));

const shellForType = (type: string): number => {
  if (type === 'DATA_SOURCE' || type === 'SCHEMA') return 0;
  if (type === 'EXTRACTION_SOURCE') return 1;
  if (type === 'STORAGE_LOCATION') return 2;
  if (type === 'PROCESS') return 3;
  if (type === 'TABLE') return 4;
  if (type === 'VIEW') return 5;
  if (type === 'MATERIALIZED_VIEW') return 6;
  return 4;
};

const nearestHub = (
  startId: string,
  hubs: Set<string>,
  adj: Map<string, string[]>
): string | null => {
  const all = collectHubs(startId, hubs, adj);
  return all[0] ?? null;
};

/** All DATA_SOURCE hubs reachable from a node (for multi-source bridges). */
const collectHubs = (
  startId: string,
  hubs: Set<string>,
  adj: Map<string, string[]>
): string[] => {
  if (hubs.has(startId)) {
    return [startId];
  }
  const found: string[] = [];
  const queue = [startId];
  const seen = new Set([startId]);
  while (queue.length) {
    const id = queue.shift();
    if (!id) {
      continue;
    }
    for (const next of adj.get(id) ?? []) {
      if (seen.has(next)) {
        continue;
      }
      seen.add(next);
      if (hubs.has(next)) {
        found.push(next);
        continue;
      }
      queue.push(next);
    }
  }
  return found.sort();
};

const LineageUniverseScene = ({
  nodes,
  edges,
  selectedAssetId,
  mode,
  enterOrigin = null,
  focusAssetId = null,
  sceneApiRef,
  onSelect,
  onReset,
  kindFilter = null,
  onFilterKind,
  onFrontParade,
}: Props) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const overlayRef = useRef<LineageUniverseHudHandle>(null);
  const toolRef = useRef<DragTool>('orbit');
  const controlsRef = useRef<SceneControls>({
    zoomIn: () => undefined,
    zoomOut: () => undefined,
    resetView: () => undefined,
    nudge: () => undefined,
    flyTo: () => undefined,
    flyToLetter: () => undefined,
  });
  /** List hover/keyboard highlight — visual only; camera moves via flyTo / flyToLetter. */
  const highlightRef = useRef<string | null>(null);
  highlightRef.current = focusAssetId ?? null;
  const kindFilterRef = useRef<string | null>(kindFilter);
  kindFilterRef.current = kindFilter;
  const onFrontParadeRef = useRef(onFrontParade);
  onFrontParadeRef.current = onFrontParade;
  const [tool, setTool] = useState<DragTool>('orbit');
  toolRef.current = tool;
  const schemas = useMemo(() => mode === 'chain' ? schemaGroups(nodes) : [], [nodes, mode]);
  const [schemasEnabled, setSchemasEnabled] = useState(false);
  const [pinnedSchema, setPinnedSchema] = useState<string | null>(null);
  const [hoveredSchema, setHoveredSchema] = useState<string | null>(null);
  const [focusedSchema, setFocusedSchema] = useState<string | null>(null);
  const schemaRef = useRef({ enabled: false, active: null as string | null });
  schemaRef.current = { enabled: mode === 'chain' && schemasEnabled,
    active: focusedSchema ?? hoveredSchema ?? pinnedSchema };

  useEffect(() => {
    setSchemasEnabled(false);
    setPinnedSchema(null);
    setHoveredSchema(null);
    setFocusedSchema(null);
  }, [selectedAssetId, mode]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const overlay = overlayRef.current;
    if (!canvas || !overlay) {
      return;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return;
    }

    const flow = edges.length ? buildFlowEdges(nodes, edges) : [];
    const links: Link[] = flow.map((edge) => ({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      label: edge.label,
      relationshipType: edge.relationshipType,
    }));
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const adj = new Map<string, string[]>();
    for (const link of links) {
      const left = adj.get(link.source) ?? [];
      left.push(link.target);
      adj.set(link.source, left);
      const right = adj.get(link.target) ?? [];
      right.push(link.source);
      adj.set(link.target, right);
    }

    const byHubName = (a: LineageNode, b: LineageNode) =>
      a.display_name.localeCompare(b.display_name) || a.id.localeCompare(b.id);
    const dataHubs = nodes.filter((node) => node.asset_type === 'DATA_SOURCE').sort(byHubName);
    const hubs = dataHubs.length
      ? dataHubs
      : nodes.filter((node) => node.asset_type === 'SCHEMA').sort(byHubName);
    const hubIds = new Set(hubs.map((node) => node.id));
    if (!hubIds.size) {
      for (const node of nodes) {
        if (node.asset_type === 'EXTRACTION_SOURCE') {
          hubIds.add(node.id);
        }
      }
    }
    const hubList = hubs.length
      ? hubs.map((node) => node.id)
      : [...hubIds].sort((a, b) => {
          const left = byId.get(a)?.display_name ?? a;
          const right = byId.get(b)?.display_name ?? b;
          return left.localeCompare(right) || a.localeCompare(b);
        });

    const bridgeOf = new Map<string, string[]>();
    const members = new Map<string, string[]>();
    for (const hub of hubList) {
      members.set(hub, []);
    }
    const orphanIds: string[] = [];
    for (const node of nodes) {
      if (hubIds.has(node.id)) {
        continue;
      }
      const reached = collectHubs(node.id, hubIds, adj);
      if (reached.length >= 2 && shellForType(node.asset_type) >= 4) {
        bridgeOf.set(node.id, reached);
        continue;
      }
      const hub = reached[0] ?? nearestHub(node.id, hubIds, adj);
      if (hub) {
        members.get(hub)?.push(node.id);
      } else {
        orphanIds.push(node.id);
      }
    }

    const hubLane = new Map<string, { z: number; half: number }>();
    const bodies: Body[] = [];
    const placeAt = (
      node: LineageNode,
      shell: number,
      hubId: string | null,
      x: number,
      y: number,
      z: number,
      bridgeHubIds?: string[],
      ring?: { angle: number; radius: number },
      statsOverride?: DownstreamStats | null
    ) => {
      const stats = statsOverride ?? statsFromNode(node);
      const base =
        shell === 0
          ? 22
          : shell === 1
            ? 16
            : shell >= 4
              ? 14
              : node.asset_type === 'PROCESS'
                ? 15
                : 13;
      // Nuclei (shell 0): log-scale by downstream mass; other shells stay fixed.
      const size = shell === 0 ? base + logSizeBoost(statsMass(stats)) : base;
      bodies.push({
        id: node.id,
        label: node.display_name,
        type: node.asset_type,
        color: node.unresolved
          ? '#ff4d4f'
          : bridgeHubIds?.length
            ? '#fbbf24'
            : TYPE_ACCENT[node.asset_type] || '#8c8c8c',
        unresolved: node.unresolved,
        hubId,
        shell,
        bridgeHubIds,
        stats,
        ringAngle: ring?.angle,
        ringRadius: ring?.radius,
        x,
        y,
        z,
        homeX: x,
        homeY: y,
        homeZ: z,
        vx: 0,
        vy: 0,
        vz: 0,
        r: node.id === selectedAssetId ? size + 4 : size + (bridgeHubIds?.length ? 3 : 0),
      });
    };

    const sectionGuides: SectionGuide[] = [];

    if (mode === 'roots') {
      // Kind islands: group by LineageNode.kind (prototype of data_source_items.kind).
      // Each island is a small Vogel spiral; islands sit on a ring by kind order.
      const catalogue = [
        ...hubList.map((id) => byId.get(id)).filter((node): node is LineageNode => Boolean(node)),
        ...orphanIds
          .map((id) => byId.get(id))
          .filter((node): node is LineageNode => Boolean(node)),
      ];
      const byKind = new Map<string, LineageNode[]>();
      for (const node of catalogue) {
        const key = kindBucket(node);
        const list = byKind.get(key) ?? [];
        list.push(node);
        byKind.set(key, list);
      }
      const kindKeys = [...byKind.keys()].sort((a, b) => {
        if (a === 'прочее') return 1;
        if (b === 'прочее') return -1;
        return a.localeCompare(b, 'ru');
      });
      const kindDisplay = new Map<string, string>();
      for (const key of kindKeys) {
        const group = byKind.get(key) ?? [];
        group.sort(
          (a, b) =>
            a.display_name.localeCompare(b.display_name, 'ru') ||
            a.id.localeCompare(b.id)
        );
        const labeled = group.find((node) => node.kind?.trim())?.kind?.trim();
        kindDisplay.set(key, labeled || (key === 'прочее' ? 'Прочее' : key));
      }
      const islandCount = Math.max(1, kindKeys.length);
      const maxIslandSize = Math.max(
        1,
        ...kindKeys.map((key) => byKind.get(key)?.length ?? 0)
      );
      const hasTypedKinds = catalogue.some((node) => Boolean(node.kind?.trim()));
      // Multi-island archipelago vs one focused kind spiral (filter / no kinds).
      const soloIsland = islandCount === 1;
      const archipelagoPacking =
        maxIslandSize <= 20 ? 92 : maxIslandSize <= 50 ? 78 : 66;
      const goldenAngle = Math.PI * (3 - Math.sqrt(5));
      const islandOrbit = soloIsland
        ? 0
        : 300 +
          Math.sqrt(maxIslandSize) * archipelagoPacking * 1.2 +
          Math.max(0, islandCount - 4) * 56;
      kindKeys.forEach((key, kindIndex) => {
        const group = byKind.get(key) ?? [];
        const n = Math.max(1, group.length);
        // Solo: expand packing so the subgroup fills free stage space.
        const targetExtent = soloIsland
          ? n <= 6
            ? 320
            : n <= 15
              ? 480
              : n <= 30
                ? 620
                : n <= 55
                  ? 760
                  : 900
          : archipelagoPacking * Math.sqrt(n + 0.35);
        const packing = soloIsland
          ? Math.max(56, targetExtent / Math.sqrt(n + 0.35))
          : archipelagoPacking;
        const angle =
          soloIsland
            ? 0
            : (kindIndex / islandCount) * Math.PI * 2 - Math.PI / 2;
        const cx = Math.cos(angle) * islandOrbit;
        const cz = Math.sin(angle) * islandOrbit;
        const islandExtent = packing * Math.sqrt(n + 0.35);
        // A bit further outside the rim so chips don't sit on cores.
        const rimPad = soloIsland ? 120 : 140;
        const outward =
          islandOrbit > 1 ? 1 + (islandExtent + rimPad) / islandOrbit : 1.18;
        // KIND chips only when at least one node carries a real kind.
        if (hasTypedKinds) {
          sectionGuides.push({
            label: kindDisplay.get(key) ?? key,
            x: soloIsland ? 0 : cx * outward,
            y: soloIsland ? islandExtent * 0.06 + 22 : 14,
            z: soloIsland ? -islandExtent - rimPad : cz * outward,
            coreX: cx,
            coreZ: cz,
            count: group.length,
          });
        }
        group.forEach((node, index) => {
          const radius = packing * Math.sqrt(index + 0.35);
          const theta = index * goldenAngle;
          const x = cx + Math.cos(theta) * radius;
          const z = cz + Math.sin(theta) * radius;
          const y = Math.sin(index * 1.7 + kindIndex) * (soloIsland ? 14 : 10);
          const isHub = hubIds.has(node.id);
          placeAt(
            node,
            isHub ? 0 : shellForType(node.asset_type),
            isHub ? node.id : null,
            x,
            y,
            z
          );
        });
      });
      // Recenter archipelago on bbox middle so spin/camera share one axis.
      if (bodies.length) {
        let minX = Infinity;
        let maxX = -Infinity;
        let minZ = Infinity;
        let maxZ = -Infinity;
        for (const body of bodies) {
          minX = Math.min(minX, body.homeX);
          maxX = Math.max(maxX, body.homeX);
          minZ = Math.min(minZ, body.homeZ);
          maxZ = Math.max(maxZ, body.homeZ);
        }
        const midX = (minX + maxX) / 2;
        const midZ = (minZ + maxZ) / 2;
        if (Math.abs(midX) > 0.5 || Math.abs(midZ) > 0.5) {
          for (const body of bodies) {
            body.homeX -= midX;
            body.homeZ -= midZ;
            body.x -= midX;
            body.z -= midZ;
          }
          for (const guide of sectionGuides) {
            guide.x -= midX;
            guide.z -= midZ;
            guide.coreX -= midX;
            guide.coreZ -= midZ;
          }
        }
      }
    } else {
      // Chain: per-hub lanes on Z, stages advance on X (left → right).
      const laneHeights = hubList.map((hub) => {
        const group = members.get(hub) ?? [];
        const counts = new Map<number, number>();
        for (const id of group) {
          const node = byId.get(id);
          if (!node) {
            continue;
          }
          const shell = shellForType(node.asset_type);
          counts.set(shell, (counts.get(shell) ?? 0) + 1);
        }
        const maxStack = Math.max(1, ...counts.values(), 1);
        return Math.max(NODE_GAP_Z + LANE_PAD_Z, (maxStack - 1) * NODE_GAP_Z + LANE_PAD_Z);
      });
      let zCursor = 0;
      hubList.forEach((id, index) => {
        const height = laneHeights[index] ?? LANE_PAD_Z;
        hubLane.set(id, { z: zCursor + height / 2, half: height / 2 });
        zCursor += height;
      });
      const zMid = zCursor / 2;
      for (const lane of hubLane.values()) {
        lane.z -= zMid;
      }

      hubList.forEach((id) => {
        const node = byId.get(id);
        const lane = hubLane.get(id);
        if (!node || !lane) {
          return;
        }
        // Lane "hub" is a layout root, not always DATA_SOURCE — when search
        // drops sources, EXTRACTION_SOURCE may be promoted. Keep stage by type.
        const shell = shellForType(node.asset_type);
        const memberStats: DownstreamStats = {
          extraction: 0,
          process: 0,
          table: 0,
          view: 0,
        };
        for (const memberId of members.get(id) ?? []) {
          const member = byId.get(memberId);
          if (!member) {
            continue;
          }
          if (member.asset_type === 'EXTRACTION_SOURCE') {
            memberStats.extraction += 1;
          } else if (member.asset_type === 'PROCESS') {
            memberStats.process += 1;
          } else if (member.asset_type === 'TABLE') {
            memberStats.table += 1;
          } else if (member.asset_type === 'VIEW' || member.asset_type === 'MATERIALIZED_VIEW') {
            memberStats.view += 1;
          }
        }
        placeAt(
          node,
          shell,
          id,
          FLOW_STAGE_X[shell] ?? FLOW_STAGE_X[0],
          0,
          lane.z,
          undefined,
          undefined,
          memberStats
        );
      });

      for (const hub of hubList) {
        const lane = hubLane.get(hub);
        if (!lane) {
          continue;
        }
        const group = (members.get(hub) ?? [])
          .map((id) => byId.get(id))
          .filter((node): node is LineageNode => Boolean(node))
          .sort((a, b) => {
            const shellDiff = shellForType(a.asset_type) - shellForType(b.asset_type);
            if (shellDiff !== 0) {
              return shellDiff;
            }
            return a.display_name.localeCompare(b.display_name);
          });
        const byShell = new Map<number, LineageNode[]>();
        for (const node of group) {
          const shell = shellForType(node.asset_type);
          const list = byShell.get(shell) ?? [];
          list.push(node);
          byShell.set(shell, list);
        }
        for (const [shell, list] of byShell) {
          list.forEach((node, index) => {
            const offset = (index - (list.length - 1) / 2) * NODE_GAP_Z;
            const y = ((index % 3) - 1) * 8;
            placeAt(
              node,
              shell,
              hub,
              FLOW_STAGE_X[shell] ?? FLOW_STAGE_X[LAST_STAGE],
              y,
              lane.z + offset
            );
          });
        }
      }

      if (orphanIds.length) {
        const byShell = new Map<number, string[]>();
        for (const id of orphanIds) {
          const node = byId.get(id);
          if (!node) {
            continue;
          }
          const shell = shellForType(node.asset_type);
          const list = byShell.get(shell) ?? [];
          list.push(id);
          byShell.set(shell, list);
        }
        const orphanBaseZ =
          (hubList.length
            ? Math.max(...[...hubLane.values()].map((lane) => lane.z + lane.half))
            : 0) + LANE_PAD_Z;
        for (const [shell, ids] of byShell) {
          ids.forEach((id, index) => {
            const node = byId.get(id);
            if (!node) {
              return;
            }
            placeAt(
              node,
              shell,
              null,
              FLOW_STAGE_X[shell] ?? FLOW_STAGE_X[LAST_STAGE],
              0,
              orphanBaseZ + index * NODE_GAP_Z
            );
          });
        }
      }

      // Multi-source VIEW/TABLE: own stage column, midway between parent source lanes.
      let bridgeIndex = 0;
      for (const [id, hubs] of bridgeOf) {
        const node = byId.get(id);
        if (!node) {
          continue;
        }
        const shell = shellForType(node.asset_type);
        const zs = hubs
          .map((hub) => hubLane.get(hub)?.z)
          .filter((value): value is number => typeof value === 'number');
        const z =
          zs.length > 0
            ? zs.reduce((sum, value) => sum + value, 0) / zs.length
            : (bridgeIndex - (bridgeOf.size - 1) / 2) * NODE_GAP_Z;
        // Slight X nudge so stacked bridges in the same stage do not overlap.
        const xNudge = ((bridgeIndex % 3) - 1) * 36;
        placeAt(
          node,
          shell,
          null,
          (FLOW_STAGE_X[shell] ?? FLOW_STAGE_X[LAST_STAGE]) + xNudge,
          52,
          z + ((bridgeIndex % 2) * 2 - 1) * 18,
          hubs
        );
        bridgeIndex += 1;
      }
      // Schema flow has no extract/process columns, so tables and views sit in a
      // tight clump on the right. Spread the stages that are actually present.
      const present = [...new Set(bodies.map((body) => body.shell))].sort((a, b) => a - b);
      const relationShells = new Set([0, 4, 5, 6]);
      if (present.length >= 2 && present.every((shell) => relationShells.has(shell))) {
        const left = FLOW_STAGE_X[0];
        const right = FLOW_STAGE_X[LAST_STAGE];
        for (const body of bodies) {
          const index = present.indexOf(body.shell);
          const x = left + ((right - left) * index) / (present.length - 1);
          body.homeX = x;
          body.x = x;
        }
      }
    }

    // Schema panorama: a compact "region" grid per schema and relation kind
    // (tables / views / materialized views as columns), instead of lane flow.
    const compactSchema =
      mode === 'chain' &&
      bodies.some((body) => body.type === 'SCHEMA') &&
      bodies.every((body) => ['SCHEMA', 'TABLE', 'VIEW', 'MATERIALIZED_VIEW'].includes(body.type));
    const compactRegions: CompactRegion[] = [];
    const compactRegionById = new Map<string, CompactRegion>();
    if (compactSchema) {
      const pitch = 84;
      const padding = 48;
      const types = ['TABLE', 'VIEW', 'MATERIALIZED_VIEW'] as const;
      type RelationType = (typeof types)[number];
      type SchemaRow = {
        key: string;
        name: string;
        schema: Body[];
      } & Record<RelationType, Body[]>;
      const groups = new Map<string, SchemaRow>();
      const keyOf = (body: Body) => {
        const node = byId.get(body.id);
        return JSON.stringify([node?.database || '', node?.schema_name || '']);
      };
      for (const body of bodies) {
        const key = keyOf(body);
        if (!groups.has(key)) {
          groups.set(key, {
            key,
            name: byId.get(body.id)?.schema_name || 'Без схемы',
            schema: [],
            TABLE: [],
            VIEW: [],
            MATERIALIZED_VIEW: [],
          });
        }
        const group = groups.get(key)!;
        if (body.type === 'SCHEMA') {
          group.schema.push(body);
        } else {
          group[body.type as RelationType].push(body);
        }
      }
      const rows = [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
      const primaryIndex = rows.findIndex((group) =>
        group.schema.some((body) => body.id === selectedAssetId));
      if (primaryIndex >= 0) {
        const primary = rows.splice(primaryIndex, 1)[0];
        rows.splice(Math.floor(rows.length / 2), 0, primary);
      }
      const shape = (count: number) => {
        const cols = Math.max(1, Math.ceil(Math.sqrt(count * 1.25)));
        const rowCount = Math.max(1, Math.ceil(count / cols));
        return { cols, rows: rowCount, w: cols * pitch + padding * 2, h: rowCount * pitch + padding * 2 };
      };
      const present = types.filter((type) => rows.some((group) => group[type].length));
      const widths = new Map(present.map((type) => [
        type,
        Math.max(...rows.map((group) => (group[type].length ? shape(group[type].length).w : 0))),
      ]));
      let cursor = 260;
      const lanes = new Map<RelationType, number>();
      for (const type of present) {
        lanes.set(type, cursor + (widths.get(type) ?? 0) / 2);
        cursor += (widths.get(type) ?? 0) + 125;
      }
      let zCursor = 0;
      const place = (body: Body, x: number, y: number, z: number) => {
        body.x = body.homeX = x;
        body.y = body.homeY = y;
        body.z = body.homeZ = z;
        body.vx = body.vy = body.vz = 0;
      };
      for (const group of rows) {
        const height = Math.max(
          180,
          ...present.map((type) => (group[type].length ? shape(group[type].length).h : 0)),
        );
        const mid = zCursor + height / 2;
        for (const body of group.schema) {
          place(body, 0, 0, mid);
          body.stats = {
            extraction: 0,
            process: 0,
            table: group.TABLE.length,
            view: group.VIEW.length + group.MATERIALIZED_VIEW.length,
          };
        }
        for (const type of present) {
          const items = group[type];
          if (!items.length) {
            continue;
          }
          items.sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
          const box = shape(items.length);
          const x = lanes.get(type) ?? 0;
          const region: CompactRegion = {
            name: group.name,
            type,
            count: items.length,
            x,
            z: mid,
            w: box.w,
            h: box.h,
            color: TYPE_ACCENT[type],
            primary: group.schema.some((body) => body.id === selectedAssetId),
          };
          compactRegions.push(region);
          items.forEach((body, index) => {
            body.color = body.unresolved ? '#ff4d4f' : TYPE_ACCENT[type];
            compactRegionById.set(body.id, region);
            const row = Math.floor(index / box.cols);
            const col = index % box.cols;
            const rowCount = Math.min(box.cols, items.length - row * box.cols);
            place(body, x + (col - (rowCount - 1) / 2) * pitch, 0, mid + ((box.rows - 1) / 2 - row) * pitch);
          });
        }
        zCursor += height + 130;
      }
      for (const body of bodies) {
        body.z -= zCursor / 2;
        body.homeZ = body.z;
      }
      for (const region of compactRegions) {
        region.z -= zCursor / 2;
      }
    }

    const fieldBounds = (() => {
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const body of bodies) {
        minX = Math.min(minX, body.homeX);
        maxX = Math.max(maxX, body.homeX);
        minY = Math.min(minY, body.homeY);
        maxY = Math.max(maxY, body.homeY);
        minZ = Math.min(minZ, body.homeZ);
        maxZ = Math.max(maxZ, body.homeZ);
      }
      if (!Number.isFinite(minX)) {
        return { minX: -200, maxX: 200, minY: -40, maxY: 40, minZ: -160, maxZ: 160 };
      }
      // Pad so labels and outer shells keep margin inside the frame.
      const padX = Math.max(140, (maxX - minX) * 0.12);
      const padZ = Math.max(120, (maxZ - minZ) * 0.12);
      return {
        minX: minX - padX,
        maxX: maxX + padX,
        minY: minY - 40,
        maxY: maxY + 40,
        minZ: minZ - padZ,
        maxZ: maxZ + padZ,
      };
    })();

    const chainBaseZ = new Map(bodies.map((body) => [body.id, body.homeZ]));
    const bodyMap = new Map(bodies.map((body) => [body.id, body]));
    const schemaContext = mode === 'chain' ? schemaGroups(nodes) : [];
    const nebulae = schemaPatches(schemaContext, bodies);
    const schemaByNode = new Map(schemaContext.flatMap((group) =>
      [...group.ids].map((id) => [id, group.key] as const)));
    // Fixed layout poses — roots cloud spins by rotating these around Y.
    const bodyLayout = new Map(
      bodies.map((body) => [body.id, { x: body.homeX, z: body.homeZ }] as const)
    );
    const guideLayout = sectionGuides.map((guide) => ({
      x: guide.x,
      y: guide.y,
      z: guide.z,
      coreX: guide.coreX,
      coreZ: guide.coreZ,
    }));
    let width = 0;
    let height = 0;
    let dpr = 1;
    let yaw = mode === 'roots' ? ROOTS_VIEW_YAW : 0.02;
    let pitch = mode === 'roots' ? ROOTS_VIEW_PITCH : 0.82;
    let cloudSpin = 0;
    let spinHoldUntil = 0;
    const holdCloudSpin = (ms = ROOTS_SPIN_RESUME_MS) => {
      spinHoldUntil = Math.max(spinHoldUntil, performance.now() + ms);
    };
    let zoom = 0.85;
    let targetZoom = 0.85;
    let lookX = (fieldBounds.minX + fieldBounds.maxX) / 2;
    let lookY = (fieldBounds.minY + fieldBounds.maxY) / 2;
    let lookZ = (fieldBounds.minZ + fieldBounds.maxZ) / 2;
    let targetLookX = lookX;
    let targetLookY = lookY;
    let targetLookZ = lookZ;
    let panX = 0;
    let panY = 0;
    let dragMode: 'rotate' | 'pan' | null = null;
    let pendingDrag: 'rotate' | 'pan' | null = null;
    let moved = false;
    let pointerActive = false;
    let suppressClick = false;
    let downX = 0;
    let downY = 0;
    let downHitId: string | null = null;
    let lastX = 0;
    let lastY = 0;
    const CLICK_SLOP = 10;
    let velYaw = 0;
    let velPitch = 0;
    let hoverId: string | null = null;
    let hoverGuide: string | null = null;
    let spotlightKind: string | null = null;
    /** Front-cone parade → right rail (hysteresis + interval). */
    const paradeHits = new Map<string, number>();
    const paradeMisses = new Map<string, number>();
    /** When an id first joined the stable parade — newest → top of the list. */
    const paradeEnteredAt = new Map<string, number>();
    let paradeStable: string[] = [];
    let paradeKey = '';
    let paradeLastEmit = 0;
    const PARADE_INTERVAL_MS = 520;
    const PARADE_ENTER = 2;
    const PARADE_EXIT = 3;
    const PARADE_MAX = 8;
    let focusId: string | null = selectedAssetId ?? hubList[0] ?? bodies[0]?.id ?? null;
    let pulse = 0;
    let raf = 0;
    let hits: ScreenHit[] = [];
    let labelHits: LabelHit[] = [];
    let guideHits: GuideHit[] = [];
    let userAdjustedView = false;
    let followFocus = false;
    let exitId: string | null = null;
    let exitStarted = 0;
    let exitOrigin: UniverseOrigin | null = null;
    let exitNavigated = false;
    let enterMorph = mode === 'chain' && Boolean(enterOrigin) && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let enterStarted = 0;
    let enterDone = !enterMorph;
    let endLookX = lookX;
    let endLookY = lookY;
    let endLookZ = lookZ;
    let endZoom = zoom;
    let endYaw = yaw;
    let endPitch = pitch;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    if (enterMorph && enterOrigin) {
      const hub =
        bodies.find((body) => body.id === selectedAssetId) ??
        bodies.find((body) => body.shell === 0) ??
        null;
      const hx = hub?.homeX ?? enterOrigin.x;
      const hz = hub?.homeZ ?? enterOrigin.z;
      for (const body of bodies) {
        body.fromX = enterOrigin.x + (body.homeX - hx) * 0.04;
        body.fromY = enterOrigin.y + body.homeY * 0.15;
        body.fromZ = enterOrigin.z + (body.homeZ - hz) * 0.04;
        body.x = body.fromX;
        body.y = body.fromY;
        body.z = body.fromZ;
        body.vx = 0;
        body.vy = 0;
        body.vz = 0;
      }
      lookX = targetLookX = enterOrigin.x;
      lookY = targetLookY = enterOrigin.y;
      lookZ = targetLookZ = enterOrigin.z;
      yaw = -0.28;
      pitch = 0.52;
      zoom = targetZoom = 1.45;
    }

    const recomputeFieldBounds = () => {
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const body of bodies) {
        minX = Math.min(minX, body.homeX);
        maxX = Math.max(maxX, body.homeX);
        minY = Math.min(minY, body.homeY);
        maxY = Math.max(maxY, body.homeY);
        minZ = Math.min(minZ, body.homeZ);
        maxZ = Math.max(maxZ, body.homeZ);
      }
      if (!Number.isFinite(minX)) {
        return;
      }
      const padX = Math.max(120, (maxX - minX) * 0.08);
      const padZ = Math.max(100, (maxZ - minZ) * 0.1);
      fieldBounds.minX = minX - padX;
      fieldBounds.maxX = maxX + padX;
      fieldBounds.minY = minY - 40;
      fieldBounds.maxY = maxY + 40;
      fieldBounds.minZ = minZ - padZ;
      fieldBounds.maxZ = maxZ + padZ;
    };

    // Pivot = bbox center of layout (drawing area). Layout was recentered to ~0.
    const cloudPivot = (() => {
      if (!bodies.length || mode !== 'roots') {
        return { x: 0, z: 0 };
      }
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const pose of bodyLayout.values()) {
        minX = Math.min(minX, pose.x);
        maxX = Math.max(maxX, pose.x);
        minZ = Math.min(minZ, pose.z);
        maxZ = Math.max(maxZ, pose.z);
      }
      if (!Number.isFinite(minX)) {
        return { x: 0, z: 0 };
      }
      return { x: (minX + maxX) / 2, z: (minZ + maxZ) / 2 };
    })();

    const applyCloudSpin = (angle: number) => {
      if (mode !== 'roots') {
        return;
      }
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const px = cloudPivot.x;
      const pz = cloudPivot.z;
      for (const body of bodies) {
        const base = bodyLayout.get(body.id);
        if (!base) {
          continue;
        }
        const lx = base.x - px;
        const lz = base.z - pz;
        const nx = px + lx * cos - lz * sin;
        const nz = pz + lx * sin + lz * cos;
        const dx = nx - body.homeX;
        const dz = nz - body.homeZ;
        body.homeX = nx;
        body.homeZ = nz;
        body.x += dx;
        body.z += dz;
      }
      sectionGuides.forEach((guide, index) => {
        const base = guideLayout[index];
        if (!base) {
          return;
        }
        const lx = base.x - px;
        const lz = base.z - pz;
        guide.x = px + lx * cos - lz * sin;
        guide.z = pz + lx * sin + lz * cos;
        guide.y = base.y;
        const cx = base.coreX - px;
        const cz = base.coreZ - pz;
        guide.coreX = px + cx * cos - cz * sin;
        guide.coreZ = pz + cx * sin + cz * cos;
      });
    };

    const fitScene = (snap = false) => {
      if (!width || !height || !bodies.length) {
        return;
      }
      followFocus = false;
      velYaw = 0;
      velPitch = 0;
      panX = 0;
      panY = 0;

      if (mode === 'roots') {
        // Full galaxy vs focused kind spiral — zoom from content size.
        yaw = ROOTS_VIEW_YAW;
        pitch = ROOTS_VIEW_PITCH;
        applyCloudSpin(cloudSpin);
        recomputeFieldBounds();
        let maxR = 0;
        let hy = 0;
        for (const body of bodies) {
          maxR = Math.max(
            maxR,
            Math.hypot(body.homeX - cloudPivot.x, body.homeZ - cloudPivot.z)
          );
          hy += body.homeY;
        }
        hy /= Math.max(1, bodies.length);
        const solo =
          Boolean(kindFilterRef.current) || sectionGuides.length <= 1;
        const span = solo
          ? Math.max(420, maxR * 2.2 + 140)
          : Math.max(1100, maxR * 2.15 + 420);
        const fill = solo ? 0.86 : 0.68;
        const zoomMin = solo ? 0.38 : 0.28;
        const zoomMax = solo ? 1.55 : 0.78;
        targetZoom = clamp(
          (Math.min(width, height) * fill) / span,
          zoomMin,
          zoomMax
        );
        targetLookX = cloudPivot.x;
        targetLookY = hy;
        targetLookZ = cloudPivot.z;
        panX = -Math.min(ROOTS_UI_RIGHT_PAD_PX, width * 0.18);
        panY = -ROOTS_UI_NUDGE_UP_PX;
        endLookX = targetLookX;
        endLookY = targetLookY;
        endLookZ = targetLookZ;
        endZoom = targetZoom;
        endYaw = yaw;
        endPitch = pitch;
        if (snap) {
          lookX = cloudPivot.x;
          lookY = hy;
          lookZ = cloudPivot.z;
          zoom = targetZoom;
        }
        return;
      }

      if (compactSchema) {
        // Schema panorama: fit the framed regions, nearly top-down.
        yaw = 0;
        pitch = 0.94;
        const pts: Array<[number, number]> = bodies.map((body) => [body.homeX, body.homeZ]);
        for (const region of compactRegions) {
          pts.push(
            [region.x - region.w / 2, region.z - region.h / 2],
            [region.x + region.w / 2, region.z + region.h / 2],
          );
        }
        const xs = pts.map((point) => point[0]);
        const zs = pts.map((point) => point[1]);
        const minX = Math.min(...xs);
        const maxX = Math.max(...xs);
        const minZ = Math.min(...zs);
        const maxZ = Math.max(...zs);
        const fitZoom = clamp(
          Math.min(
            Math.max(120, width - Math.min(420, width * 0.3) - 100) / Math.max(100, maxX - minX + 140),
            (height - 220) / Math.max(100, (maxZ - minZ + 150) * Math.sin(pitch) * 0.92),
          ),
          0.015,
          2.1,
        );
        targetLookX = (minX + maxX) / 2;
        targetLookY = 0;
        targetLookZ = (minZ + maxZ) / 2;
        targetZoom = fitZoom;
        panX = -Math.min(190, width * 0.12);
        panY = 5;
        endLookX = targetLookX;
        endLookY = targetLookY;
        endLookZ = targetLookZ;
        endZoom = fitZoom;
        endYaw = yaw;
        endPitch = pitch;
        if (snap && !enterMorph) {
          lookX = targetLookX;
          lookY = targetLookY;
          lookZ = targetLookZ;
          zoom = fitZoom;
        }
        return;
      }

      // Chain: contain in viewport (labels need side margins). Left-biased, never clip right.
      yaw = 0;
      pitch = 0.7;
      for (const body of bodies) {
        const origin = chainBaseZ.get(body.id);
        if (origin == null) continue;
        body.homeZ = origin;
        body.z = origin;
      }
      const minX = Math.min(...bodies.map((body) => body.homeX));
      const maxX = Math.max(...bodies.map((body) => body.homeX));
      const minZ = Math.min(...bodies.map((body) => body.homeZ));
      const maxZ = Math.max(...bodies.map((body) => body.homeZ));
      const minY = Math.min(...bodies.map((body) => body.homeY));
      const maxY = Math.max(...bodies.map((body) => body.homeY));
      let spanX = Math.max(280, maxX - minX);
      const spanZ = Math.max(180, maxZ - minZ);
      const spanY = Math.max(40, maxY - minY);

      const usableW = Math.max(260, width - CHAIN_PAD_L - CHAIN_PAD_R);
      const usableH = Math.max(200, height - CHAIN_PAD_T - CHAIN_PAD_B);
      // Extra world pad ≈ half a long label at typical zoom.
      const labelPad = Math.max(150, spanX * 0.08);
      let spanXPad = spanX + labelPad * 2;
      const spanZPad = spanZ + 90 + spanY * 0.25;

      let nextZoom = clamp(
        Math.min(usableW / spanXPad, usableH / (spanZPad * 0.92)),
        0.34,
        2.1
      );

      // If height leaves unused width, gently widen stages — but keep a safety margin.
      const widthRoom = usableW / (spanXPad * nextZoom);
      if (widthRoom > 1.04 && widthRoom < 1.35) {
        const scale = Math.min(1.18, widthRoom * 0.92);
        for (const body of bodies) {
          const nextX = minX + (body.homeX - minX) * scale;
          body.homeX = nextX;
          body.x = nextX;
        }
        spanX *= scale;
        spanXPad = spanX + labelPad * 2;
        nextZoom = clamp(
          Math.min(usableW / spanXPad, usableH / (spanZPad * 0.92)),
          0.34,
          2.1
        );
      }

      // If still wider than the screen, compress X to fit.
      if (spanXPad * nextZoom > usableW) {
        const shrink = usableW / (spanXPad * nextZoom);
        for (const body of bodies) {
          const nextX = minX + (body.homeX - minX) * shrink;
          body.homeX = nextX;
          body.x = nextX;
        }
        spanX *= shrink;
        spanXPad = spanX + labelPad * 2;
        nextZoom = clamp(
          Math.min(usableW / spanXPad, usableH / (spanZPad * 0.92)),
          0.34,
          2.1
        );
      }

      const zSpan = Math.max(1, maxZ - minZ);
      const usedH = zSpan * 0.92 * nextZoom;
      const heightRoom = usedH > 0 ? usableH / usedH : 1;
      if (heightRoom > 1.25 && zSpan > 40) {
        const spread = Math.min(3.2, (usableH * 0.82) / usedH);
        const mid = (minZ + maxZ) / 2;
        for (const body of bodies) {
          const origin = chainBaseZ.get(body.id) ?? mid;
          const nextZ = mid + (origin - mid) * spread;
          body.homeZ = nextZ;
          body.z = nextZ;
        }
      }
      recomputeFieldBounds();
      const contentMinX = Math.min(...bodies.map((body) => body.homeX));
      const contentMaxX = Math.max(...bodies.map((body) => body.homeX));
      const cy = (minY + maxY) / 2;
      const cz = (minZ + maxZ) / 2;
      // Left edge of content (+ label pad) at CHAIN_PAD_L.
      let lookAtX = contentMinX - labelPad + (width / 2 - CHAIN_PAD_L) / nextZoom;
      // Guarantee right edge also stays inside after perspective slack.
      const rightWorld = contentMaxX + labelPad;
      const rightScreen = width / 2 + (rightWorld - lookAtX) * nextZoom;
      if (rightScreen > width - CHAIN_PAD_R) {
        const overflow = rightScreen - (width - CHAIN_PAD_R);
        nextZoom = clamp(nextZoom * (1 - overflow / Math.max(width, 1)), 0.32, nextZoom);
        lookAtX = contentMinX - labelPad + (width / 2 - CHAIN_PAD_L) / nextZoom;
        const rightScreen2 = width / 2 + (rightWorld - lookAtX) * nextZoom;
        if (rightScreen2 > width - CHAIN_PAD_R) {
          lookAtX += (rightScreen2 - (width - CHAIN_PAD_R)) / nextZoom;
        }
      }

      targetZoom = nextZoom;
      targetLookX = lookAtX;
      targetLookY = cy;
      targetLookZ = cz;
      endLookX = lookAtX;
      endLookY = cy;
      endLookZ = cz;
      endZoom = nextZoom;
      endYaw = yaw;
      endPitch = pitch;
      if (snap && !enterMorph) {
        lookX = lookAtX;
        lookY = cy;
        lookZ = cz;
        zoom = nextZoom;
      }
    };

    const flyToBody = (id: string | null, closeUp = false) => {
      if (!id) {
        return;
      }
      const body = bodyMap.get(id);
      if (!body) {
        return;
      }
      focusId = id;
      followFocus = true;
      userAdjustedView = true;
      targetLookX = body.x;
      targetLookY = body.y;
      targetLookZ = body.z;
      panX *= 0.2;
      panY *= 0.2;
      if (mode === 'roots' || closeUp) {
        targetZoom = Math.max(targetZoom, closeUp ? 1.35 : 1.05);
      }
    };

    const flyToKind = (label: string) => {
      const key = label.trim().toLocaleLowerCase('ru-RU');
      const guide = sectionGuides.find(
        (item) =>
          item.label === label || item.label.toLocaleLowerCase('ru-RU') === key
      );
      if (!guide) {
        return;
      }
      followFocus = false;
      userAdjustedView = true;
      holdCloudSpin();
      targetLookX = guide.coreX;
      targetLookY = 40;
      targetLookZ = guide.coreZ;
      targetZoom = clamp(
        (Math.min(width, height) * 0.72) /
          Math.max(420, Math.sqrt(guide.count ?? 12) * 95 + 220),
        0.7,
        1.55
      );
      panX = -Math.min(ROOTS_UI_RIGHT_PAD_PX * 0.65, width * 0.1);
      panY = -ROOTS_UI_NUDGE_UP_PX * 0.7;
    };

    const flyToLetter = (letter: string) => {
      const key = letter.trim().toLocaleLowerCase('en-US');
      const guide = sectionGuides.find(
        (item) =>
          item.label === letter ||
          item.label.toLocaleLowerCase('ru-RU') === key ||
          item.label.toLocaleLowerCase('en-US') === key ||
          item.label.toLocaleUpperCase('en-US') === letter.toUpperCase()
      );
      if (guide) {
        flyToKind(guide.label);
        return;
      }
      const first = bodies.find(
        (body) => letterBucket(body.label) === letter.toUpperCase()
      );
      flyToBody(first?.id ?? null, true);
    };

    const project = (x: number, y: number, z: number, focal = FOCAL) => {
      const lx = x - lookX;
      const ly = y - lookY;
      const lz = z - lookZ;
      const cy = Math.cos(yaw);
      const sy = Math.sin(yaw);
      const cp = Math.cos(pitch);
      const sp = Math.sin(pitch);
      const x1 = lx * cy - lz * sy;
      const z1 = lx * sy + lz * cy;
      const y1 = ly * cp - z1 * sp;
      const z2 = ly * sp + z1 * cp;
      const depth = mode === 'chain' ? 1 : focal / (focal + z2 * zoom);
      return {
        x: width / 2 + panX + x1 * depth * zoom,
        y: height / 2 + panY + y1 * depth * zoom * 0.92,
        depth,
        z: z2,
      };
    };

    const projectScene = (x: number, y: number, z: number) =>
      project(x, y, z, mode === 'roots' ? FOCAL_ROOTS : FOCAL);

    const resize = () => {
      const parent = canvas.parentElement;
      if (!parent) {
        return;
      }
      width = parent.clientWidth;
      height = parent.clientHeight;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.max(1, Math.floor(width * dpr));
      canvas.height = Math.max(1, Math.floor(height * dpr));
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (!userAdjustedView) {
        if (enterMorph && !enterDone) {
          fitScene(false);
        } else {
          fitScene(true);
        }
      }
    };

    const stepPhysics = () => {
      for (let i = 0; i < bodies.length; i += 1) {
        const a = bodies[i];
        a.vx += (a.homeX - a.x) * HOME_PULL;
        a.vy += (a.homeY - a.y) * HOME_PULL;
        a.vz += (a.homeZ - a.z) * HOME_PULL;
        for (let j = i + 1; j < bodies.length; j += 1) {
          const b = bodies[j];
          let dx = a.x - b.x;
          let dy = a.y - b.y;
          let dz = a.z - b.z;
          const dist2 = dx * dx + dy * dy + dz * dz + 80;
          const force = CHARGE / dist2;
          const dist = Math.sqrt(dist2);
          dx = (dx / dist) * force;
          dy = (dy / dist) * force;
          dz = (dz / dist) * force;
          a.vx += dx;
          a.vy += dy;
          a.vz += dz;
          b.vx -= dx;
          b.vy -= dy;
          b.vz -= dz;
        }
      }
      for (const body of bodies) {
        body.vx *= DRAG;
        body.vy *= DRAG;
        body.vz *= DRAG;
        body.x += body.vx;
        body.y += body.vy;
        body.z += body.vz;
      }
    };

    const pointerToScene = (clientX: number, clientY: number) => {
      const rect = canvas.getBoundingClientRect();
      return {
        x: ((clientX - rect.left) / Math.max(rect.width, 1)) * width,
        y: ((clientY - rect.top) / Math.max(rect.height, 1)) * height,
      };
    };

    const inCircle = (x: number, y: number, r: number, mx: number, my: number) => {
      const dx = mx - x;
      const dy = my - y;
      return dx * dx + dy * dy <= r * r;
    };
    const closer = (current: { z: number } | null, next: { z: number }) =>
      !current || next.z < current.z;

    const hitTest = (mx: number, my: number): string | null => {
      // Far lanes collapse onto a few pixels. A padded circle of a nearer table
      // used to win that pile, so the small schema never highlighted.
      // Paint order is the rule: schema glyph and its name sit on top.
      let schemaLabel: LabelHit | null = null;
      let otherLabel: LabelHit | null = null;
      for (const label of labelHits) {
        if (mx < label.left || mx > label.right || my < label.top || my > label.bottom) {
          continue;
        }
        if (label.shell === 0) {
          if (closer(schemaLabel, label)) schemaLabel = label;
        } else if (closer(otherLabel, label)) {
          otherLabel = label;
        }
      }
      let schemaGlyph: ScreenHit | null = null;
      let otherGlyph: ScreenHit | null = null;
      let schemaPad: ScreenHit | null = null;
      let otherPad: ScreenHit | null = null;
      for (const hit of hits) {
        const onGlyph = hit.glyph > 0 && inCircle(hit.x, hit.y, hit.glyph, mx, my);
        const onPad = inCircle(hit.x, hit.y, hit.r, mx, my);
        if (hit.shell === 0) {
          if (onGlyph && closer(schemaGlyph, hit)) schemaGlyph = hit;
          if (onPad && closer(schemaPad, hit)) schemaPad = hit;
        } else {
          if (onGlyph && closer(otherGlyph, hit)) otherGlyph = hit;
          if (onPad && closer(otherPad, hit)) otherPad = hit;
        }
      }
      return (
        schemaLabel?.id ??
        schemaGlyph?.id ??
        otherLabel?.id ??
        otherGlyph?.id ??
        schemaPad?.id ??
        otherPad?.id ??
        null
      );
    };

    const hitTestGuide = (mx: number, my: number): string | null => {
      let best: GuideHit | null = null;
      for (const hit of guideHits) {
        if (
          mx >= hit.x - hit.w / 2 &&
          mx <= hit.x + hit.w / 2 &&
          my >= hit.y - hit.h / 2 &&
          my <= hit.y + hit.h / 2
        ) {
          if (!best || hit.z < best.z) {
            best = hit;
          }
        }
      }
      return best?.label ?? null;
    };

    const drawArrow = (x1: number, y1: number, x2: number, y2: number, color: string) => {
      const angle = Math.atan2(y2 - y1, x2 - x1);
      const size = 9;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - size * Math.cos(angle - 0.4), y2 - size * Math.sin(angle - 0.4));
      ctx.lineTo(x2 - size * Math.cos(angle + 0.4), y2 - size * Math.sin(angle + 0.4));
      ctx.closePath();
      ctx.fill();
    };

    const drawLabel = (
      text: string,
      x: number,
      y: number,
      emphasis: boolean,
      opts?: { alpha?: number; fontSize?: number; id?: string; z?: number; shell?: number }
    ) => {
      const alpha = opts?.alpha ?? 1;
      const fontSize = opts?.fontSize ?? (emphasis ? 13 : 12);
      ctx.save();
      ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
      ctx.font = `${emphasis ? 500 : 400} ${fontSize}px Inter, "IBM Plex Sans", "Segoe UI", system-ui, sans-serif`;
      const widthText = ctx.measureText(text).width;
      const padX = 8;
      const boxW = widthText + padX * 2;
      const boxH = Math.max(22, fontSize + 10);
      const left = x - boxW / 2;
      const top = y;
      if (emphasis) {
        ctx.fillStyle = '#ffffff';
        ctx.strokeStyle = '#cfdeef';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(left, top, boxW, boxH, 4);
        ctx.fill();
        ctx.stroke();
      }
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = emphasis ? '#173e71' : '#53677d';
      ctx.fillText(text, x, top + boxH / 2);
      if (opts?.id) {
        labelHits.push({
          id: opts.id,
          left,
          top,
          right: left + boxW,
          bottom: top + boxH,
          z: opts.z ?? 0,
          shell: opts.shell ?? -1,
        });
      }
      ctx.restore();
    };

    // This cache is scoped to one scene model; camera motion alone does not change HUD content.
    let hudGuide: string | null = null;
    let hudGuideActive = false;
    let hudTipId: string | null | undefined;

    const drawFrame = () => {
      const now = performance.now();
      pulse += reduced ? 0 : 0.03;

      const listHighlight = highlightRef.current;

      // Roots → chain exit: zoom into the chosen source, fade the rest, then navigate.
      let exitT = 0;
      if (exitId) {
        exitT = easeOutCubic((now - exitStarted) / EXIT_MS);
        const selected = bodyMap.get(exitId);
        if (selected) {
          targetLookX = selected.x;
          targetLookY = selected.y;
          targetLookZ = selected.z;
          targetZoom = lerp(targetZoom, 1.55, 0.08);
          yaw = lerp(yaw, -0.22, 0.06);
          pitch = lerp(pitch, 0.5, 0.06);
        }
        if (exitT >= 1 && !exitNavigated) {
          exitNavigated = true;
          onSelect?.(exitId, exitOrigin ?? undefined);
        }
      }

      // Chain enter: unfold from ring point into LTR layout.
      let enterT = 1;
      if (enterMorph && !enterDone && enterOrigin) {
        if (!enterStarted) {
          enterStarted = now;
        }
        enterT = easeOutCubic((now - enterStarted) / ENTER_MS);
        for (const body of bodies) {
          const fromX = body.fromX ?? body.homeX;
          const fromY = body.fromY ?? body.homeY;
          const fromZ = body.fromZ ?? body.homeZ;
          body.x = lerp(fromX, body.homeX, enterT);
          body.y = lerp(fromY, body.homeY, enterT);
          body.z = lerp(fromZ, body.homeZ, enterT);
          body.vx = 0;
          body.vy = 0;
          body.vz = 0;
        }
        lookX = lerp(enterOrigin.x, endLookX, enterT);
        lookY = lerp(enterOrigin.y, endLookY, enterT);
        lookZ = lerp(enterOrigin.z, endLookZ, enterT);
        yaw = lerp(-0.28, endYaw, enterT);
        pitch = lerp(0.52, endPitch, enterT);
        zoom = lerp(1.45, endZoom, enterT);
        targetLookX = lookX;
        targetLookY = lookY;
        targetLookZ = lookZ;
        targetZoom = zoom;
        if (enterT >= 1) {
          enterDone = true;
          enterMorph = false;
          fitScene(true);
        }
      } else {
        zoom += (targetZoom - zoom) * 0.08;
        const lookEase = reduced ? 1 : 0.08;
        lookX += (targetLookX - lookX) * lookEase;
        lookY += (targetLookY - lookY) * lookEase;
        lookZ += (targetLookZ - lookZ) * lookEase;
      }

      // Soft-follow only after an explicit fly-to (not the default overview).
      if (followFocus && focusId && !enterMorph && !exitId) {
        const focused = bodyMap.get(focusId);
        if (focused) {
          targetLookX += (focused.x - targetLookX) * 0.12;
          targetLookY += (focused.y - targetLookY) * 0.12;
          targetLookZ += (focused.z - targetLookZ) * 0.12;
        }
      }

      // Steel catalogue keeps the roots cloud still (no turntable).

      // Orbit inertia only in chain view.
      if (!dragMode && !reduced && !hoverId && mode === 'chain' && enterDone) {
        yaw += velYaw;
        pitch += velPitch;
        velYaw *= 0.96;
        velPitch *= 0.96;
        if (Math.abs(velYaw) < 0.00002) {
          velYaw = 0;
        }
        if (Math.abs(velPitch) < 0.00002) {
          velPitch = 0;
        }
      }

      if (!compactSchema && !reduced && enterDone && !exitId) {
        stepPhysics();
      }

      ctx.fillStyle = '#f5f8fc';
      ctx.fillRect(0, 0, width, height);
      ctx.save();
      ctx.fillStyle = '#dbe5ef';
      for (let gx = 16; gx < width; gx += 24) {
        for (let gy = 16; gy < height; gy += 24) {
          ctx.fillRect(gx, gy, 1, 1);
        }
      }
      ctx.restore();

      ctx.save();
      if (mode === 'roots') {
        const ringR =
          bodies.reduce((sum, body) => sum + Math.hypot(body.homeX, body.homeZ), 0) /
            Math.max(1, bodies.length) || 420;
        const samples = 72;
        ctx.beginPath();
        for (let i = 0; i <= samples; i += 1) {
          const angle = (i / samples) * Math.PI * 2;
          const p = projectScene(Math.cos(angle) * ringR, 0, Math.sin(angle) * ringR);
          if (i === 0) {
            ctx.moveTo(p.x, p.y);
          } else {
            ctx.lineTo(p.x, p.y);
          }
        }
        ctx.strokeStyle = 'rgba(88, 122, 150, 0.22)';
        ctx.lineWidth = 1.2;
        ctx.setLineDash([6, 12]);
        ctx.stroke();
      } else if (!compactSchema) {
        const zTop = fieldBounds.minZ;
        const zBottom = fieldBounds.maxZ;
        const stageXs = FLOW_STAGE_X.map((fallback, shell) => {
          const xs = bodies.filter((body) => body.shell === shell).map((body) => body.homeX);
          if (!xs.length) {
            return fallback;
          }
          return xs.reduce((sum, value) => sum + value, 0) / xs.length;
        });
        stageXs.forEach((stageX, index) => {
          if (!bodies.some((body) => body.shell === index)) {
            return;
          }
          const a = projectScene(stageX, 0, zTop);
          const b = projectScene(stageX, 0, zBottom);
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.strokeStyle =
            index === 0 ? 'rgba(88, 122, 150, 0.28)' : 'rgba(148, 163, 184, 0.14)';
          ctx.lineWidth = index === 0 || index === stageXs.length - 1 ? 1.4 : 1;
          ctx.setLineDash(index === 0 ? [] : [5, 10]);
          ctx.stroke();
          const labelAt = projectScene(stageX, 0, zTop - 36);
          ctx.font = '11px Inter, "IBM Plex Sans", "Segoe UI", system-ui, sans-serif';
          ctx.fillStyle = 'rgba(76, 96, 119, 0.7)';
          ctx.textAlign = 'center';
          const column = bodies.filter((body) => body.shell === index);
          const label = index === 0 && column.length && column.every((body) => body.type === 'SCHEMA')
            ? 'SCHEMA'
            : FLOW_STAGE_LABELS[index] ?? '';
          ctx.fillText(ruAssetLabel(label), labelAt.x, labelAt.y);
        });
        const midZ = (fieldBounds.minZ + fieldBounds.maxZ) / 2;
        const flowFrom = projectScene(stageXs[0] ?? FLOW_STAGE_X[0], 0, midZ);
        const flowTo = projectScene(stageXs[LAST_STAGE] ?? FLOW_STAGE_X[LAST_STAGE], 0, midZ);
        ctx.setLineDash([]);
        ctx.strokeStyle = 'rgba(88, 122, 150, 0.22)';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(flowFrom.x, flowFrom.y);
        ctx.lineTo(flowTo.x, flowTo.y);
        ctx.stroke();
        drawArrow(flowFrom.x, flowFrom.y, flowTo.x, flowTo.y, 'rgba(88, 122, 150, 0.55)');
        for (const lane of hubLane.values()) {
          const left = projectScene(fieldBounds.minX, 0, lane.z - lane.half + 8);
          const right = projectScene(fieldBounds.maxX, 0, lane.z - lane.half + 8);
          ctx.beginPath();
          ctx.moveTo(left.x, left.y);
          ctx.lineTo(right.x, right.y);
          ctx.strokeStyle = 'rgba(91, 135, 112, 0.1)';
          ctx.setLineDash([3, 12]);
          ctx.stroke();
        }
      }
      ctx.restore();
      ctx.setLineDash([]);

      // Schema panorama: raised plates, one per schema row and relation kind.
      if (compactSchema && !enterMorph) {
        for (const region of compactRegions) {
          const corners = (
            [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const
          ).map(([sx, sz]) =>
            projectScene(region.x + (sx * region.w) / 2, 0, region.z + (sz * region.h) / 2));
          const bottom = corners
            .slice()
            .sort((left, right) => right.y - left.y)
            .slice(0, 2)
            .sort((left, right) => left.x - right.x);
          const rise = Math.min(4, Math.max(1.4, zoom * 10));
          ctx.beginPath();
          ctx.moveTo(bottom[0].x, bottom[0].y);
          ctx.lineTo(bottom[1].x, bottom[1].y);
          ctx.lineTo(bottom[1].x, bottom[1].y + rise);
          ctx.lineTo(bottom[0].x, bottom[0].y + rise);
          ctx.closePath();
          ctx.fillStyle = region.primary ? '#bacfe8' : '#dce6f1';
          ctx.fill();
          ctx.beginPath();
          corners.forEach((corner, index) =>
            index ? ctx.lineTo(corner.x, corner.y) : ctx.moveTo(corner.x, corner.y));
          ctx.closePath();
          ctx.fillStyle = region.primary ? '#e0ecfa' : '#eef3f9';
          ctx.fill();
          ctx.strokeStyle = region.primary ? '#7b9fca' : '#cedbea';
          ctx.lineWidth = region.primary ? 1.4 : 1;
          ctx.stroke();
          const anchor = projectScene(region.x, 0, region.z + region.h / 2);
          const title = `${region.count} · ${
            region.type === 'TABLE' ? 'таблицы' : region.type === 'VIEW' ? 'представления' : 'мат. представления'
          }`;
          ctx.font = '500 11px Inter, "IBM Plex Sans", "Segoe UI", system-ui, sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'bottom';
          if (region.w * zoom > ctx.measureText(title).width + 5) {
            ctx.fillStyle = '#48617f';
            ctx.fillText(title, anchor.x, anchor.y - 5);
          } else if (region.w * zoom > 20) {
            ctx.fillStyle = '#48617f';
            ctx.fillText(String(region.count), anchor.x, anchor.y - 4);
          }
        }
      }

      // Context only: bounded world-space clouds behind every lineage stroke.
      // No animation, hull, force, synthetic relationship or type recoloring.
      const activeSchema = schemaRef.current.enabled
        ? schemaRef.current.active ?? schemaByNode.get(hoverId ?? '') ?? null : null;
      const activeSchemaColor = schemaContext.find((group) => group.key === activeSchema)?.color;
      if (schemaRef.current.enabled && mode === 'chain' && !enterMorph) {
        const labelled = new Set<string>();
        const labelBoxes: { x: number; y: number; w: number }[] = [];
        const patches = nebulae.map((patch) => {
          const members = patch.ids.map((id) => bodyMap.get(id)!).filter(Boolean);
          const mean = (axis: 'x' | 'y' | 'z') =>
            members.reduce((sum, body) => sum + body[axis], 0) / members.length;
          return { patch, p: projectScene(mean('x'), mean('y'), mean('z')) };
        }).sort((a, b) => Number(b.patch.group.key === activeSchema) - Number(a.patch.group.key === activeSchema)
          || a.p.z - b.p.z);
        for (const { patch, p } of patches) {
          if (p.depth <= 0.04) continue;
          const radius = patch.radius * p.depth * zoom;
          if (radius < 4 || p.x + radius < 0 || p.x - radius > width
            || p.y + radius < 0 || p.y - radius > height) continue;
          const hot = patch.group.key === activeSchema;
          ctx.save();
          ctx.globalAlpha = hot ? 0.1 : activeSchema ? 0.015 : 0.045;
          const fog = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, radius);
          fog.addColorStop(0, patch.group.color);
          fog.addColorStop(0.45, patch.group.color);
          fog.addColorStop(1, 'transparent');
          ctx.fillStyle = fog;
          ctx.fillRect(p.x - radius, p.y - radius, radius * 2, radius * 2);
          ctx.restore();
          // One concise label per schema, with screen-space collision/zoom budget.
          if (labelled.has(patch.group.key) || radius < 28 || (!hot && activeSchema)
            || labelBoxes.length >= (hot ? 7 : 6)) continue;
          const text = `${patch.group.label} · ${patch.group.ids.size} в цепочке`;
          ctx.save();
          ctx.font = '11px Inter, "IBM Plex Sans", "Segoe UI", system-ui, sans-serif';
          const w = ctx.measureText(text).width + 12;
          const x = p.x - w / 2, y = p.y - radius * 0.8 - 20;
          if (x < 8 || x + w > width - 8 || y < 12 || y > height - 100
            || labelBoxes.some((box) => x < box.x + box.w + 8 && x + w + 8 > box.x
              && Math.abs(y - box.y) < 26)) { ctx.restore(); continue; }
          ctx.fillStyle = 'rgba(255, 255, 255, 0.94)';
          ctx.fillRect(x, y, w, 19);
          ctx.fillStyle = patch.group.color;
          ctx.textAlign = 'left';
          ctx.fillText(text, x + 6, y + 13);
          ctx.restore();
          labelled.add(patch.group.key);
          labelBoxes.push({ x, y, w });
        }
      }

      const projectedLinks = links
        .filter((link) => !compactSchema || link.relationshipType !== 'CONTAINS')
        .map((link) => {
          const a = bodyMap.get(link.source);
          const b = bodyMap.get(link.target);
          if (!a || !b) {
            return null;
          }
          return {
            link,
            a,
            b,
            pa: projectScene(a.x, a.y, a.z),
            pb: projectScene(b.x, b.y, b.z),
          };
        })
        .filter((item): item is NonNullable<typeof item> => Boolean(item))
        .sort((left, right) => (left.pa.z + left.pb.z) / 2 - (right.pa.z + right.pb.z) / 2);

      // Dense schema panorama: collapse relation edges into weighted region-to-region flows.
      if (compactSchema && projectedLinks.length > 75) {
        const aggregated = new Map<string, { a: CompactRegion; b: CompactRegion; count: number }>();
        for (const edge of projectedLinks) {
          const regionA = compactRegionById.get(edge.a.id);
          const regionB = compactRegionById.get(edge.b.id);
          if (!regionA || !regionB || regionA === regionB) {
            continue;
          }
          const key = JSON.stringify([regionA.name, regionA.type, regionB.name, regionB.type]);
          const entry = aggregated.get(key) ?? { a: regionA, b: regionB, count: 0 };
          entry.count += 1;
          aggregated.set(key, entry);
        }
        const boundary = (region: CompactRegion, other: CompactRegion) => {
          const vx = other.x - region.x;
          const vz = other.z - region.z;
          const factor = Math.min(
            Math.abs(vx) > 1e-8 ? region.w / 2 / Math.abs(vx) : Infinity,
            Math.abs(vz) > 1e-8 ? region.h / 2 / Math.abs(vz) : Infinity,
          );
          return projectScene(region.x + vx * factor, 0, region.z + vz * factor);
        };
        for (const { a: regionA, b: regionB, count } of aggregated.values()) {
          const pa = projectScene(regionA.x, 0, regionA.z);
          const pb = projectScene(regionB.x, 0, regionB.z);
          if (Math.hypot(pa.x - pb.x, pa.y - pb.y) < 10) {
            continue;
          }
          const start = boundary(regionA, regionB);
          const end = boundary(regionB, regionA);
          ctx.strokeStyle = 'rgba(74,112,159,.38)';
          ctx.lineWidth = Math.min(4, 0.65 + Math.sqrt(count) * 0.46);
          ctx.beginPath();
          ctx.moveTo(start.x, start.y);
          ctx.bezierCurveTo((start.x + end.x) / 2, start.y, (start.x + end.x) / 2, end.y, end.x, end.y);
          ctx.stroke();
          drawArrow((start.x + end.x) / 2, end.y, end.x, end.y, 'rgba(74,112,159,.55)');
        }
      }

      for (const item of projectedLinks) {
        const touches = (id: string | null) =>
          id !== null && (item.a.id === id || item.b.id === id);
        if (
          compactSchema &&
          projectedLinks.length > 75 &&
          !touches(focusId) &&
          !touches(hoverId) &&
          !touches(listHighlight)
        ) {
          continue;
        }
        const hot =
          (item.a.id === focusId && item.a.shell !== 0) ||
          (item.b.id === focusId && item.b.shell !== 0) ||
          (item.a.id === hoverId && item.a.shell !== 0) ||
          (item.b.id === hoverId && item.b.shell !== 0) ||
          (item.a.id === listHighlight && item.a.shell !== 0) ||
          (item.b.id === listHighlight && item.b.shell !== 0) ||
          (links.length < 18 && (item.a.id === focusId || item.b.id === focusId));
        const midX = (item.pa.x + item.pb.x) / 2;
        const midY = (item.pa.y + item.pb.y) / 2 - (hot ? 34 : 22);
        const exitFade =
          exitId && item.a.id !== exitId && item.b.id !== exitId ? 1 - exitT * 0.9 : 1;
        ctx.globalAlpha = (hot ? 0.9 : links.length > 50 ? 0.18 : 0.38) * exitFade;
        ctx.strokeStyle = hot ? '#245b9b' : '#8ba5c1';
        ctx.lineWidth = hot ? 2.1 : links.length > 50 ? 0.8 : 1.25;
        ctx.beginPath();
        ctx.moveTo(item.pa.x, item.pa.y);
        ctx.quadraticCurveTo(midX, midY, item.pb.x, item.pb.y);
        ctx.stroke();
        if (hot || links.length < 50) {
          drawArrow(midX, midY, item.pb.x, item.pb.y, hot ? '#64748b' : item.b.color);
        }
        if (hot && links.length < 50) {
          ctx.setLineDash([8, 14]);
          ctx.lineDashOffset = 0;
          ctx.strokeStyle = 'rgba(71,85,105,0.7)';
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.moveTo(item.pa.x, item.pa.y);
          ctx.quadraticCurveTo(midX, midY, item.pb.x, item.pb.y);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.font = '11px Inter, "IBM Plex Sans", "Segoe UI", system-ui, sans-serif';
          ctx.fillStyle = 'rgba(71,85,105,0.9)';
          ctx.textAlign = 'center';
          ctx.fillText(item.link.label, midX, midY - 8);
        }
        ctx.globalAlpha = 1;
      }

      // Bridge cues: dashed spokes from multi-source VIEW/TABLE to each DATA_SOURCE.
      if (mode === 'chain' && !compactSchema) {
        for (const body of bodies) {
          if (!body.bridgeHubIds?.length) {
            continue;
          }
          const pb = projectScene(body.x, body.y, body.z);
          for (const hubId of body.bridgeHubIds) {
            const hub = bodyMap.get(hubId);
            if (!hub) {
              continue;
            }
            const ph = projectScene(hub.x, hub.y, hub.z);
            ctx.setLineDash([5, 8]);
            ctx.strokeStyle = 'rgba(161, 98, 7, 0.55)';
            ctx.lineWidth = 1.4;
            ctx.beginPath();
            ctx.moveTo(ph.x, ph.y);
            ctx.lineTo(pb.x, pb.y);
            ctx.stroke();
          }
          ctx.setLineDash([]);
        }
      }

      hits = [];
      labelHits = [];
      const projectedBodies = bodies
        .map((body) => ({ body, p: projectScene(body.x, body.y, body.z) }))
        .sort((left, right) => {
          // Schema hubs paint last, so a collapsed far lane cannot cover them.
          const shellBias = (left.body.shell === 0 ? 1 : 0) - (right.body.shell === 0 ? 1 : 0);
          if (shellBias !== 0) return shellBias;
          return right.p.z - left.p.z;
        });

      let zNear = Infinity;
      let zFar = -Infinity;
      for (const item of projectedBodies) {
        if (item.p.depth <= 0.04) {
          continue;
        }
        zNear = Math.min(zNear, item.p.z);
        zFar = Math.max(zFar, item.p.z);
      }
      const zSpan = Math.max(1, zFar - zNear);
      const frontnessOf = (z: number) => clamp01((zFar - z) / zSpan);

      // Spotlight kind = island whose members dominate the front of the turntable.
      if (mode === 'roots' && projectedBodies.length) {
        const kindScore = new Map<string, number>();
        for (const { body, p } of projectedBodies) {
          if (p.depth <= 0.04) {
            continue;
          }
          const front = frontnessOf(p.z);
          if (front < 0.42) {
            continue;
          }
          const node = byId.get(body.id);
          const kind = node?.kind?.trim() || 'Прочее';
          const weight = (front - 0.42) ** 2;
          kindScore.set(kind, (kindScore.get(kind) ?? 0) + weight);
        }
        let bestKind: string | null = null;
        let bestScore = 0;
        for (const [kind, score] of kindScore) {
          if (score > bestScore) {
            bestScore = score;
            bestKind = kind;
          }
        }
        if (bestKind) {
          if (!spotlightKind) {
            spotlightKind = bestKind;
          } else if (bestKind !== spotlightKind) {
            const prevScore = kindScore.get(spotlightKind) ?? 0;
            if (bestScore > prevScore * 1.18 + 0.02) {
              spotlightKind = bestKind;
            }
          }
        }
      }

      for (const { body, p } of projectedBodies) {
        if (p.depth <= 0.04) {
          continue;
        }
        const active =
          body.id === focusId ||
          body.id === hoverId ||
          body.id === selectedAssetId ||
          body.id === listHighlight;
        if (activeSchema && schemaByNode.get(body.id) === activeSchema) {
          ctx.save();
          ctx.strokeStyle = activeSchemaColor ?? '#64748b';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(p.x, p.y, Math.max(8, body.r * p.depth * zoom) + 5, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        }
        const front = mode === 'roots' ? frontnessOf(p.z) : 0.5;
        const nodeKind = byId.get(body.id)?.kind?.trim() || 'Прочее';
        const cohortKind = kindFilterRef.current || spotlightKind;
        const isCurrentKind =
          mode === 'roots' && Boolean(cohortKind) && nodeKind === cohortKind;
        // Filtered spiral: all nodes; archipelago: emphasize the flying front of that kind.
        const inKindCohort =
          isCurrentKind && (Boolean(kindFilterRef.current) || front >= 0.35);
        // Keep asset-type color on the glyph; cyan is only a kind marker ring.
        const nearPop =
          mode === 'roots' ? 1 + front * front * 0.24 + (inKindCohort ? 0.04 : 0) : 1;
        const radius = compactSchema
          ? Math.max(
              body.shell === 0 ? 12 : 2,
              Math.min(
                body.shell === 0 ? 27 : 19,
                (body.shell === 0 ? 28 : 19) * zoom * (active ? 1.15 : 1)
              )
            )
          : Math.max(
              body.shell === 0 ? 18 : active ? 12 : bodies.length > 70 ? 2.6 : 8,
              Math.min(
                mode === 'roots' ? 66 : 92,
                body.r * p.depth * (active ? 1.12 : 1) * nearPop * 0.76 *
                  (mode === 'chain' && body.shell !== 0 ? Math.min(1, zoom) : 1)
              )
            );
        const hitR = compactSchema
          ? radius + 3
          : body.shell === 0
            ? radius + 12
            : radius + 8;
        hits.push({
          id: body.id,
          x: p.x,
          y: p.y,
          r: hitR,
          glyph: radius,
          z: p.z,
          shell: body.shell,
        });
        const exitFade = exitId && body.id !== exitId ? 1 - exitT * 0.92 : 1;
        const depthFade = mode === 'roots' ? 0.35 + front * 0.65 : 1;
        const cohortFade =
          mode === 'roots' &&
          cohortKind &&
          front >= 0.35 &&
          !isCurrentKind &&
          !active
            ? 0.4
            : 1;
        ctx.globalAlpha = exitFade * depthFade * cohortFade;

        drawAssetGlyph(ctx, body.type, body.color, p.x, p.y, radius, active, body.unresolved);

        if (isCurrentKind) {
          // Kind marker: hairline only.
          ctx.strokeStyle = 'rgba(76, 96, 119, 0.22)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.arc(p.x, p.y, radius + 6, 0, Math.PI * 2);
          ctx.stroke();
        } else if (!compactSchema && body.shell === 0) {
          ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
          ctx.lineWidth = 1.1;
          ctx.beginPath();
          ctx.arc(p.x, p.y, radius + 7, 0, Math.PI * 2);
          ctx.stroke();
        }
        if (!compactSchema && body.bridgeHubIds?.length) {
          ctx.strokeStyle = 'rgba(161, 98, 7, 0.45)';
          ctx.lineWidth = 1.6;
          ctx.setLineDash([4, 5]);
          ctx.beginPath();
          ctx.arc(p.x, p.y, radius + 10, 0, Math.PI * 2);
          ctx.stroke();
          ctx.setLineDash([]);
        }

        if (mode === 'roots') {
          // Source names only in the near-camera pass below — no ambient wall of text.
          if (active) {
            drawLabel(body.label, p.x, p.y + radius + 8, true, { alpha: 1, fontSize: 14 });
            const statsLine = formatStatsLine(body.stats);
            ctx.font = '11px Inter, "IBM Plex Sans", "Segoe UI", system-ui, sans-serif';
            ctx.fillStyle = 'rgba(88, 122, 150, 0.95)';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'top';
            let tipY = p.y + radius + 34;
            if (statsLine) {
              ctx.fillText(statsLine, p.x, tipY);
              tipY += 16;
            }
            ctx.font = '10px Inter, "IBM Plex Sans", "Segoe UI", system-ui, sans-serif';
            ctx.fillStyle = 'rgba(71,85,105,0.78)';
            ctx.fillText('открыть схему', p.x, tipY);
          }
        } else if (!compactSchema && (active || body.shell === 0 || bodies.length <= 48 || zoom >= 0.95)) {
          drawLabel(body.label, p.x, p.y + radius + 10, active, {
            id: body.id,
            z: p.z,
            shell: body.shell,
          });
          ctx.font = '10px Inter, "IBM Plex Sans", "Segoe UI", system-ui, sans-serif';
          ctx.fillStyle = active ? 'rgba(76, 96, 119, 0.95)' : 'rgba(76, 96, 119, 0.65)';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'top';
          const typeLine = body.bridgeHubIds?.length
            ? `${ruAssetLabel(body.type)} · источников: ${body.bridgeHubIds.length}`
            : ruAssetLabel(body.type);
          ctx.fillText(typeLine, p.x, p.y + radius + 36);
          let tipY = p.y + radius + 50;
          if (active && body.shell === 0) {
            const statsLine = formatStatsLine(body.stats);
            if (statsLine) {
              ctx.fillStyle = 'rgba(88, 122, 150, 0.95)';
              ctx.fillText(statsLine, p.x, tipY);
              tipY += 14;
            }
          }
          if (active) {
            ctx.fillStyle = 'rgba(71,85,105,0.78)';
            ctx.fillText('Нажмите, чтобы увидеть связи', p.x, tipY);
          }
        }
        ctx.globalAlpha = 1;
      }

      // Schema panorama: names are placed greedily so they never stack on glyphs.
      if (compactSchema) {
        type Rect = { l: number; r: number; t: number; b: number };
        const occupied: Rect[] = [];
        const markers = hits.map((hit) => ({
          id: hit.id,
          l: hit.x - hit.glyph - 2,
          r: hit.x + hit.glyph + 2,
          t: hit.y - hit.glyph - 2,
          b: hit.y + hit.glyph + 2,
        }));
        const overlaps = (left: Rect, right: Rect) =>
          left.l < right.r && left.r > right.l && left.t < right.b && left.b > right.t;
        const rank = (item: (typeof projectedBodies)[number]) =>
          item.body.id === hoverId
            ? 0
            : item.body.id === focusId ||
                item.body.id === selectedAssetId ||
                item.body.id === listHighlight
              ? 1
              : item.body.type === 'SCHEMA'
                ? 2
                : 3;
        const priorities = projectedBodies
          .slice()
          .sort((a, b) => rank(a) - rank(b) || a.body.label.localeCompare(b.body.label));
        for (const { body, p } of priorities) {
          const hot =
            body.id === hoverId ||
            body.id === focusId ||
            body.id === selectedAssetId ||
            body.id === listHighlight;
          const root = body.type === 'SCHEMA';
          if (!hot && !root && zoom < 1.15) {
            continue;
          }
          const icon = hits.find((hit) => hit.id === body.id);
          if (!icon) {
            continue;
          }
          ctx.font = `${hot || root ? 500 : 400} 12px Inter, "IBM Plex Sans", "Segoe UI", system-ui, sans-serif`;
          const boxW = ctx.measureText(body.label).width + 18;
          const boxH = 24;
          const spots: Array<[number, number]> = [
            [p.x, p.y + icon.glyph + 5],
            [p.x, p.y - icon.glyph - boxH - 5],
            [p.x + icon.glyph + 6 + boxW / 2, p.y - boxH / 2],
            [p.x - icon.glyph - 6 - boxW / 2, p.y - boxH / 2],
          ];
          for (const [x, y] of spots) {
            const rect = { l: x - boxW / 2, r: x + boxW / 2, t: y, b: y + boxH };
            if (
              rect.l < 4 ||
              rect.r > width - 4 ||
              rect.t < 4 ||
              rect.b > height - 60 ||
              occupied.some((other) => overlaps(other, rect)) ||
              markers.some((marker) => marker.id !== body.id && overlaps(marker, rect))
            ) {
              continue;
            }
            drawLabel(body.label, x, y, hot, {
              id: body.id,
              z: p.z,
              shell: body.shell,
              fontSize: 12,
            });
            occupied.push(rect);
            break;
          }
        }
      }

      // Near-camera labels + stable parade ids for the right rail.
      if (mode === 'roots' && projectedBodies.length) {
        const opticalX = width / 2 + panX;
        const MAX_NEAR_LABELS = 8;
        type ObsItem = {
          body: Body;
          p: { x: number; y: number; z: number; depth: number };
          radius: number;
          front: number;
          occluded: boolean;
          inCohort: boolean;
          alreadyLabeled: boolean;
        };
        const cohortKind = kindFilterRef.current || spotlightKind;
        const candidates: ObsItem[] = [];
        for (const { body, p } of projectedBodies) {
          if (p.depth <= 0.04) {
            continue;
          }
          const front = frontnessOf(p.z);
          // Only the nearest slice toward the camera.
          if (front < 0.72) {
            continue;
          }
          if (Math.abs(p.x - opticalX) / Math.max(width, 1) > 0.22) {
            continue;
          }
          const alreadyLabeled =
            body.id === focusId ||
            body.id === hoverId ||
            body.id === selectedAssetId ||
            body.id === listHighlight;
          const nodeKind = byId.get(body.id)?.kind?.trim() || 'Прочее';
          const inCohort = Boolean(cohortKind) && nodeKind === cohortKind;
          const radius = Math.max(
            10,
            Math.min(66, body.r * p.depth * 0.76 * (1 + front * front * 0.24))
          );
          candidates.push({
            body,
            p,
            radius,
            front,
            occluded: false,
            inCohort,
            alreadyLabeled,
          });
        }
        // Prefer cohort + closer to camera, hard cap count.
        candidates.sort((a, b) => {
          if (a.inCohort !== b.inCohort) {
            return a.inCohort ? -1 : 1;
          }
          return a.p.z - b.p.z;
        });
        const obs = candidates.slice(0, MAX_NEAR_LABELS);

        // Publish front-cone ids to the page list (hysteresis + interval).
        {
          const frameIds = obs.map((item) => item.body.id);
          const frameSet = new Set(frameIds);
          for (const id of frameIds) {
            paradeHits.set(id, (paradeHits.get(id) ?? 0) + 1);
            paradeMisses.set(id, 0);
          }
          for (const id of new Set([...paradeStable, ...paradeHits.keys()])) {
            if (!frameSet.has(id)) {
              paradeMisses.set(id, (paradeMisses.get(id) ?? 0) + 1);
              paradeHits.set(id, 0);
            }
          }
          const nowParade = performance.now();
          if (nowParade - paradeLastEmit >= PARADE_INTERVAL_MS) {
            paradeLastEmit = nowParade;
            const next = new Set(paradeStable);
            for (const [id, hits] of paradeHits) {
              if (hits >= PARADE_ENTER) {
                next.add(id);
              }
            }
            for (const id of [...next]) {
              if ((paradeMisses.get(id) ?? 0) >= PARADE_EXIT) {
                next.delete(id);
                paradeHits.delete(id);
                paradeMisses.delete(id);
                paradeEnteredAt.delete(id);
              }
            }
            for (const id of next) {
              if (!paradeEnteredAt.has(id)) {
                paradeEnteredAt.set(id, nowParade);
              }
            }
            // Newest on-screen labels first; then by front-cone order.
            const frameRank = new Map(frameIds.map((id, index) => [id, index]));
            const ordered = [...next]
              .sort((a, b) => {
                const enteredDiff =
                  (paradeEnteredAt.get(b) ?? 0) - (paradeEnteredAt.get(a) ?? 0);
                if (enteredDiff !== 0) {
                  return enteredDiff;
                }
                return (frameRank.get(a) ?? 999) - (frameRank.get(b) ?? 999);
              })
              .slice(0, PARADE_MAX);
            for (const id of [...paradeEnteredAt.keys()]) {
              if (!next.has(id)) {
                paradeEnteredAt.delete(id);
              }
            }
            const key = ordered.join('|');
            if (key !== paradeKey) {
              paradeKey = key;
              paradeStable = ordered;
              onFrontParadeRef.current?.(ordered);
            }
          }
        }

        for (const item of obs) {
          if (item.alreadyLabeled) {
            continue; // labeled in the body pass
          }
          for (const other of projectedBodies) {
            if (other.body.id === item.body.id || other.p.depth <= 0.04) {
              continue;
            }
            if (other.p.z >= item.p.z) {
              continue;
            }
            const otherFront = frontnessOf(other.p.z);
            const otherR = Math.max(
              10,
              Math.min(
                66,
                other.body.r * other.p.depth * 0.76 * (1 + otherFront * otherFront * 0.24)
              )
            );
            const dist = Math.hypot(other.p.x - item.p.x, other.p.y - item.p.y);
            if (dist < otherR + item.radius * 0.55) {
              item.occluded = true;
              break;
            }
          }
        }
        // Tiny catalogues label every body; larger ones only the front cone.
        const labelObs: ObsItem[] =
          bodies.length <= 12
            ? projectedBodies
                .filter(
                  ({ body, p }) =>
                    p.depth > 0.04 &&
                    body.id !== focusId &&
                    body.id !== hoverId &&
                    body.id !== selectedAssetId &&
                    body.id !== listHighlight
                )
                .map(({ body, p }) => ({
                  body,
                  p,
                  radius: Math.max(
                    18,
                    Math.min(
                      66,
                      body.r * p.depth * 0.76 * (1 + frontnessOf(p.z) ** 2 * 0.24)
                    )
                  ),
                  front: frontnessOf(p.z),
                  inCohort: false,
                  occluded: false,
                  alreadyLabeled: false,
                }))
            : obs.filter((item) => !item.alreadyLabeled);
        labelObs.sort((a, b) => b.p.z - a.p.z);
        for (const item of labelObs) {
          const fontSize = item.inCohort
            ? item.occluded
              ? 15
              : 13 + item.front
            : item.occluded
              ? 13
              : 12;
          drawLabel(item.body.label, item.p.x, item.p.y + item.radius + 8, true, {
            alpha: item.inCohort
              ? item.occluded
                ? 0.9
                : 0.8
              : item.occluded
                ? 0.8
                : 0.65,
            fontSize,
          });
          if (item.occluded || item.inCohort) {
            ctx.save();
            ctx.globalAlpha = item.inCohort ? 0.28 : 0.4;
            ctx.strokeStyle = item.inCohort
              ? 'rgba(76, 96, 119, 0.28)'
              : 'rgba(148, 163, 184, 0.35)';
            ctx.lineWidth = 1;
            ctx.setLineDash(item.inCohort ? [] : [3, 4]);
            ctx.beginPath();
            ctx.arc(item.p.x, item.p.y, item.radius + 5, 0, Math.PI * 2);
            ctx.stroke();
            ctx.setLineDash([]);
            ctx.restore();
          }
        }
      }

      // Kind chips — separate from source labels; click = filter by kind.
      guideHits = [];
      if (mode === 'roots' && sectionGuides.length) {
        const activeKind = kindFilterRef.current;
        const guidesProjected = sectionGuides
          .map((guide) => ({ guide, p: projectScene(guide.x, guide.y, guide.z) }))
          .filter((item) => item.p.depth > 0.05)
          .sort((a, b) => b.p.z - a.p.z);
        for (const { guide, p } of guidesProjected) {
          const filtered = activeKind === guide.label;
          const lit = filtered || spotlightKind === guide.label;
          const hovered = hoverGuide === guide.label;
          const tag = 'ТИП';
          const title = guide.count ? `${guide.label} · ${guide.count}` : guide.label;
          const size = Math.max(12, Math.min(filtered ? 17 : lit ? 16 : 14, 15 * p.depth));
          ctx.font = `500 ${size}px Inter, "IBM Plex Sans", "Segoe UI", system-ui, sans-serif`;
          const titleW = ctx.measureText(title).width;
          ctx.font = `500 ${Math.max(9, size - 3)}px Inter, "IBM Plex Sans", "Segoe UI", system-ui, sans-serif`;
          const tagW = ctx.measureText(tag).width;
          const gap = 8;
          const padX = 10;
          const padY = 6;
          const boxW = tagW + gap + titleW + padX * 2 + 6;
          const boxH = size + padY * 2 + 2;
          const left = p.x - boxW / 2;
          const top = p.y - boxH / 2;
          guideHits.push({
            label: guide.label,
            x: p.x,
            y: p.y,
            w: boxW + 10,
            h: boxH + 10,
            z: p.z,
          });
          ctx.save();
          ctx.globalAlpha = Math.min(
            0.95,
            (filtered ? 0.88 : lit ? 0.7 : 0.42) * (hovered ? 1.1 : 1)
          );
          ctx.fillStyle = filtered
            ? 'rgba(214, 228, 237, 0.95)'
            : lit
              ? 'rgba(227, 235, 242, 0.96)'
              : 'rgba(255, 255, 255, 0.96)';
          ctx.strokeStyle = filtered
            ? 'rgba(148, 163, 184, 0.45)'
            : lit
              ? 'rgba(148, 163, 184, 0.4)'
              : hovered
                ? 'rgba(76, 96, 119, 0.45)'
                : 'rgba(100, 116, 139, 0.35)';
          ctx.lineWidth = filtered ? 1.5 : lit ? 1.4 : 1.2;
          if (typeof ctx.roundRect === 'function') {
            ctx.beginPath();
            ctx.roundRect(left, top, boxW, boxH, 9);
            ctx.fill();
            ctx.stroke();
          } else {
            ctx.fillRect(left, top, boxW, boxH);
            ctx.strokeRect(left, top, boxW, boxH);
          }
          // Accent bar — visually separate from source name pills.
          ctx.fillStyle = filtered
            ? 'rgba(148, 163, 184, 0.45)'
            : 'rgba(100, 116, 139, 0.45)';
          ctx.fillRect(left + 3, top + 4, 3, boxH - 8);
          const textX = left + padX + 6;
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.font = `500 ${Math.max(9, size - 3)}px Inter, "IBM Plex Sans", "Segoe UI", system-ui, sans-serif`;
          ctx.fillStyle = 'rgba(76, 96, 119, 0.85)';
          ctx.fillText(tag, textX, p.y);
          ctx.font = `500 ${size}px Inter, "IBM Plex Sans", "Segoe UI", system-ui, sans-serif`;
          ctx.fillStyle = filtered
            ? 'rgba(30, 49, 67, 0.98)'
            : 'rgba(51, 65, 85, 0.96)';
          ctx.fillText(title, textX + tagW + gap, p.y);
          ctx.restore();
        }
      }

      // legend + controls
      const legendX = 22;
      const visibleTypes = STAGE_ORDER.filter((type) => nodes.some((node) => node.asset_type === type));
      let legendY = height - 175 - visibleTypes.length * 24;
      ctx.font = '11px Inter, "IBM Plex Sans", "Segoe UI", system-ui, sans-serif';
      ctx.fillStyle = 'rgba(71,85,105,0.55)';
      ctx.textAlign = 'left';
      const dependencyCount = links.filter((link) => link.relationshipType !== 'CONTAINS').length;
      ctx.fillText(
        compactSchema
          ? `Зависимостей: ${dependencyCount}${dependencyCount > 75 ? ' · агрегировано' : ''}`
          : links.length
            ? `Связей: ${links.length}`
            : 'Показан список схем',
        legendX,
        legendY - 18
      );
      for (const type of visibleTypes) {
        const color = TYPE_ACCENT[type] || '#8c8c8c';
        drawAssetGlyph(ctx, type, color, legendX + 8, legendY, 8);
        ctx.fillStyle = 'rgba(51, 65, 85, 0.85)';
        ctx.fillText(ruAssetLabel(type), legendX + 24, legendY + 4);
        legendY += 24;
      }

      if (hoverGuide) {
        const active = kindFilterRef.current === hoverGuide;
        if (hudGuide !== hoverGuide || hudGuideActive !== active) {
          hudGuide = hoverGuide;
          hudGuideActive = active;
          hudTipId = undefined;
          const guide = sectionGuides.find((item) => item.label === hoverGuide);
          overlay.show({
            title: hoverGuide,
            summary: `Тип · ${guide?.count ?? '—'} источников`,
            detail: 'фильтр каталога',
            action: active ? 'Клик — снять фильтр по типу' : 'Клик — фильтр только по этому типу',
          });
        }
      } else {
        const tipId = hoverId ?? listHighlight ?? focusId ?? null;
        hudGuide = null;
        if (hudTipId !== tipId) {
          hudTipId = tipId;
          const tip = tipId ? byId.get(tipId) : undefined;
          const tipBody = tipId ? bodyMap.get(tipId) : undefined;
          if (tip) {
            const bridges = tipBody?.bridgeHubIds;
            const kind = tip.kind?.trim();
            const action = mode === 'roots'
              ? 'Выберите схему, чтобы открыть её связи'
              : bridges?.length
                ? `Мост между источниками: ${bridges.map((id) => byId.get(id)?.display_name || id).join(' · ')}`
                : 'Кликните, чтобы открыть связи объекта';
            overlay.show({
              title: tip.display_name,
              summary: `${ruAssetLabel(tip.asset_type)}${kind ? ` · ${kind}` : ''}${bridges?.length ? ' · несколько источников' : ''}`,
              detail: tip.qualified_name || tip.id,
              stats: formatStatsLine(tipBody?.stats) || formatStatsLine(statsFromNode(tip)) || undefined,
              action,
            });
          } else {
            overlay.show(null);
          }
        }
      }

      raf = requestAnimationFrame(drawFrame);
    };

    const resetView = () => {
      schemaRef.current = { enabled: false, active: null };
      setSchemasEnabled(false);
      setPinnedSchema(null);
      setHoveredSchema(null);
      setFocusedSchema(null);
      // Back to the default galaxy: no selection, spin at 0, overview framing.
      focusId = null;
      followFocus = false;
      exitId = null;
      userAdjustedView = false;
      spinHoldUntil = 0;
      cloudSpin = 0;
      applyCloudSpin(0);
      fitScene(true);
      onReset?.();
    };

    const minZoom = mode === 'roots' ? 0.18 : 0.08;

    controlsRef.current = {
      zoomIn: () => {
        targetZoom = Math.min(2.4, targetZoom * 1.14);
      },
      zoomOut: () => {
        targetZoom = Math.max(minZoom, targetZoom / 1.14);
      },
      resetView,
      nudge: (dx, dy) => {
        userAdjustedView = true;
        if (mode === 'roots') {
          holdCloudSpin();
        }
        panX += dx;
        panY += dy;
      },
      flyTo: (assetId: string) => flyToBody(assetId, true),
      flyToLetter,
    };
    if (sceneApiRef) {
      sceneApiRef.current = controlsRef.current;
    }

    const activateHit = (id: string) => {
      focusId = id;
      if (mode === 'roots') {
        const body = bodyMap.get(id);
        if (!body) {
          return;
        }
        exitId = id;
        exitStarted = performance.now();
        exitOrigin = { x: body.x, y: body.y, z: body.z };
        followFocus = true;
        return;
      }
      onSelect?.(id);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0 && event.button !== 1 && event.button !== 2) {
        return;
      }
      moved = false;
      pointerActive = true;
      suppressClick = false;
      downX = event.clientX;
      downY = event.clientY;
      lastX = event.clientX;
      lastY = event.clientY;
      velYaw = 0;
      velPitch = 0;
      const point = pointerToScene(event.clientX, event.clientY);
      downHitId = hitTest(point.x, point.y);
      const forceOrbit = event.shiftKey || event.altKey;
      const forcePan = event.button === 1 || event.button === 2;
      pendingDrag = forcePan || (!forceOrbit && toolRef.current === 'pan') ? 'pan' : 'rotate';
      dragMode = null;
      canvas.setPointerCapture(event.pointerId);
    };
    const onPointerMove = (event: PointerEvent) => {
      const point = pointerToScene(event.clientX, event.clientY);
      if (!dragMode) {
        hoverGuide = mode === 'roots' ? hitTestGuide(point.x, point.y) : null;
        hoverId = hoverGuide ? null : hitTest(point.x, point.y);
        if (pointerActive && pendingDrag && Math.hypot(event.clientX - downX, event.clientY - downY) > CLICK_SLOP) {
          dragMode = pendingDrag;
          moved = true;
        }
      }
      const idleCursor = toolRef.current === 'pan' ? 'move' : 'grab';
      canvas.style.cursor = hoverGuide || hoverId
        ? 'pointer'
        : dragMode === 'pan'
          ? 'move'
          : dragMode
            ? 'grabbing'
            : idleCursor;
      if (!dragMode) {
        return;
      }
      const dx = event.clientX - lastX;
      const dy = event.clientY - lastY;
      if (Math.abs(dx) + Math.abs(dy) > 3) {
        moved = true;
      }
      lastX = event.clientX;
      lastY = event.clientY;
      userAdjustedView = true;
      if (dragMode === 'pan') {
        if (mode === 'roots') {
          holdCloudSpin();
        }
        panX += dx;
        panY += dy;
        return;
      }
      if (mode === 'roots') {
        // Orbit = turn the galaxy around its center (not camera yaw).
        cloudSpin += dx * 0.0065;
        applyCloudSpin(cloudSpin);
        holdCloudSpin();
        return;
      }
      yaw += dx * 0.004;
      pitch = Math.max(-1.05, Math.min(1.15, pitch + dy * 0.0035));
      velYaw = Math.max(-0.00035, Math.min(0.00035, dx * 0.00008));
      velPitch = Math.max(-0.0002, Math.min(0.0002, dy * 0.00005));
    };
    const onPointerUp = (event: PointerEvent) => {
      if (mode === 'roots' && (dragMode === 'pan' || dragMode === 'rotate')) {
        holdCloudSpin();
      }
      const id = downHitId;
      const click = pointerActive && !moved && Boolean(id) && !exitId;
      pointerActive = false;
      pendingDrag = null;
      dragMode = null;
      downHitId = null;
      if (click && id) {
        suppressClick = true;
        activateHit(id);
      }
      try {
        canvas.releasePointerCapture(event.pointerId);
      } catch {
        // ignore
      }
    };
    const onPointerLeave = () => {
      if (mode === 'chain' && !dragMode) hoverId = null;
    };
    const onContextMenu = (event: MouseEvent) => {
      event.preventDefault();
    };
    const onClick = (event: MouseEvent) => {
      if (suppressClick) {
        suppressClick = false;
        return;
      }
      if (moved || exitId) {
        return;
      }
      const point = pointerToScene(event.clientX, event.clientY);
      const kindLabel = mode === 'roots' ? hitTestGuide(point.x, point.y) : null;
      if (kindLabel) {
        onFilterKind?.(kindLabel);
        return;
      }
      const id = hitTest(point.x, point.y);
      if (!id) {
        return;
      }
      activateHit(id);
    };
    const onDblClick = (event: MouseEvent) => {
      event.preventDefault();
      const point = pointerToScene(event.clientX, event.clientY);
      const id = hitTest(point.x, point.y);
      if (id) {
        flyToBody(id);
        return;
      }
      resetView();
    };
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      userAdjustedView = true;
      targetZoom = Math.max(
        minZoom,
        Math.min(2.4, targetZoom * (event.deltaY > 0 ? 0.92 : 1.08))
      );
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        schemaRef.current.active = null;
        setPinnedSchema(null);
        setHoveredSchema(null);
        setFocusedSchema(null);
        hoverId = null;
        return;
      }
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (event.key === 'Home' || event.key === '0') {
        resetView();
        return;
      }
      if (event.key === '+' || event.key === '=') {
        controlsRef.current.zoomIn();
        return;
      }
      if (event.key === '-' || event.key === '_') {
        controlsRef.current.zoomOut();
        return;
      }
      const step = event.shiftKey ? 48 : 28;
      if (event.key === 'ArrowLeft') {
        panX += step;
      } else if (event.key === 'ArrowRight') {
        panX -= step;
      } else if (event.key === 'ArrowUp') {
        panY += step;
      } else if (event.key === 'ArrowDown') {
        panY -= step;
      }
    };

    resize();
    drawFrame();
    const observer = new ResizeObserver(resize);
    observer.observe(canvas.parentElement || canvas);
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerleave', onPointerLeave);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointercancel', onPointerUp);
    canvas.addEventListener('contextmenu', onContextMenu);
    canvas.addEventListener('click', onClick);
    canvas.addEventListener('dblclick', onDblClick);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('keydown', onKeyDown);

    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
      if (sceneApiRef) {
        sceneApiRef.current = null;
      }
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerleave', onPointerLeave);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerUp);
      canvas.removeEventListener('contextmenu', onContextMenu);
      canvas.removeEventListener('click', onClick);
      canvas.removeEventListener('dblclick', onDblClick);
      canvas.removeEventListener('wheel', onWheel);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [
    nodes,
    edges,
    selectedAssetId,
    mode,
    onSelect,
    onReset,
    onFilterKind,
    enterOrigin,
    sceneApiRef,
  ]);

  return (
    <div className="lineage-universe-scene">
      <canvas ref={canvasRef} className="lineage-universe-canvas" />
      <LineageUniverseHud ref={overlayRef} />
      {mode === 'chain' && schemasEnabled && (
        <section className="lineage-universe-schemas" aria-label="Схемы текущей цепочки">
          <strong>Схемы в выбранной цепочке</strong>
          <p>Наведите курсор для подсветки, нажмите для выбора.</p>
          {schemas.length ? schemas.map((group) => (
            <button key={group.key} type="button" aria-pressed={pinnedSchema === group.key}
              onMouseEnter={() => setHoveredSchema(group.key)}
              onMouseLeave={() => setHoveredSchema(null)}
              onFocus={() => setFocusedSchema(group.key)}
              onBlur={() => setFocusedSchema(null)}
              onClick={() => setPinnedSchema((key) => key === group.key ? null : group.key)}>
              <span aria-hidden="true" style={{ background: group.color }} />
              {group.label} · {group.ids.size} в цепочке
            </button>
          )) : <p>Нет объектов с подтверждённой базой и схемой.</p>}
          <p>Неизвестная принадлежность и неразрешённые объекты не группируются.</p>
        </section>
      )}
      <div className="lineage-universe-toolbar" role="toolbar" aria-label="Навигация панорамы">
        {mode === 'chain' && (
          <Button size="small" aria-pressed={schemasEnabled}
            onClick={() => {
              setSchemasEnabled((enabled) => !enabled);
              setPinnedSchema(null);
              setHoveredSchema(null);
              setFocusedSchema(null);
            }}>Схемы</Button>
        )}
        <Segmented
          size="small"
          value={tool}
          onChange={(value) => setTool(value as DragTool)}
          options={[
            {
              value: 'pan',
              icon: (
                <Tooltip title="Перемещение карты">
                  <span className="lineage-universe-toolbar__seg">
                    <DragOutlined /> Сдвиг
                  </span>
                </Tooltip>
              ),
            },
            {
              value: 'orbit',
              icon: (
                <Tooltip title="Вращение карты">
                  <span className="lineage-universe-toolbar__seg">
                    <RetweetOutlined /> Поворот
                  </span>
                </Tooltip>
              ),
            },
          ]}
        />
        <Space.Compact size="small">
          <Tooltip title="Отдалить (−)">
            <Button
              icon={<MinusOutlined />}
              aria-label="Отдалить"
              onClick={() => controlsRef.current.zoomOut()}
            />
          </Tooltip>
          <Tooltip title="Приблизить (+)">
            <Button
              icon={<PlusOutlined />}
              aria-label="Приблизить"
              onClick={() => controlsRef.current.zoomIn()}
            />
          </Tooltip>
        </Space.Compact>
        <Space.Compact size="small">
          <Tooltip title="Сдвинуть влево">
            <Button aria-label="Сдвинуть влево" onClick={() => controlsRef.current.nudge(48, 0)}>
              ←
            </Button>
          </Tooltip>
          <Tooltip title="Сдвинуть вверх">
            <Button aria-label="Сдвинуть вверх" onClick={() => controlsRef.current.nudge(0, 48)}>
              ↑
            </Button>
          </Tooltip>
          <Tooltip title="Сдвинуть вниз">
            <Button aria-label="Сдвинуть вниз" onClick={() => controlsRef.current.nudge(0, -48)}>
              ↓
            </Button>
          </Tooltip>
          <Tooltip title="Сдвинуть вправо">
            <Button aria-label="Сдвинуть вправо" onClick={() => controlsRef.current.nudge(-48, 0)}>
              →
            </Button>
          </Tooltip>
        </Space.Compact>
        <Tooltip title="Сбросить вид (Home)">
          <Button
            size="small"
            icon={<ReloadOutlined />}
            aria-label="Сбросить вид"
            onClick={() => controlsRef.current.resetView()}
          >
            Сбросить
          </Button>
        </Tooltip>
        <Tooltip title="Двойное нажатие — приблизить объект">
          <span className="lineage-universe-toolbar__hint">
            <AimOutlined /> 2× клик = центр
          </span>
        </Tooltip>
      </div>
    </div>
  );
};

export default LineageUniverseScene;
