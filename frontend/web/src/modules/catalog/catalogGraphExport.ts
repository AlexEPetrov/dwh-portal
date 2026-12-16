import type { LineageNode } from '@shared/api/generated';
import { downloadLineageExport, type LineageGraphParts } from './lineageExport';
import { scopePanorama, scopeSchemaFlow } from './lineagePanoramaModel';

export const scopeCatalogExport = (data: LineageGraphParts, selected?: LineageNode) => {
  const scoped = !selected ? data : selected.asset_type === 'SCHEMA'
    ? scopeSchemaFlow(data.nodes, data.edges, selected)
    : scopePanorama(data.nodes, data.edges, selected.id, 'both', true);
  const rootId = selected?.asset_type === 'SCHEMA' && 'rootId' in scoped ? scoped.rootId as string : selected?.id;
  const ids = new Set(scoped.nodes.map(n => n.id));
  const unresolved = data.unresolved_targets.filter(target => ids.has(target.asset_id));
  return { nodes: scoped.nodes, edges: scoped.edges, unresolved_targets: unresolved,
    collector_freshness: data.collector_freshness, rootId };
};

/** All views use the same offline payload contract; only their scope differs. */
export const exportCatalogGraph = (title: string, graph: LineageGraphParts, rootId?: string | null) => {
  const ids = new Set(graph.nodes.map(node => node.id));
  return downloadLineageExport({
    title,
    asset_id: rootId && ids.has(rootId) ? rootId : null,
    nodes: graph.nodes,
    edges: graph.edges.filter(edge => ids.has(edge.from_asset_id) && ids.has(edge.to_asset_id)),
    unresolved_targets: graph.unresolved_targets.filter(target => ids.has(target.asset_id)),
    collector_freshness: graph.collector_freshness,
  });
};
