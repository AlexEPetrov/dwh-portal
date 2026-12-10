import type { FreshnessItem, LineageEdge, LineageNode, UnresolvedTarget } from '@shared/api/generated';
import { flowEndpoints } from './components/lineageFlow';
import type { LineageExportPayload } from './lineageSnapshot';

/** Load steps omitted from the business HTML graph. */
const HIDDEN_EXPORT_TYPES = new Set(['PROCESS', 'STORAGE_LOCATION']);

/** Placeholder in the viewer template. Replaced with the snapshot JSON at download time. */
export const LINEAGE_EXPORT_TOKEN = '__LINEAGE_EXPORT_PAYLOAD__';

const quotedToken = `"${LINEAGE_EXPORT_TOKEN}"`;

export const lineageExportFileName = (title: string) => {
  const safe = title
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return `${safe || 'lineage'}.html`;
};

/** Insert the snapshot into the self-contained viewer. The token is a quoted string. */
export const renderLineageExportHtml = (template: string, payload: LineageExportPayload) => {
  if (!template.includes(quotedToken)) {
    throw new Error('Шаблон HTML-графа недоступен');
  }
  const json = JSON.stringify(payload).replace(/</g, '\\u003c');
  return template.split(quotedToken).join(json);
};

export type LineageGraphParts = {
  nodes: LineageNode[];
  edges: LineageEdge[];
  unresolved_targets: UnresolvedTarget[];
  collector_freshness: FreshnessItem[];
};

export const mergeLineageGraphs = (graphs: readonly LineageGraphParts[]): LineageGraphParts => {
  const nodes = new Map<string, LineageNode>();
  const edges = new Map<string, LineageEdge>();
  const unresolved = new Map<string, UnresolvedTarget>();
  const freshness = new Map<string, FreshnessItem>();
  for (const graph of graphs) {
    for (const node of graph.nodes) nodes.set(node.id, node);
    for (const edge of graph.edges) edges.set(edge.id, edge);
    for (const target of graph.unresolved_targets) unresolved.set(target.asset_id, target);
    for (const item of graph.collector_freshness) freshness.set(item.collector_name, item);
  }
  return {
    nodes: [...nodes.values()],
    edges: [...edges.values()],
    unresolved_targets: [...unresolved.values()],
    collector_freshness: [...freshness.values()],
  };
};

const flowNext = (nodes: LineageNode[], edges: LineageEdge[]) => {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const next = new Map<string, string[]>();
  for (const edge of edges) {
    const ends = flowEndpoints(edge, byId);
    if (!ends) continue;
    const children = next.get(ends.left.id) ?? [];
    children.push(ends.right.id);
    next.set(ends.left.id, children);
  }
  return { byId, next };
};

const reachableIds = (rootIds: readonly string[], next: Map<string, string[]>, byId: Map<string, LineageNode>) => {
  const seen = new Set<string>();
  const queue: string[] = [];
  for (const id of rootIds) {
    if (!byId.has(id) || seen.has(id)) continue;
    seen.add(id);
    queue.push(id);
  }
  while (queue.length) {
    const current = queue.shift();
    if (!current) continue;
    for (const child of next.get(current) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      queue.push(child);
    }
  }
  return seen;
};

/**
 * Business HTML graph. PROCESS and STORAGE_LOCATION drop out, and the
 * extraction source connects straight on to the tables and views behind them.
 * With root ids, only the downstream of those objects is kept.
 */
export const businessLineageExport = (
  nodes: LineageNode[],
  edges: LineageEdge[],
  unresolvedTargets: readonly UnresolvedTarget[],
  rootIds: readonly string[] = [],
): Pick<LineageGraphParts, 'nodes' | 'edges' | 'unresolved_targets'> => {
  const flow = flowNext(nodes, edges);
  const scope = rootIds.length ? reachableIds(rootIds, flow.next, flow.byId) : new Set(nodes.map((node) => node.id));
  const scopedNodes = nodes.filter((node) => scope.has(node.id));
  const scopedEdges = edges.filter((edge) => scope.has(edge.from_asset_id) && scope.has(edge.to_asset_id));
  const hidden = new Set(scopedNodes.filter((node) => HIDDEN_EXPORT_TYPES.has(node.asset_type)).map((node) => node.id));
  const visible = scopedNodes.filter((node) => !hidden.has(node.id));
  const visibleIds = new Set(visible.map((node) => node.id));
  const scopedFlow = flowNext(scopedNodes, scopedEdges);
  const kept: LineageEdge[] = [];
  const seen = new Set<string>();
  const remember = (edge: LineageEdge, from: string, to: string) => {
    const key = `${from}->${to}`;
    if (seen.has(key) || !visibleIds.has(from) || !visibleIds.has(to)) return;
    seen.add(key);
    kept.push(edge);
  };
  for (const edge of scopedEdges) {
    const ends = flowEndpoints(edge, scopedFlow.byId);
    if (!ends || hidden.has(ends.left.id) || hidden.has(ends.right.id)) continue;
    remember(edge, ends.left.id, ends.right.id);
  }
  for (const node of visible) {
    const queue = [...(scopedFlow.next.get(node.id) ?? [])];
    const visited = new Set<string>([node.id]);
    while (queue.length) {
      const current = queue.shift();
      if (!current || visited.has(current)) continue;
      visited.add(current);
      if (!hidden.has(current)) {
        remember({
          id: `business:${node.id}:${current}`,
          from_asset_id: node.id,
          to_asset_id: current,
          relationship_type: 'EXTRACTS_TO',
        }, node.id, current);
        continue;
      }
      for (const child of scopedFlow.next.get(current) ?? []) queue.push(child);
    }
  }
  return {
    nodes: visible,
    edges: kept,
    unresolved_targets: unresolvedTargets.filter((target) => visibleIds.has(target.asset_id)),
  };
};

export const lineageExportTemplateUrl = () => {
  const base = import.meta.env.BASE_URL || '/';
  return `${base}${base.endsWith('/') ? '' : '/'}lineage-export.html`;
};
