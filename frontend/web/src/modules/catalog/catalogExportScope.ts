import type { LineageNode } from '@shared/api/generated';
import type { LineageGraphParts } from './lineageExport';
import { scopePanorama } from './lineagePanoramaModel';

const DATABASE_TYPES = new Set(['DATABASE', 'SCHEMA', 'TABLE', 'VIEW', 'MATERIALIZED_VIEW']);
export const isSourceContextNode = (node: { asset_type: string }) => !DATABASE_TYPES.has(node.asset_type);
export const hasSourceContext = (nodes: readonly { asset_type: string }[]) => nodes.some(isSourceContextNode);

const schemaKey = (node: LineageNode) => JSON.stringify([node.database?.trim() ?? '', node.schema_name?.trim() ?? '']);

/** Expand a selected DB scope with its real source/process/storage context.
 * Never traverse an unselected DB relation to reach another branch. Start from
 * the actual raw graph, not its projected (possibly synthetic) business edges.
 */
export const includeExportSources = (data: LineageGraphParts, scope: readonly LineageNode[]): LineageGraphParts => {
  const raw = new Map(data.nodes.map(node => [node.id, node]));
  const schemas = new Map(data.nodes.filter(node => node.asset_type === 'SCHEMA').map(node => [schemaKey(node), node]));
  const selected = new Set<string>();
  for (const node of scope) {
    const native = raw.get(node.id) ?? (node.asset_type === 'SCHEMA' ? schemas.get(schemaKey(node)) : undefined);
    const id = native?.id ?? node.id;
    if (!raw.has(id)) raw.set(id, node);
    selected.add(id);
  }
  const candidates = [...raw.values()].filter(node => selected.has(node.id) || isSourceContextNode(node));
  const [root, ...members] = selected;
  const graph = root ? scopePanorama(candidates, data.edges, root, 'both', false, members) : { nodes: [], edges: [] };
  const ids = new Set(graph.nodes.map(node => node.id));
  return { ...graph, collector_freshness: data.collector_freshness,
    unresolved_targets: data.unresolved_targets.filter(target => ids.has(target.asset_id)) };
};
