import type { FreshnessItem, LineageEdge, LineageNode } from '@shared/api/generated';
import { flowEndpoints } from './components/lineageFlow';
import { relationSchemaId } from './lineageExport';
import { flowRanks, sourceRoots } from './lineagePanoramaModel';

export const OVERVIEW_WIDTH = 1000;
export const OVERVIEW_HEIGHT = 530;
/** Vertical room one schema box needs; a crowded column makes the map taller instead of overlapping. */
const ROW_PITCH = 78;
export const SCHEMA_BOX = { width: 184, height: 70 } as const;
/** Small squares inside a schema box: one per catalog object. */
export const CENSUS = { columns: 12, step: 3.55, size: 2.7 } as const;

export type OverviewView = 'storage' | 'sources';

export type CrossLink = { from: string; to: string; count: number };

export type OverviewCensusTile = { id: string; x: number; y: number; type: string };

export type OverviewSchema = {
  /** Stable schema identity (database + schema), or a catalog asset id. */
  name: string;
  label: string;
  /** Asset id the panorama opens for this box. */
  openId: string;
  node: LineageNode;
  objects: LineageNode[];
  x: number;
  y: number;
  tiles: OverviewCensusTile[];
};

export type OverviewRoute = {
  key: string;
  from: string;
  to: string;
  count: number;
  path: string;
  width: number;
};

export type OverviewModel = {
  /** Where the map starts: storage (schemas, buckets) or loading (data sources). */
  view: OverviewView;
  schemas: OverviewSchema[];
  objectCount: number;
  dependencyCount: number;
  crossCount: number;
  links: CrossLink[];
  routes: OverviewRoute[];
  database: string;
  /** Data sources with no loaded objects that the map leaves out (loading view only). */
  idleSources: number;
  /** Numbers above the map. */
  metrics: Array<[number, string]>;
  /** viewBox height: OVERVIEW_HEIGHT, or more when a column holds many schemas. */
  height: number;
  width: number;
};

const byName = (left: string, right: string) => left.localeCompare(right);

/** Only actual relation-to-relation flows, never membership edges. */
const relationFlows = (nodes: readonly LineageNode[], edges: readonly LineageEdge[]) => {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  return edges.flatMap((edge) => {
    if (edge.relationship_type === 'CONTAINS') return [];
    const ends = flowEndpoints(edge, byId);
    return ends && RELATION_TYPES.has(ends.left.asset_type) && RELATION_TYPES.has(ends.right.asset_type)
      ? [ends] : [];
  });
};

/** Dependencies between distinct schema identities, in data-flow direction. */
export const crossSchemaLinks = (nodes: readonly LineageNode[], edges: readonly LineageEdge[]): CrossLink[] => {
  const counts = new Map<string, CrossLink>();
  for (const { left, right } of relationFlows(nodes, edges)) {
    const from = relationSchemaId(left);
    const to = relationSchemaId(right);
    if (from === to) continue;
    const key = JSON.stringify([from, to]);
    const current = counts.get(key);
    if (current) current.count += 1;
    else counts.set(key, { from, to, count: 1 });
  }
  return [...counts.values()];
};

/** Keeps the freshness line of the overview: the date of the first collector and a stale marker. */
export const overviewFreshnessText = (items: readonly FreshnessItem[] | undefined | null) => {
  const finished = items?.[0]?.finished_at?.slice(0, 10) || 'нет даты';
  const stale = items?.some((item) => item.status === 'STALE') ? 'требуют актуализации' : '';
  return `Сведения обновлены: ${finished} · ${stale}`;
};

const RELATION_TYPES = new Set(['TABLE', 'VIEW', 'MATERIALIZED_VIEW']);

type Box = { key: string; label: string; openId: string; node: LineageNode; objects: LineageNode[] };

