import { useOptionalThemeMode } from '@asset-management/app-shell/theme';
import type { LineageEdge, LineageNode } from '@shared/api/generated';
import { forwardRef, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { ruCardType } from '../ruLabels';
import LineageEdgeLegend from './LineageEdgeLegend';
import { buildFlowEdges, nodeSubtitle } from './lineageFlow';
import { LINEAGE_KINDS, lineageBundleKey, lineageEdgeKind, lineageEdgeStyle, lineageParallelOffsets, type LineageEdgeKind } from './lineageVisualSemantics';

type Mode = 'both' | 'up' | 'down';

type Props = {
  nodes: LineageNode[];
  edges: LineageEdge[];
  selectedAssetId: string;
  onFocusNode: (assetId: string) => void;
  /** Called when the user toggles the full-width graph (hides the side panels). */
  onWideChange?: (wide: boolean) => void;
};

type Column = { level: number; items: LineageNode[] };
type Wire = { key: string; curve: string; active: boolean; kind: LineageEdgeKind; count: number };

const MODES: Array<[Mode, string]> = [
  ['both', 'Все'],
  ['up', 'Источники'],
  ['down', 'Потребители'],
];

export type SteelLineageGraphHandle = {
  /** Return the catalog and object card after the graph was expanded over them. */
  collapse: () => void;
};

/**
 * Column graph of direct data dependencies around one object:
 * sources on the left, the selected object in the middle, consumers on the right.
 */
const DEPTH_OPTIONS = [1, 2, 3, 4, 5] as const;
type LineageDepth = (typeof DEPTH_OPTIONS)[number];
const DEFAULT_DEPTH: LineageDepth = 4;
const DEPTH_STORAGE_KEY = 'dwh-portal.lineage.depth';

const readDepthPreference = (): LineageDepth => {
  try {
    const saved = window.localStorage.getItem(DEPTH_STORAGE_KEY);
    return DEPTH_OPTIONS.find(value => String(value) === saved) ?? DEFAULT_DEPTH;
  } catch {
    return DEFAULT_DEPTH;
  }
};

const SteelLineageGraph = forwardRef<SteelLineageGraphHandle, Props>(function SteelLineageGraph({ nodes, edges, selectedAssetId, onFocusNode, onWideChange }, ref) {
  const [depth, setDepth] = useState(readDepthPreference);
  const dark = useOptionalThemeMode()?.resolvedMode === 'dark';
  const markerPrefix = useId();
  const markerId = (kind: LineageEdgeKind, active: boolean) => `${markerPrefix}-${kind}-${active ? 'active' : 'normal'}`;
  const chooseDepth = (value: LineageDepth) => {
    setDepth(value);
    try {
      window.localStorage.setItem(DEPTH_STORAGE_KEY, String(value));
    } catch {
      // The current selection remains usable if browser storage is unavailable.
    }
  };
  const [mode, setMode] = useState<Mode>('both');
  const [wide, setWide] = useState(false);
  useImperativeHandle(ref, () => ({ collapse: () => setWide(false) }), []);
  const viewport = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  const [wires, setWires] = useState<Wire[]>([]);

  useEffect(() => {
    onWideChange?.(wide);
    return () => onWideChange?.(false);
  }, [wide, onWideChange]);

  useEffect(() => {
    setMode('both');
  }, [selectedAssetId]);

  const graph = useMemo(() => {
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const links = buildFlowEdges(nodes, edges).filter(
      (edge) => edge.relationshipType !== 'CONTAINS' && edge.source !== edge.target,
    );
    const incoming = new Map<string, string[]>();
    const outgoing = new Map<string, string[]>();
    for (const edge of links) {
      if (!incoming.has(edge.target)) incoming.set(edge.target, []);
      incoming.get(edge.target)!.push(edge.source);
      if (!outgoing.has(edge.source)) outgoing.set(edge.source, []);
      outgoing.get(edge.source)!.push(edge.target);
    }
    const walk = (adjacency: Map<string, string[]>) => {
      const distance = new Map<string, number>([[selectedAssetId, 0]]);
      const queue = [selectedAssetId];
      for (let index = 0; index < queue.length; index += 1) {
        const id = queue[index];
        const step = distance.get(id)!;
        if (step >= depth) continue;
        for (const next of adjacency.get(id) ?? []) {
          if (!distance.has(next)) {
            distance.set(next, step + 1);
            queue.push(next);
          }
        }
      }
      return distance;
    };
    const upstream = walk(incoming);
    const downstream = walk(outgoing);
    const levels = new Map<number, string[]>([[0, [selectedAssetId]]]);
    const cycles = new Set<string>();
    for (const id of new Set([...upstream.keys(), ...downstream.keys()])) {
      if (id === selectedAssetId) continue;
      const up = mode !== 'down' ? upstream.get(id) : undefined;
      const down = mode !== 'up' ? downstream.get(id) : undefined;
      if (up === undefined && down === undefined) continue;
      if (up !== undefined && down !== undefined) cycles.add(id);
      const level = up !== undefined && (down === undefined || up <= down) ? -up : (down as number);
      if (!levels.has(level)) levels.set(level, []);
      levels.get(level)!.push(id);
    }
    const columns: Column[] = [];
    const first = Math.min(...levels.keys(), mode === 'down' ? 0 : -1);
    const last = Math.max(...levels.keys(), mode === 'up' ? 0 : 1);
    for (let level = first; level <= last; level += 1) {
      if ((level !== 0 && mode === 'up' && level > 0) || (level !== 0 && mode === 'down' && level < 0)) {
        continue;
      }
      const items = (levels.get(level) ?? [])
        .map((id) => byId.get(id))
        .filter((node): node is LineageNode => Boolean(node))
        .sort((a, b) => a.display_name.localeCompare(b.display_name));
      columns.push({ level, items });
    }
    const shown = new Set(columns.flatMap((column) => column.items.map((node) => node.id)));
    return {
      columns,
      links: links.filter((edge) => shown.has(edge.source) && shown.has(edge.target)),
      total: shown.size,
      up: incoming.get(selectedAssetId)?.length ?? 0,
      down: outgoing.get(selectedAssetId)?.length ?? 0,
      cycles,
    };
  }, [nodes, edges, selectedAssetId, depth, mode]);

  useLayoutEffect(() => {
    const element = sheet.current;
    if (!element) return undefined;
    const update = () => {
      const box = element.getBoundingClientRect();
      const rects = new Map(
        [...element.querySelectorAll<HTMLElement>('[data-steel-node]')].map((item) => {
          const rect = item.getBoundingClientRect();
          return [
            item.dataset.steelNode ?? '',
            { x: rect.left - box.left, y: rect.top - box.top, w: rect.width, h: rect.height },
          ] as const;
        }),
      );
      const unique = new Map<string, Wire>();
      const lanes = lineageParallelOffsets(graph.links.map(edge => ({ from: edge.source, to: edge.target, kind: lineageEdgeKind(edge.relationshipType) })));
      for (const edge of graph.links) {
        const a = rects.get(edge.source);
        const b = rects.get(edge.target);
        if (!a || !b) continue;
        const kind = lineageEdgeKind(edge.relationshipType);
        const key = lineageBundleKey(edge.source, edge.target, kind);
        const previous = unique.get(key);
        if (previous) { previous.count++; continue; }
        const forward = b.x > a.x + 1;
        const same = Math.abs(a.x - b.x) < 1;
        const lane = (lanes.get(key) ?? 0) * (forward || same && b.y >= a.y ? 1 : -1);
        const x1 = a.x + (forward || same ? a.w : 0);
        const y1 = a.y + a.h / 2 + lane;
        const x2 = b.x + (forward ? 0 : b.w);
        const y2 = b.y + b.h / 2 + lane;
        const mid = same ? Math.max(x1, x2) + 16 : (x1 + x2) / 2;
        unique.set(key, {
          key, kind, count: 1,
          curve: `M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}`,
          active: edge.source === selectedAssetId || edge.target === selectedAssetId,
        });
      }
      setWires([...unique.values()]);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    for (const item of element.querySelectorAll('[data-steel-node]')) observer.observe(item);
    return () => observer.disconnect();
  }, [graph, selectedAssetId]);

  useLayoutEffect(() => {
    const view = viewport.current;
    const element = sheet.current;
    if (!view || !element) return;
    const target = element.querySelector<HTMLElement>('[data-current="true"]');
    if (target) {
      view.scrollLeft = Math.max(0, target.offsetLeft + target.offsetWidth / 2 - view.clientWidth / 2);
      view.scrollTop = 0;
    }
  }, [selectedAssetId, depth, mode]);

  return (
    <section className="sg">
      <div className="sg-tools">
        <div className="sg-toolgroup">
          <span>Глубина</span>
          {DEPTH_OPTIONS.map((value) => (
            <button key={value} type="button" aria-pressed={depth === value} onClick={() => chooseDepth(value)}>
              {value}
            </button>
          ))}
        </div>
        <div className="sg-toolgroup">
          {MODES.map(([id, label]) => (
            <button key={id} type="button" aria-pressed={mode === id} onClick={() => setMode(id)}>
              {label}
            </button>
          ))}
        </div>
        <span className="sg-count">{`${graph.total} объектов · ${graph.links.length} связей`}</span>
        <button type="button" className="sg-expand" aria-pressed={wide} onClick={() => setWide(!wide)}>
          {wide ? 'Вернуть панели' : 'Развернуть граф'}
        </button>
      </div>
      <div className="sg-context">
        <span>{`${graph.up} источников · ${graph.down} потребителей (прямые связи)`}</span>
        <LineageEdgeLegend dark={dark} kinds={[...new Set(graph.links.map(edge => lineageEdgeKind(edge.relationshipType)))]}/>
      </div>
      <div className="sg-viewport" ref={viewport}>
        <div
          className="sg-sheet"
          ref={sheet}
          style={{ '--columns': graph.columns.length } as CSSProperties}
        >
          <svg className="sg-wires" aria-hidden="true">
            <defs>
              {LINEAGE_KINDS.flatMap(kind => [false, true].map(active => {
                const style = lineageEdgeStyle(kind, dark, active);
                return <marker key={markerId(kind, active)} id={markerId(kind, active)} viewBox="0 0 8 8" refX={8} refY={4} markerWidth={style.head} markerHeight={style.head} markerUnits="userSpaceOnUse" orient="auto">
                  <path d="M0 0 L8 4 L0 8 Z" style={{ fill: style.color, stroke: 'none' }}/>
                </marker>;
              }))}
            </defs>
            {[...wires].sort((a, b) => Number(a.active) - Number(b.active)).map(wire => {
              const style = lineageEdgeStyle(wire.kind, dark, wire.active, wire.count);
              return <g key={wire.key} opacity={style.opacity}>
                {wire.active && <path d={wire.curve} fill="none" stroke={style.casing} strokeWidth={style.width + 2.2} strokeDasharray={style.dash.join(' ')} strokeLinecap="round"/>}
                <path d={wire.curve} fill="none" stroke={style.color} strokeWidth={style.width} strokeDasharray={style.dash.join(' ')} strokeLinecap="round" markerEnd={`url(#${markerId(wire.kind, wire.active)})`}/>
              </g>;
            })}
          </svg>
          {graph.columns.map((column) => (
            <div key={column.level} className={`sg-column ${column.level === 0 ? 'center' : ''}`}>
              <header>
                <span className="sg-kicker">
                  {column.level === 0 ? 'ВЫБРАНО' : column.level < 0 ? 'ОТКУДА' : 'КУДА'}
                </span>
                <strong>
                  {column.level === 0
                    ? 'Выбранный объект'
                    : column.level < 0
                      ? `Источники · ${-column.level}`
                      : `Потребители · ${column.level}`}
                </strong>
                <span className="sg-colcount">{column.items.length}</span>
              </header>
              {column.items.length ? (
                column.items.map((node) => (
                  <button
                    key={node.id}
                    type="button"
                    className={`sg-node ${column.level === 0 ? 'selected' : ''}`}
                    data-steel-node={node.id}
                    data-current={column.level === 0 ? 'true' : undefined}
                    title={node.qualified_name}
                    disabled={Boolean(node.unresolved)}
                    onClick={() => {
                      if (node.id !== selectedAssetId && !node.unresolved) onFocusNode(node.id);
                    }}
                  >
                    <span className="sg-type">
                      <i className={`sg-symbol ${node.asset_type}`} />
                      {ruCardType(node.asset_type)}
                      {node.traits?.includes('dbt_managed') && (
                        <span className="sg-dbt-badge" title="Объект создаётся или обновляется dbt">dbt</span>
                      )}
                      {graph.cycles.has(node.id) ? ' · цикл' : ''}
                    </span>
                    <strong>{node.name || node.display_name}</strong>
                    <span className="sg-schema">
                      {nodeSubtitle(node)}
                    </span>
                  </button>
                ))
              ) : (
                <div className="sg-empty">Нет известных связей</div>
              )}
            </div>
          ))}
        </div>
      </div>
      <footer className="sg-footer">
        Нажмите на объект, чтобы увидеть его связи. Глубина — число шагов от выбранного объекта.
      </footer>
    </section>
  );
});

export default SteelLineageGraph;
