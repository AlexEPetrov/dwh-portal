/** Shared semantic presentation for all lineage renderers. Selection never changes kind. */
export const LINEAGE_KINDS = ['flow', 'dependency', 'structure', 'unknown'] as const;
export type LineageEdgeKind = typeof LINEAGE_KINDS[number];
export const LINEAGE_EDGE_LEGEND = {
  flow: { label: 'Поток данных', light: '#087F83', dark: '#55C7C4', dash: [] },
  dependency: { label: 'Логическая зависимость', light: '#AD741C', dark: '#EBC078', dash: [7, 4] },
  structure: { label: 'Принадлежность', light: '#8BA6C1', dark: '#587DA8', dash: [2, 3] },
  unknown: { label: 'Неизвестный тип связи', light: '#778697', dark: '#A5B3C4', dash: [2, 4] },
} as const satisfies Record<LineageEdgeKind, { label: string; light: string; dark: string; dash: readonly number[] }>;

export function lineageEdgeKind(relationship: string): LineageEdgeKind {
  switch (relationship) {
    case 'EXTRACTS_TO': case 'READS_FROM': case 'WRITES_TO': return 'flow';
    case 'DERIVED_FROM': return 'dependency';
    case 'CONTAINS': return 'structure';
    default: return 'unknown';
  }
}
export function lineageEdgeStyle(kind: LineageEdgeKind, dark: boolean, active: boolean, count = 1, opacity = 1) {
  const entry = LINEAGE_EDGE_LEGEND[kind];
  const weight = Math.sqrt(Math.max(1, Number.isFinite(count) ? count : 1));
  return {
    color: dark ? entry.dark : entry.light,
    casing: dark ? '#172638' : '#F8FAFC',
    width: active ? Math.min(4.2, 2.65 + weight * .28) : Math.min(2.1, .55 + weight * .20),
    head: active ? 9 : 5,
    dash: [...entry.dash],
    opacity: active ? 1 : .72 * Math.max(0, Math.min(1, opacity)),
  };
}
/** Never merge different semantic classes into one misleading wire. */
export const lineageBundleKey = (from: string, to: string, kind: LineageEdgeKind) => JSON.stringify([from, to, kind]);
export type LineageBundle = { from: string; to: string; kind: LineageEdgeKind };
/** Parallel classes use deterministic lanes. Reverse-direction lanes also separate. */
export function lineageParallelOffsets(bundles: readonly LineageBundle[]): Map<string, number> {
  const groups = new Map<string, Map<string, LineageBundle>>();
  for (const b of bundles) {
    const pair = JSON.stringify([b.from, b.to].sort());
    const group = groups.get(pair) ?? new Map<string, LineageBundle>();
    group.set(lineageBundleKey(b.from, b.to, b.kind), b);
    groups.set(pair, group);
  }
  const result = new Map<string, number>();
  for (const group of groups.values()) {
    const ordered = [...group].sort((a, b) => LINEAGE_KINDS.indexOf(a[1].kind) - LINEAGE_KINDS.indexOf(b[1].kind) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    ordered.forEach(([key, b], i) => result.set(key, (i - (ordered.length - 1) / 2) * 5 * (b.from <= b.to ? 1 : -1)));
  }
  return result;
}