/** Columns by the longest chain of links, boxes spaced so none overlap, routes between them. */
const layoutBoxes = (boxes: readonly Box[], links: readonly CrossLink[]) => {
  const names = boxes.map((box) => box.key);
  const groups = new Map(boxes.map((box) => [box.key, box.objects]));

  // Collapse cycles before assigning columns; a long chain grows the canvas.
  const rank = flowRanks(names, links);
  const maxRank = [...rank.values()].reduce((max, value) => Math.max(max, value), 0);
  const width = Math.max(OVERVIEW_WIDTH, 240 * maxRank + 240);
  const columns: string[][] = Array.from({ length: maxRank + 1 }, () => []);
  for (const name of names) columns[rank.get(name) ?? 0].push(name);
  const labelOf = new Map(boxes.map((box) => [box.key, box.label]));
  for (const column of columns) {
    column.sort((a, b) => (groups.get(b)?.length ?? 0) - (groups.get(a)?.length ?? 0) || byName(labelOf.get(a) ?? a, labelOf.get(b) ?? b));
  }

  const longest = Math.max(1, ...columns.map((column) => column.length));
  const innerHeight = Math.max(OVERVIEW_HEIGHT - 60, longest * ROW_PITCH);
  const position = new Map<string, { x: number; y: number }>();
  columns.forEach((column, index) => {
    column.forEach((name, row) => {
      position.set(name, {
        x: maxRank ? 100 + (index * (width - 240)) / maxRank : width / 2,
        y: 45 + ((row + 0.5) * innerHeight) / column.length,
      });
    });
  });

  const schemas: OverviewSchema[] = boxes.map((box) => {
    const p = position.get(box.key) ?? { x: 0, y: 0 };
    const items = box.objects.slice().sort(
      (a, b) => a.asset_type.localeCompare(b.asset_type) || a.name.localeCompare(b.name),
    );
    const x0 = p.x + SCHEMA_BOX.width / 2 - 48;
    const tiles = items.slice(0, 144);
    const y0 = p.y - ((Math.ceil(tiles.length / CENSUS.columns) - 1) * CENSUS.step) / 2;
    return {
      name: box.key,
      label: box.label,
      openId: box.openId,
      node: box.node,
      objects: items,
      x: p.x,
      y: p.y,
      tiles: tiles.map((item, i) => ({
        id: item.id,
        type: item.asset_type,
        x: x0 + (i % CENSUS.columns) * CENSUS.step,
        y: y0 + Math.floor(i / CENSUS.columns) * CENSUS.step,
      })),
    };
  });

  const port = (name: string, other: string, incoming: boolean) => {
    const rows = links
      .filter((link) => (incoming ? link.to === name : link.from === name))
      .sort((a, b) => (position.get(incoming ? a.from : a.to)?.y ?? 0) - (position.get(incoming ? b.from : b.to)?.y ?? 0));
    const index = rows.findIndex((link) => (incoming ? link.from : link.to) === other);
    return (index - (rows.length - 1) / 2) * Math.min(9, 48 / Math.max(1, rows.length - 1));
  };

  let skipTop = 0;
  let skipBottom = 0;
  const routes: OverviewRoute[] = links.flatMap((link) => {
    const p = position.get(link.from);
    const q = position.get(link.to);
    if (!p || !q) return [];
    const x = p.x + SCHEMA_BOX.width / 2;
    const y = q.x + (q.x === p.x ? SCHEMA_BOX.width / 2 : -SCHEMA_BOX.width / 2);
    const m = (x + y) / 2;
    const py = p.y + port(link.from, link.to, false);
    const qy = q.y + port(link.to, link.from, true);
    const skip = (rank.get(link.to) ?? 0) - (rank.get(link.from) ?? 0) > 1;
    const upper = p.y < q.y;
    const lane = Math.max(16, Math.min(innerHeight + 44, upper ? Math.min(py, q.y - 82) - 11 * skipTop++ : Math.max(py, q.y + 82) + 11 * skipBottom++));
    const path = p.x === q.x
      ? `M${x} ${py} C${x + 32} ${py},${x + 32} ${qy},${y} ${qy}`
      : skip
      ? `M${x} ${py} C${x + 37} ${py},${x + 46} ${lane},${x + 72} ${lane} L${y - 65} ${lane} C${y - 28} ${lane},${y - 32} ${qy},${y} ${qy}`
      : `M${x} ${py} C${m} ${py},${m} ${qy},${y} ${qy}`;
    return [{
      key: `${link.from}|${link.to}`,
      from: link.from,
      to: link.to,
      count: link.count,
      path,
      width: 1 + Math.sqrt(link.count) * 0.9,
    }];
  });

  return { schemas, routes, width, height: innerHeight + 60 };
};

