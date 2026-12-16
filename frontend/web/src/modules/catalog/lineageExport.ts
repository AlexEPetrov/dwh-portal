import type { FreshnessItem, LineageEdge, LineageNode, UnresolvedTarget } from '@shared/api/generated';
import { flowEndpoints } from './components/lineageFlow';
import { includeExportSources, isSourceContextNode } from './catalogExportScope';
import { scopePanorama } from './lineagePanoramaModel';
import { lineagePaths } from './lineagePaths';
import type { LineageExportPayload } from './lineageSnapshot';

/** Relations kept in the business HTML graph. Sources, loaders and storage drop out. */
const RELATION_TYPES = new Set(['TABLE', 'VIEW', 'MATERIALIZED_VIEW']);

/** Catalog description carried on an export node. The lineage API does not return it. */
export const nodeDescription = (node: object | null | undefined): string | null => {
  if (!node || !('description' in node)) return null;
  const value = (node as { description?: unknown }).description;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
};

export const withNodeDescription = (node: LineageNode, description?: string | null): LineageNode => {
  const text = description?.trim();
  if (!text) return node;
  return Object.assign({}, node, { description: text });
};

const decodeOnce = (value: string) => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

/** A plain name, a JSON array of names, or `{"object":[...]}`. */
const expandObjectValue = (value: string): string[] => {
  const text = value.trim();
  if (!text) return [];
  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.flatMap((item) => (typeof item === 'string' ? expandObjectValue(item) : []));
      }
      if (parsed && typeof parsed === 'object' && 'object' in parsed) {
        const listed = (parsed as { object?: unknown }).object;
        if (typeof listed === 'string') return expandObjectValue(listed);
        if (Array.isArray(listed)) {
          return listed.flatMap((item) => (typeof item === 'string' ? expandObjectValue(item) : []));
        }
      }
    } catch {
      return [text];
    }
  }
  return [text];
};

