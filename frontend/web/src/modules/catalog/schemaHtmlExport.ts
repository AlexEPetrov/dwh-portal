import { getAssetLineage, listAssets, type AssetListItem, type LineageNode } from '@shared/api/generated';
import {
  mergeLineageGraphs,
  schemaSelectionExport,
  type LineageGraphParts,
  type SchemaExportRoot,
} from './lineageExport';

export type SelectedSchema = SchemaExportRoot & {
  display_name: string;
};

const PAGE_SIZE = 200;
const LINEAGE_BATCH = 6;
const RELATION_TYPES = 'TABLE,VIEW,MATERIALIZED_VIEW';

const listRelations = async (database: string, schema: string) => {
  const items: AssetListItem[] = [];
  let page = 1;
  for (;;) {
    const response = await listAssets({
      database,
      schema,
      type: RELATION_TYPES,
      status: 'active',
      page,
      pageSize: PAGE_SIZE,
    });
    items.push(...response.items);
    if (response.items.length === 0 || items.length >= response.total) break;
    page += 1;
  }
  return items;
};

const toNode = (item: AssetListItem): LineageNode => ({
  id: item.id,
  asset_type: item.asset_type,
  qualified_name: item.qualified_name,
  name: item.name,
  display_name: item.display_name,
  database: item.database,
  schema_name: item.schema_name,
});

/** Tables and views of the selected schemas, with schemas as the virtual sources. */
export const loadSchemaExportGraph = async (
  schemas: readonly SelectedSchema[],
): Promise<LineageGraphParts & { title: string }> => {
  const roots = schemas.map((schema) => {
    const database = schema.database.trim();
    const name = schema.schema.trim();
    if (!database || !name) {
      throw new Error(`У схемы «${schema.display_name}» не указаны база и имя схемы`);
    }
    return { database, schema: name, display_name: schema.display_name || `${database}.${name}` };
  });
  const listed: LineageNode[] = [];
  for (const root of roots) {
    const items = await listRelations(root.database, root.schema);
    for (const item of items) listed.push(toNode(item));
  }
  const members = [...new Map(listed.map((node) => [node.id, node])).values()];
  const graphs = [];
  for (let index = 0; index < members.length; index += LINEAGE_BATCH) {
    const batch = members.slice(index, index + LINEAGE_BATCH);
    graphs.push(...await Promise.all(batch.map((node) => getAssetLineage({ assetId: node.id }))));
  }
  const merged = mergeLineageGraphs(graphs);
  const nodes = new Map(merged.nodes.map((node) => [node.id, node]));
  for (const member of members) {
    const existing = nodes.get(member.id);
    nodes.set(member.id, existing
      ? {
          ...existing,
          database: existing.database?.trim() ? existing.database : member.database,
          schema_name: existing.schema_name?.trim() ? existing.schema_name : member.schema_name,
        }
      : member);
  }
  const graph = schemaSelectionExport(
    [...nodes.values()],
    merged.edges,
    merged.unresolved_targets,
    roots,
  );
  return {
    ...graph,
    collector_freshness: merged.collector_freshness,
    title: roots.map((root) => root.display_name).join(', '),
  };
};
