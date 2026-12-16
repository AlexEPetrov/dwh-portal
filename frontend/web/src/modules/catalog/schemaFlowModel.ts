import type { LineageEdge, LineageNode } from '@shared/api/generated';

const relations = new Set(['TABLE', 'VIEW', 'MATERIALIZED_VIEW']);
const schemaKey = (n: LineageNode) => n.schema_name?.trim()
  ? JSON.stringify([n.database?.trim() ?? '', n.schema_name.trim()]) : undefined;
const cmp = (a: LineageNode, b: LineageNode) => a.display_name.localeCompare(b.display_name, 'ru') || a.id.localeCompare(b.id);
type DirectedLink = { source: string; target: string; relationshipType: string };
export type SchemaFlowGroup = { key: string; label: string; schemaId?: string; items: LineageNode[] };
export type SchemaFlowLevel = { level: number; groups: SchemaFlowGroup[]; count: number };

/** Traverse real object dependencies, never a graph collapsed by schema.
 * Technical hops do not advance consumer level; each external relation does.
 * Membership is not a dependency. All members of the chosen schema are seeds.
 */
export function buildSchemaFlow(nodes: readonly LineageNode[], edges: readonly LineageEdge[], links: readonly DirectedLink[], schemaId: string) {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const root = byId.get(schemaId);
  const schemas = new Map<string, LineageNode>();
  for (const n of nodes) {
    const key = schemaKey(n);
    if (n.asset_type === 'SCHEMA' && key && !schemas.has(key)) schemas.set(key, n);
  }
  const owners = new Map<string, LineageNode>();
  for (const e of edges) {
    if (e.relationship_type !== 'CONTAINS') continue;
    const from = byId.get(e.from_asset_id), to = byId.get(e.to_asset_id);
    if (from?.asset_type === 'SCHEMA' && to && relations.has(to.asset_type)) owners.set(to.id, from);
  }
  const owner = (n: LineageNode) => owners.get(n.id) ?? schemas.get(schemaKey(n) ?? '');
  const rootKey = root && schemaKey(root);
  const members = root?.asset_type === 'SCHEMA' ? nodes.filter(n => {
    if (!relations.has(n.asset_type)) return false;
    const o = owner(n);
    if (o) return o.id === schemaId || Boolean(rootKey && schemaKey(o) === rootKey);
    return Boolean(rootKey && schemaKey(n) === rootKey);
  }).sort(cmp) : [];
  const seeds = new Set(members.map(n => n.id));
  const incoming = new Map<string, string[]>(), outgoing = new Map<string, string[]>();
  const add = (map: Map<string, string[]>, key: string, value: string) => {
    const list = map.get(key) ?? []; list.push(value); map.set(key, list);
  };
  for (const e of links) {
    if (e.relationshipType === 'CONTAINS' || e.source === e.target) continue;
    const a = byId.get(e.source), b = byId.get(e.target);
    // Schema headers are navigation entities; crossing one would bridge unrelated tables.
    if (!a || !b || a.asset_type === 'SCHEMA' || b.asset_type === 'SCHEMA') continue;
    add(outgoing, a.id, b.id); add(incoming, b.id, a.id);
  }
  // Bucketed 0/1 shortest paths. Zero-cost technical hops stay in the current bucket.
  const walk = (adj: Map<string, string[]>) => {
    const distance = new Map<string, number>();
    const buckets: string[][] = [[...seeds]];
    for (const id of seeds) distance.set(id, 0);
    for (let depth = 0; depth < buckets.length; depth++) {
      const bucket = buckets[depth] ?? [];
      for (let i = 0; i < bucket.length; i++) {
        const id = bucket[i];
        if (distance.get(id) !== depth) continue;
        for (const next of adj.get(id) ?? []) {
          const cost = !seeds.has(next) && relations.has(byId.get(next)!.asset_type) ? 1 : 0;
          const d = depth + cost;
          if ((distance.get(next) ?? Infinity) <= d) continue;
          distance.set(next, d);
          (buckets[d] ??= []).push(next);
        }
      }
    }
    return distance;
  };
  const upstream = walk(incoming), downstream = walk(outgoing);
  const groups = (items: LineageNode[]): SchemaFlowGroup[] => {
    const result = new Map<string, SchemaFlowGroup>();
    for (const n of items.sort(cmp)) {
      const o = relations.has(n.asset_type) ? owner(n) : undefined;
      const key = relations.has(n.asset_type) ? `schema:${o?.id ?? schemaKey(n) ?? 'unknown'}` : `type:${n.asset_type}`;
      const label = o ? [o.database, o.schema_name].filter(Boolean).join('.') || o.display_name
        : relations.has(n.asset_type) ? [n.database, n.schema_name].filter(Boolean).join('.') || 'Схема не определена' : n.asset_type;
      let group = result.get(key);
      if (!group) { group = { key, label, schemaId: o?.id, items: [] }; result.set(key, group); }
      group.items.push(n);
    }
    return [...result.values()].sort((a,b) => a.label.localeCompare(b.label,'ru') || a.key.localeCompare(b.key));
  };
  const sourceNodes: LineageNode[] = [];
  for (const id of upstream.keys()) {
    if (seeds.has(id)) continue;
    const n = byId.get(id)!;
    // Include data sources, upstream relations, and technical origins without known input.
    if (relations.has(n.asset_type) || n.asset_type === 'DATA_SOURCE' || !(incoming.get(id)?.length)) sourceNodes.push(n);
  }
  const byLevel = new Map<number, LineageNode[]>();
  for (const [id, depth] of downstream) {
    if (!depth || seeds.has(id)) continue;
    const n = byId.get(id)!;
    if (!relations.has(n.asset_type)) continue;
    const list = byLevel.get(depth) ?? []; list.push(n); byLevel.set(depth,list);
  }
  const levels: SchemaFlowLevel[] = [...byLevel].sort((a,b)=>a[0]-b[0]).map(([level,items])=>({level,groups:groups(items),count:items.length}));
  return { root, members, sources: groups(sourceNodes), sourceCount: sourceNodes.length, levels,
    consumerCount: levels.reduce((n,l)=>n+l.count,0) };
}