/** Storage view: schemas and the dependencies between them. */
export const buildOverviewModel = (nodes: readonly LineageNode[], edges: readonly LineageEdge[]): OverviewModel => {
  const schemaNodes = [...new Map(nodes.filter((node) => node.asset_type === 'SCHEMA')
    .map((node) => [relationSchemaId(node), node] as const)).values()];
  const objects = nodes.filter((node) => RELATION_TYPES.has(node.asset_type));
  const members = new Map<string, LineageNode[]>();
  for (const object of objects) {
    const key = relationSchemaId(object);
    const group = members.get(key) ?? [];
    group.push(object);
    members.set(key, group);
  }
  const links = crossSchemaLinks(nodes, edges);
  const dependencyCount = relationFlows(nodes, edges).length;
  const crossCount = links.reduce((total, link) => total + link.count, 0);
  const boxes: Box[] = schemaNodes.map((node) => {
    const key = relationSchemaId(node);
    const name = node.schema_name || 'Схема не указана';
    const ambiguous = schemaNodes.some((other) => other.id !== node.id && other.schema_name === node.schema_name);
    return { key, label: ambiguous ? node.qualified_name : name, openId: node.id, node, objects: members.get(key) ?? [] };
  });
  const layout = layoutBoxes(boxes, links);
  return {
    view: 'storage',
    schemas: layout.schemas,
    objectCount: objects.length,
    dependencyCount,
    crossCount,
    links,
    routes: layout.routes,
    database: [...new Set(schemaNodes.flatMap((node) => node.database ? [node.database] : []))].sort().join(', '),
    idleSources: 0,
    metrics: [
      [objects.length, 'объектов'],
      [schemaNodes.length, 'схем'],
      [dependencyCount, 'зависимостей'],
      [crossCount, 'межсхемные зависимости'],
    ],
    height: layout.height,
    width: layout.width,
  };
};

/**
 * Loading view: data sources on the left, the storage they load into on the right
 * (database schemas and storage locations such as S3 buckets). A source reaches a table or view
 * through its extractions and processes; the walk stops at the first relation it lands in.
 */
