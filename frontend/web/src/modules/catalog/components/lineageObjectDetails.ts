import type { AssetDetailResponse, LineageNode } from '@shared/api/generated';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isCatalogObject = (node: LineageNode) =>
  UUID.test(node.id) && !node.unresolved && !node.qualified_name.startsWith('unresolved:');

/** A projected schema may have a synthetic id; match only explicit catalog membership. */
export const catalogDetailId = (node: LineageNode, catalog: readonly LineageNode[]): string | undefined => {
  if (node.unresolved || node.qualified_name.startsWith('unresolved:')) return undefined;
  const exact = catalog.find(item => item.id === node.id && isCatalogObject(item));
  if (exact) return exact.id;
  if (node.asset_type !== 'SCHEMA' || !node.database || !node.schema_name) return undefined;
  const matches = catalog.filter(item => item.asset_type === 'SCHEMA' && isCatalogObject(item)
    && item.database === node.database && item.schema_name === node.schema_name);
  return matches.length === 1 ? matches[0].id : undefined;
};

/** Zero is a valid measurement; missing, invalid or stale values are not. */
export const objectSize = (id: string, detail?: AssetDetailResponse): number | undefined => {
  if (detail?.id !== id || detail.attributes.unresolved === true) return undefined;
  const bytes = detail.metrics.total_bytes;
  return typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0 ? bytes : undefined;
};