const objectKeysFrom = (raw: string): string[] => {
  const params = new URLSearchParams(raw.replace(/^\?/, '').replace(/^#/, ''));
  return [...params.getAll('object'), ...params.getAll('object[]')].flatMap(expandObjectValue);
};

const readObjectKeys = (raw: string): string[] => {
  const text = decodeOnce(raw.replace(/^\?/, '').replace(/^#/, '').trim());
  if (!text || text.startsWith('/')) return [];
  if (text.startsWith('[') || text.startsWith('{')) return expandObjectValue(text);
  if (text.includes('=')) return objectKeysFrom(text);
  return [text];
};

/** Every `object` value. Repeated parameters, `object[]`, or a JSON array are one link's list. */
export const exportObjectKeys = (search: string, hash: string): string[] => {
  const fromQuery = readObjectKeys(search);
  if (fromQuery.length) return fromQuery;
  return readObjectKeys(hash);
};

/** `?object=` or `#object=` from a page that links to this file. A bare hash is the same key. */
export const exportObjectKey = (search: string, hash: string): string | null =>
  exportObjectKeys(search, hash)[0] ?? null;

export const findExportNode = (nodes: readonly LineageNode[], objectKey: string): LineageNode | null => {
  const needle = objectKey.trim();
  if (!needle) return null;
  const lower = needle.toLocaleLowerCase('ru-RU');
  const same = (value: string | null | undefined) =>
    value === needle || (value ?? '').toLocaleLowerCase('ru-RU') === lower;
  return nodes.find((node) => node.id === needle)
    ?? nodes.find((node) => same(node.qualified_name))
    ?? nodes.find((node) => same(node.display_name))
    ?? null;
};

/** Where the file opens. A schema opens its panorama; a table or view opens that object. */
export const exportOpenPath = (nodes: readonly LineageNode[], objectKey: string | null): string => {
  if (!objectKey?.trim()) return lineagePaths.overview;
  const node = findExportNode(nodes, objectKey);
  if (!node) return lineagePaths.overview;
  const id = encodeURIComponent(node.id);
  return node.asset_type === 'SCHEMA' ? `/lineage/panorama/${id}` : `/lineage/${id}`;
};

export type ExportOpenPlan = {
  path: string;
  /** Relation ids kept in the panorama. Null shows every member of the opened schema. */
  panoramaMemberIds: readonly string[] | null;
  missing: readonly string[];
};

/**
 * One object opens that object. A schema plus objects, or several objects,
 * opens the schema panorama limited to those objects. Each link carries its own list.
 */
export const exportOpenPlan = (
  nodes: readonly LineageNode[],
  edges: readonly LineageEdge[],
  search: string,
  hash: string,
): ExportOpenPlan => {
  const keys = exportObjectKeys(search, hash);
  if (!keys.length) {
    return { path: lineagePaths.overview, panoramaMemberIds: null, missing: [] };
  }
  const resolved = keys.map((key) => ({ key, node: findExportNode(nodes, key) }));
  const missing = resolved.filter((item) => !item.node).map((item) => item.key);
  const found = resolved.flatMap((item) => (item.node ? [item.node] : []));
  if (keys.length <= 1) {
    return {
      path: exportOpenPath(nodes, found[0]?.id ?? keys[0] ?? null),
      panoramaMemberIds: null,
      missing,
    };
  }
  const relations = found.filter((node) => RELATION_TYPES.has(node.asset_type));
  const namedSchema = found.find((node) => node.asset_type === 'SCHEMA');
  const ownerId = namedSchema?.id
    ?? (relations[0] ? schemaUniverseFocus(nodes, edges, relations[0].id) : null);
  const memberIds = relations.map((node) => node.id);
  if (!ownerId) {
    return { path: lineagePaths.overview, panoramaMemberIds: memberIds, missing };
  }
  return {
    path: lineagePaths.panorama(ownerId),
    panoramaMemberIds: memberIds,
    missing,
  };
};

/**
 * Where the downloaded file lands for the URL it was opened with.
 * No parameters open the schema overview, `native` the panorama of all schemas,
 * `panorama=<database.schema>` that schema, and `object` the object plan above.
 */
export const exportEntryPlan = (
  nodes: readonly LineageNode[],
  edges: readonly LineageEdge[],
  search: string,
  hash: string,
): ExportOpenPlan => {
  const params = new URLSearchParams(search.replace(/^\?/, ''));
  const panorama = params.get('panorama');
  const schema = panorama
    ? nodes.find((node) => node.asset_type === 'SCHEMA' && node.qualified_name === panorama)
    : undefined;
  if (schema) {
    return { path: lineagePaths.panorama(schema.id), panoramaMemberIds: null, missing: [] };
  }
  const overview = !hash
    && !['object', 'object[]', 'native', 'panorama'].some((name) => params.has(name));
  if (overview) return { path: lineagePaths.overview, panoramaMemberIds: null, missing: [] };
  return exportOpenPlan(nodes, edges, search, hash);
};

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

const schemaNodeId = (database: string, schema: string) =>
  database && schema ? `schema:${JSON.stringify([database, schema])}` : 'schema:unspecified';

/**
 * One schema node per explicit database.schema, plus a single bucket when a
 * relation has no schema. Membership is never guessed from the qualified name.
 */
const withSchemaNodes = (
  nodes: LineageNode[],
  edges: LineageEdge[],
): { nodes: LineageNode[]; edges: LineageEdge[] } => {
  const groups = new Map<string, LineageNode[]>();
  for (const node of nodes) {
    if (!RELATION_TYPES.has(node.asset_type)) continue;
    const database = node.database?.trim() ?? '';
    const schema = node.schema_name?.trim() ?? '';
    const id = schemaNodeId(database, schema);
    const members = groups.get(id) ?? [];
    members.push(node);
    groups.set(id, members);
  }
  const schemaNodes: LineageNode[] = [];
  const schemaEdges: LineageEdge[] = [];
  for (const [id, members] of groups) {
    const sample = members.find((node) => node.database?.trim() && node.schema_name?.trim());
    const database = sample?.database?.trim() ?? '';
    const schema = sample?.schema_name?.trim() ?? '';
    const specified = Boolean(database && schema);
    const tables = members.filter((node) => node.asset_type === 'TABLE').length;
    const views = members.filter((node) => node.asset_type === 'VIEW' || node.asset_type === 'MATERIALIZED_VIEW').length;
    schemaNodes.push({
      id,
      asset_type: 'SCHEMA',
      qualified_name: specified ? `${database}.${schema}` : id,
      name: specified ? schema : 'Схема не указана',
      display_name: specified ? `${database}.${schema}` : 'Схема не указана',
      database: specified ? database : null,
      schema_name: specified ? schema : null,
      kind: specified ? database : null,
      table_count: tables,
      view_count: views,
    });
    for (const member of members) {
      schemaEdges.push({
        id: `${id}:${member.id}`,
        from_asset_id: id,
        to_asset_id: member.id,
        relationship_type: 'CONTAINS',
      });
    }
  }
  schemaNodes.sort((left, right) => {
    if (left.id === 'schema:unspecified') return 1;
    if (right.id === 'schema:unspecified') return -1;
    return left.display_name.localeCompare(right.display_name, 'ru') || left.id.localeCompare(right.id);
  });
  return { nodes: [...nodes, ...schemaNodes], edges: [...edges, ...schemaEdges] };
};

/**
 * Business HTML graph. Sources, processes and storage drop out. Each table and
 * view stays, and a schema node contains the relations of that database.schema.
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
  const visible = scopedNodes.filter((node) => RELATION_TYPES.has(node.asset_type));
  const hidden = new Set(scopedNodes.filter((node) => !RELATION_TYPES.has(node.asset_type)).map((node) => node.id));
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
  const presented = withSchemaNodes(visible, kept);
  const presentedIds = new Set(presented.nodes.map((node) => node.id));
  return {
    nodes: presented.nodes,
    edges: presented.edges,
    unresolved_targets: unresolvedTargets.filter((target) => presentedIds.has(target.asset_id)),
  };
};

export type SchemaExportRoot = {
  database: string;
  schema: string;
  /** When set, the schema contains only these relations. Omitted means the whole schema. */
  onlyIds?: readonly string[];
};

const emptySchemaNode = (database: string, schema: string): LineageNode => ({
  id: schemaNodeId(database, schema),
  asset_type: 'SCHEMA',
  qualified_name: `${database}.${schema}`,
  name: schema,
  display_name: `${database}.${schema}`,
  database,
  schema_name: schema,
  kind: database,
  table_count: 0,
  view_count: 0,
});

const schemaKey = (database: string, schema: string) =>
  JSON.stringify([database.trim(), schema.trim()]);

/**
 * HTML graph whose roots are the chosen schemas. A whole schema contains every
 * relation of that database and schema. A schema listed with onlyIds contains
 * just those tables and views. A whole schema wins over a partial list of the
 * same database and schema.
 */
export const schemaSelectionExport = (
  nodes: LineageNode[],
  edges: LineageEdge[],
  unresolvedTargets: readonly UnresolvedTarget[],
  schemas: readonly SchemaExportRoot[],
  sourceIds: readonly string[] = [],
): Pick<LineageGraphParts, 'nodes' | 'edges' | 'unresolved_targets'> => {
  const fullKeys = new Set<string>();
  const partialIds = new Set<string>();
  for (const schema of schemas) {
    const key = schemaKey(schema.database, schema.schema);
    if (!schema.onlyIds) {
      fullKeys.add(key);
      continue;
    }
    if (fullKeys.has(key)) continue;
    for (const id of schema.onlyIds) partialIds.add(id);
  }
  const selected = nodes.filter((node) => {
    if (!RELATION_TYPES.has(node.asset_type)) return false;
    const key = schemaKey(node.database ?? '', node.schema_name ?? '');
    return fullKeys.has(key) || partialIds.has(node.id);
  });
  // Explicitly selected sources export their actual upstream/downstream context.
  // A schema/table selection alone still cannot pull in unselected DB relations.
  const sourceSet = new Set(nodes.filter(node => isSourceContextNode(node) && sourceIds.includes(node.id)).map(node => node.id));
  const [sourceRoot, ...otherSources] = sourceSet;
  if (sourceRoot) {
    const sourceScope = scopePanorama(nodes, edges, sourceRoot, 'both', true, otherSources);
    selected.push(...sourceScope.nodes.filter(node => RELATION_TYPES.has(node.asset_type) || isSourceContextNode(node)));
  }
  const raw = includeExportSources({ nodes, edges, unresolved_targets: [...unresolvedTargets], collector_freshness: [] }, selected);
  const presented = withSchemaNodes(raw.nodes, raw.edges);
  const present = new Set(presented.nodes.map(node => node.id));
  const missing = [...new Map(
    schemas
      .map((schema) => emptySchemaNode(schema.database.trim(), schema.schema.trim()))
      .filter((node) => !present.has(node.id))
      .map((node) => [node.id, node] as const),
  ).values()];
  return { ...presented, unresolved_targets: raw.unresolved_targets, nodes: [...presented.nodes, ...missing] };
};

/** Fetch the viewer template and save one self-contained HTML file. */
export const downloadLineageExport = async (payload: LineageExportPayload) => {
  const response = await fetch(lineageExportTemplateUrl());
  const template = await response.text();
  if (!response.ok) {
    throw new Error(template.trim() || 'Шаблон HTML-графа недоступен');
  }
  const html = renderLineageExportHtml(template, payload);
  const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = lineageExportFileName(payload.title);
  link.click();
  URL.revokeObjectURL(url);
};

export type SchemaCatalogGroup = {
  key: string;
  label: string;
  tables: LineageNode[];
  views: LineageNode[];
  materializedViews: LineageNode[];
};

const byName = (left: LineageNode, right: LineageNode) =>
  left.display_name.localeCompare(right.display_name, 'ru') || left.id.localeCompare(right.id);

/** Tables and views from the export, grouped by the explicit database.schema already on the node. */
const schemaOwnerId = (
  node: LineageNode,
  nodes: readonly LineageNode[],
  edges: readonly LineageEdge[],
  byId: Map<string, LineageNode>,
) => {
  for (const edge of edges) {
    if (edge.relationship_type !== 'CONTAINS' || edge.to_asset_id !== node.id) continue;
    const owner = byId.get(edge.from_asset_id);
    if (owner?.asset_type === 'SCHEMA') return owner.id;
  }
  const database = node.database?.trim() ?? '';
  const schema = node.schema_name?.trim() ?? '';
  return nodes.find((item) =>
    item.asset_type === 'SCHEMA'
    && (item.database?.trim() ?? '') === database
    && (item.schema_name?.trim() ?? '') === schema
  )?.id ?? null;
};

/** Id the schema panorama gives to the schema of a table or view. */
export const relationSchemaId = (node: LineageNode): string =>
  schemaNodeId(node.database?.trim() ?? '', node.schema_name?.trim() ?? '');

/** Schema to open from a ring click or from a table or view inside it. */
export const schemaUniverseFocus = (
  nodes: readonly LineageNode[],
  edges: readonly LineageEdge[],
  assetId: string | null,
) => {
  if (!assetId) return null;
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const node = byId.get(assetId);
  if (!node) return null;
  if (node.asset_type === 'SCHEMA') return node.id;
  if (!RELATION_TYPES.has(node.asset_type)) return null;
  return schemaOwnerId(node, nodes, edges, byId);
};

/**
 * Opened schema: its tables and views, plus relations they are built from and
 * the schemas of those relations. Other schemas stay out.
 * `onlyMemberIds` keeps only those members of this schema; their upstream stays.
 */
export const schemaUniverseSlice = (
  nodes: readonly LineageNode[],
  edges: readonly LineageEdge[],
  schemaId: string,
  onlyMemberIds?: ReadonlySet<string> | null,
) => {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const schema = byId.get(schemaId);
  if (!schema || schema.asset_type !== 'SCHEMA') {
    return { nodes: [] as LineageNode[], edges: [] as LineageEdge[] };
  }
  const listed = (node: LineageNode) => !onlyMemberIds || onlyMemberIds.has(node.id);
  const kept = new Set<string>([schemaId]);
  const database = schema.database?.trim() ?? '';
  const schemaName = schema.schema_name?.trim() ?? '';
  for (const node of nodes) {
    if (!RELATION_TYPES.has(node.asset_type) || !listed(node)) continue;
    const samePlace = (node.database?.trim() ?? '') === database
      && (node.schema_name?.trim() ?? '') === schemaName;
    if (samePlace) kept.add(node.id);
  }
  for (const edge of edges) {
    if (edge.relationship_type !== 'CONTAINS' || edge.from_asset_id !== schemaId) continue;
    const member = byId.get(edge.to_asset_id);
    if (member && RELATION_TYPES.has(member.asset_type) && listed(member)) kept.add(member.id);
  }
  const upstreamOf = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.relationship_type === 'CONTAINS') continue;
    const ends = flowEndpoints(edge, byId);
    if (!ends) continue;
    if (!RELATION_TYPES.has(ends.left.asset_type) || !RELATION_TYPES.has(ends.right.asset_type)) continue;
    const upstream = upstreamOf.get(ends.right.id) ?? [];
    upstream.push(ends.left.id);
    upstreamOf.set(ends.right.id, upstream);
  }
  const queue = [...kept].filter((id) => id !== schemaId);
  const seen = new Set(queue);
  while (queue.length) {
    const current = queue.shift();
    if (!current) continue;
    for (const upstreamId of upstreamOf.get(current) ?? []) {
      if (seen.has(upstreamId)) continue;
      const upstream = byId.get(upstreamId);
      if (!upstream || !RELATION_TYPES.has(upstream.asset_type)) continue;
      seen.add(upstreamId);
      kept.add(upstreamId);
      queue.push(upstreamId);
      const ownerId = schemaOwnerId(upstream, nodes, edges, byId);
      if (ownerId) kept.add(ownerId);
    }
  }
  const keptNodes = nodes.filter((node) => kept.has(node.id));
  const ids = new Set(keptNodes.map((node) => node.id));
  return {
    nodes: keptNodes,
    edges: edges.filter((edge) => ids.has(edge.from_asset_id) && ids.has(edge.to_asset_id)),
  };
};

/**
 * Selected object, everything joined to it by a flow edge, and the schema of each.
 * Sibling tables that only share a schema stay out.
 */
export const connectedLineage = (
  nodes: readonly LineageNode[],
  edges: readonly LineageEdge[],
  assetId: string | null,
) => {
  const empty = { nodes: [] as LineageNode[], edges: [] as LineageEdge[] };
  if (!assetId) return empty;
  const byId = new Map(nodes.map((node) => [node.id, node]));
  if (!byId.has(assetId)) return empty;
  const neighbors = new Map<string, string[]>();
  const link = (from: string, to: string) => {
    const list = neighbors.get(from) ?? [];
    list.push(to);
    neighbors.set(from, list);
  };
  for (const edge of edges) {
    if (edge.relationship_type === 'CONTAINS') continue;
    if (!byId.has(edge.from_asset_id) || !byId.has(edge.to_asset_id)) continue;
    link(edge.from_asset_id, edge.to_asset_id);
    link(edge.to_asset_id, edge.from_asset_id);
  }
  const kept = new Set<string>();
  const queue = [assetId];
  while (queue.length) {
    const current = queue.shift();
    if (!current || kept.has(current)) continue;
    kept.add(current);
    for (const next of neighbors.get(current) ?? []) {
      if (!kept.has(next)) queue.push(next);
    }
  }
  for (const id of [...kept]) {
    const node = byId.get(id);
    if (!node) continue;
    const ownerId = schemaOwnerId(node, nodes, edges, byId);
    if (ownerId) kept.add(ownerId);
  }
  const keptNodes = nodes.filter((node) => kept.has(node.id));
  const ids = new Set(keptNodes.map((node) => node.id));
  return {
    nodes: keptNodes,
    edges: edges.filter((edge) => ids.has(edge.from_asset_id) && ids.has(edge.to_asset_id)),
  };
};

export const schemaCatalog = (nodes: readonly LineageNode[]): SchemaCatalogGroup[] => {
  const groups = new Map<string, SchemaCatalogGroup>();
  const relations = nodes
    .filter((node) => RELATION_TYPES.has(node.asset_type))
    .sort(byName);
  for (const node of relations) {
    const database = node.database?.trim() ?? '';
    const schema = node.schema_name?.trim() ?? '';
    const specified = Boolean(database && schema);
    const key = specified ? JSON.stringify([database, schema]) : '';
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        label: specified ? `${database}.${schema}` : 'Схема не указана',
        tables: [],
        views: [],
        materializedViews: [],
      };
      groups.set(key, group);
    }
    if (node.asset_type === 'TABLE') group.tables.push(node);
    else if (node.asset_type === 'VIEW') group.views.push(node);
    else group.materializedViews.push(node);
  }
  return [...groups.values()].sort((left, right) => {
    if (!left.key) return 1;
    if (!right.key) return -1;
    return left.label.localeCompare(right.label, 'ru');
  });
};

export const lineageExportTemplateUrl = () => {
  const base = import.meta.env.BASE_URL || '/';
  return `${base}${base.endsWith('/') ? '' : '/'}lineage-export.html`;
};