export const buildSourceOverviewModel = (
  nodes: readonly LineageNode[],
  edges: readonly LineageEdge[],
  showIdle = false,
): OverviewModel => {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const next = new Map<string, string[]>();
  for (const edge of edges) {
    const ends = flowEndpoints(edge, byId);
    if (!ends || edge.relationship_type === 'CONTAINS') continue;
    const list = next.get(ends.left.id) ?? [];
    list.push(ends.right.id);
    next.set(ends.left.id, list);
  }
  const sources = sourceRoots(nodes, edges);
  const storage = new Map<string, { node: LineageNode; label: string; objects: Map<string, LineageNode> }>();
  const schemaByKey = new Map<string, LineageNode>();
  for (const node of nodes) {
    if (node.asset_type === 'SCHEMA' && node.database && node.schema_name) {
      schemaByKey.set(relationSchemaId(node), node);
    }
  }
  const schemaNames = new Map<string, Set<string>>();
  for (const node of nodes) {
    if (!RELATION_TYPES.has(node.asset_type) || !node.schema_name) continue;
    const keys = schemaNames.get(node.schema_name) ?? new Set<string>();
    keys.add(relationSchemaId(node));
    schemaNames.set(node.schema_name, keys);
  }
  const targetOf = (node: LineageNode) => {
    if (node.asset_type === 'STORAGE_LOCATION') return { key: node.id, label: node.display_name, node };
    const database = node.database?.trim() ?? '';
    const schema = node.schema_name?.trim() ?? '';
    const key = relationSchemaId(node);
    const schemaNode = schemaByKey.get(key) ?? {
      ...node,
      id: key,
      asset_type: 'SCHEMA',
      name: schema || 'Схема не указана',
      display_name: schema || 'Схема не указана',
      qualified_name: database && schema ? `${database}.${schema}` : key,
    };
    return { key, label: (schemaNames.get(schema)?.size ?? 0) > 1 ? schemaNode.qualified_name : schema || 'Схема не указана', node: schemaNode };
  };

  const links = new Map<string, CrossLink>();
  const reachedBySource = new Map<string, Map<string, LineageNode>>();
  for (const source of sources) {
    const seen = new Set<string>([source.id]);
    const queue = [source.id];
    const reached = new Map<string, LineageNode>();
    const perTarget = new Map<string, number>();
    for (let index = 0; index < queue.length; index += 1) {
      const current = queue[index];
      for (const childId of next.get(current) ?? []) {
        if (seen.has(childId)) continue;
        seen.add(childId);
        const child = byId.get(childId);
        if (!child) continue;
        if (RELATION_TYPES.has(child.asset_type) || child.asset_type === 'STORAGE_LOCATION') {
          const target = targetOf(child);
          const entry = storage.get(target.key) ?? { node: target.node, label: target.label, objects: new Map() };
          entry.objects.set(child.id, child);
          storage.set(target.key, entry);
          reached.set(child.id, child);
          perTarget.set(target.key, (perTarget.get(target.key) ?? 0) + 1);
          // A storage location is only a stop on the way; tables behind it still belong to the source.
          if (child.asset_type !== 'STORAGE_LOCATION') continue;
        }
        queue.push(childId);
      }
    }
    reachedBySource.set(source.id, reached);
    for (const [target, count] of perTarget) links.set(`${source.id}|${target}`, { from: source.id, to: target, count });
  }

  const linked = [...links.values()];
  const usedSources = new Set(linked.map((link) => link.from));
  const shownSources = showIdle ? sources : sources.filter((node) => usedSources.has(node.id));
  const boxes: Box[] = [
    ...shownSources.map((node) => ({
      key: node.id,
      label: node.display_name,
      openId: node.id,
      node,
      objects: [...(reachedBySource.get(node.id)?.values() ?? [])],
    })),
    ...[...storage].map(([key, entry]) => ({
      key,
      label: entry.label,
      // A schema opens by its panorama id, a storage location by its own id.
      openId: entry.node.asset_type === 'SCHEMA' ? key : entry.node.id,
      node: entry.node,
      objects: [...entry.objects.values()],
    })),
  ];
  const loaded = new Set(linked.flatMap((link) => [...(storage.get(link.to)?.objects.keys() ?? [])]));
  const layout = layoutBoxes(boxes, linked);
  return {
    view: 'sources',
    schemas: layout.schemas,
    objectCount: loaded.size,
    dependencyCount: sources.length,
    crossCount: linked.reduce((total, link) => total + link.count, 0),
    links: linked,
    routes: layout.routes,
    database: '',
    idleSources: sources.length - usedSources.size,
    metrics: [
      [sources.length, 'источников данных'],
      [storage.size, 'хранилищ'],
      [loaded.size, 'объектов загружено'],
      [linked.length, 'связей источник → хранилище'],
    ],
    height: layout.height,
    width: layout.width,
  };
};

export type SchemaDetail = {
  tables: number;
  views: number;
  materialized: number;
  incoming: CrossLink[];
  outgoing: CrossLink[];
  incomingTotal: number;
  outgoingTotal: number;
};

export const schemaDetail = (model: OverviewModel, name: string): SchemaDetail => {
  const objects = model.schemas.find((schema) => schema.name === name)?.objects ?? [];
  const incoming = model.links.filter((link) => link.to === name);
  const outgoing = model.links.filter((link) => link.from === name);
  const sum = (rows: CrossLink[]) => rows.reduce((total, link) => total + link.count, 0);
  return {
    tables: objects.filter((object) => object.asset_type === 'TABLE').length,
    views: objects.filter((object) => object.asset_type === 'VIEW').length,
    materialized: objects.filter((object) => object.asset_type === 'MATERIALIZED_VIEW').length,
    incoming,
    outgoing,
    incomingTotal: sum(incoming),
    outgoingTotal: sum(outgoing),
  };
};

export const initialOverviewSchema = (model: OverviewModel): string | null => {
  const candidates = model.view === 'sources' ? model.schemas.filter((box) => box.node.asset_type === 'DATA_SOURCE' || box.node.asset_type === 'EXTRACTION_SOURCE') : model.schemas;
  const scores = new Map<string, number>();
  for (const link of model.links) {
    scores.set(link.from, (scores.get(link.from) ?? 0) + link.count);
    scores.set(link.to, (scores.get(link.to) ?? 0) + link.count);
  }
  return [...candidates].sort((a, b) => (scores.get(b.name) ?? 0) - (scores.get(a.name) ?? 0))[0]?.name ?? model.schemas[0]?.name ?? null;
};
