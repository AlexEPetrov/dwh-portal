import { getAssetLineage, listAssets, type AssetListItem, type LineageNode } from '@shared/api/generated';
import {
  mergeLineageGraphs,
  nodeDescription,
  schemaSelectionExport,
  withNodeDescription,
  type LineageGraphParts,
} from './lineageExport';

export type SelectedSchema = {
  database: string;
  schema: string;
  display_name: string;
};

export type SelectedRelation = {
  id: string;
  asset_type: 'TABLE' | 'VIEW' | 'MATERIALIZED_VIEW';
  database: string;
  schema: string;
  display_name: string;
  name: string;
  qualified_name: string;
  description?: string | null;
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

const toNode = (item: AssetListItem): LineageNode => withNodeDescription({
  id: item.id,
  asset_type: item.asset_type,
  qualified_name: item.qualified_name,
  name: item.name,
  display_name: item.display_name,
  database: item.database,
  schema_name: item.schema_name,
}, item.description);

const requirePlace = (label: string, database: string, schema: string) => {
  const db = database.trim();
  const name = schema.trim();
  if (!db || !name) {
    throw new Error(`У «${label}» не указаны база и имя схемы`);
  }
  return { database: db, schema: name };
};

/**
 * Tables and views of the selected schemas, plus individually selected tables
 * and views. A picked relation adds its schema with only the picked objects.
 */
export const loadSchemaExportGraph = async (
  schemas: readonly SelectedSchema[],
  relations: readonly SelectedRelation[] = [],
): Promise<LineageGraphParts & { title: string }> => {
  const roots = schemas.map((schema) => {
    const place = requirePlace(schema.display_name, schema.database, schema.schema);
    return { ...place, display_name: schema.display_name || `${place.database}.${place.schema}` };
  });
  const fullKeys = new Set(roots.map((root) => JSON.stringify([root.database, root.schema])));
  const partial: SelectedRelation[] = [];
  for (const relation of relations) {
    const place = requirePlace(relation.display_name, relation.database, relation.schema);
    if (fullKeys.has(JSON.stringify([place.database, place.schema]))) continue;
    partial.push({ ...relation, ...place });
  }
  const listed: LineageNode[] = [];
  for (const root of roots) {
    const items = await listRelations(root.database, root.schema);
    for (const item of items) listed.push(toNode(item));
  }
  for (const relation of partial) {
    listed.push(withNodeDescription({
      id: relation.id,
      asset_type: relation.asset_type,
      qualified_name: relation.qualified_name,
      name: relation.name,
      display_name: relation.display_name,
      database: relation.database,
      schema_name: relation.schema,
    }, relation.description));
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
    const described = existing
      ? {
          ...existing,
          database: existing.database?.trim() ? existing.database : member.database,
          schema_name: existing.schema_name?.trim() ? existing.schema_name : member.schema_name,
        }
      : member;
    nodes.set(member.id, withNodeDescription(described, nodeDescription(member) ?? nodeDescription(existing)));
  }
  const partialRoots = new Map<string, { database: string; schema: string; onlyIds: string[]; names: string[] }>();
  for (const relation of partial) {
    const key = JSON.stringify([relation.database, relation.schema]);
    const root = partialRoots.get(key) ?? {
      database: relation.database,
      schema: relation.schema,
      onlyIds: [],
      names: [],
    };
    root.onlyIds.push(relation.id);
    root.names.push(relation.display_name);
    partialRoots.set(key, root);
  }
  const graph = schemaSelectionExport(
    [...nodes.values()],
    merged.edges,
    merged.unresolved_targets,
    [...roots, ...partialRoots.values()],
  );
  const partialTitles = [...partialRoots.values()].map(
    (root) => `${root.database}.${root.schema} · ${root.names.join(', ')}`,
  );
  return {
    ...graph,
    collector_freshness: merged.collector_freshness,
    title: [...roots.map((root) => root.display_name), ...partialTitles].join(', '),
  };
};
