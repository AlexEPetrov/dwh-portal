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

/** Source-oriented Atlas is a projection, not the whole DB inventory.
 * Walk upstream and downstream independently from technical assets, then add
 * only the schemas owning reached relations. Membership cannot create a flow
 * or pull unrelated tables from the same schema into this view.
 */
export const scopeSourceAtlas = (data: Pick<LineageGraphParts, 'nodes' | 'edges'>): Pick<LineageGraphParts, 'nodes' | 'edges'> => {
  const seeds = data.nodes.filter(isSourceContextNode).map(node => node.id);
  const [root, ...others] = seeds;
  if (!root) return { nodes: [], edges: [] };
  const flowTypes = new Set(['EXTRACTS_TO', 'READS_FROM', 'WRITES_TO', 'DERIVED_FROM']);
  const flows = data.edges.filter(edge => flowTypes.has(edge.relationship_type));
  const scoped = scopePanorama(data.nodes, flows, root, 'both', false, others, false);
  const kept = new Set(scoped.nodes.map(node => node.id));
  const byId = new Map(data.nodes.map(node => [node.id, node]));
  const relations = new Set(['TABLE', 'VIEW', 'MATERIALIZED_VIEW']);
  const reachedRelations = scoped.nodes.filter(node => relations.has(node.asset_type));
  const reachedIds = new Set(reachedRelations.map(node => node.id));
  const explicitOwners = new Set<string>();
  for (const edge of data.edges) {
    if (edge.relationship_type !== 'CONTAINS' || !reachedIds.has(edge.to_asset_id)) continue;
    if (byId.get(edge.from_asset_id)?.asset_type !== 'SCHEMA') continue;
    kept.add(edge.from_asset_id);
    explicitOwners.add(edge.to_asset_id);
  }
  const ownerKeys = new Set(reachedRelations.filter(node => !explicitOwners.has(node.id) &&
    node.database?.trim() && node.schema_name?.trim()).map(node => schemaKey(node)));
  const unspecified = reachedRelations.some(node => !explicitOwners.has(node.id) &&
    (!node.database?.trim() || !node.schema_name?.trim()));
  for (const node of data.nodes) {
    if (node.asset_type !== 'SCHEMA') continue;
    if (ownerKeys.has(schemaKey(node)) || (unspecified && node.id === 'schema:unspecified')) kept.add(node.id);
  }
  return {
    nodes: data.nodes.filter(node => kept.has(node.id)),
    edges: data.edges.filter(edge => kept.has(edge.from_asset_id) && kept.has(edge.to_asset_id)),
  };
};
