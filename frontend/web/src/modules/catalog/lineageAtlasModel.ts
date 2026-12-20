import type { LineageEdge, LineageNode } from '@shared/api/generated';
import { flowEndpoints } from './components/lineageFlow';
import { relationSchemaId } from './lineageExport';
import { buildPanoramaModel, flowRanks, PITCH, type PanoramaModel, type Point, type Region } from './lineagePanoramaModel';
export const codeSchemaBreadcrumb = (node?: LineageNode | null) => {
    const hint = node?.code_schema_name?.trim();
    return node?.unresolved && !node.schema_name && hint ? `${hint} (из кода)` : null;
};

export type Territory = Point & {
    id: string;
    label: string;
    schemaCoverage?: string;
    regions: Region[];
    assetId: string;
    /** The real asset represented by the territory header, not an extra tile. */
    headerAssetId?: string;
    w: number;
    h: number;
    count: number;
    internal: number;
};
export type TerritoryFlow = {
    from: Territory;
    to: Territory;
    count: number;
};
export type District = Point & {
    id: string;
    label: string;
    territories: Territory[];
    w: number;
    h: number;
    count: number;
};
export type AtlasModel = PanoramaModel & {
    districts: District[];
    districtByTerritory: Map<string, District>;
    territories: Territory[];
    territoryByNode: Map<string, Territory>;
    territoryFlows: TerritoryFlow[];
};

export const atlasLevel = (scale: number) => scale * PITCH < 18 ? 'regions' : scale * PITCH < 64 ? 'objects' : 'labels';
/** Keep the visible end of an external flow on its selected panel's surface. */
export const atlasPanelEndpoint = (
    panel: Territory | undefined, from: Territory | undefined, to: Territory | undefined,
    fromId: string, toId: string, visible: ReadonlySet<string>,
) => {
    if (!panel || !from || !to || from === to) return undefined;
    if (from === panel && visible.has(fromId)) return 'from';
    if (to === panel && visible.has(toId)) return 'to';
    return undefined;
};

/** Only a selected container seeds traversal with its visible members. */
export const atlasSubgraphMembers = (model: AtlasModel, root: string): string[] => {
    const type = model.points.get(root)?.node.asset_type;
    if (type !== 'SCHEMA' && type !== 'DBT_PROJECT') return [];
    return model.territoryByNode.get(root)?.regions.flatMap(region => region.nodes
        .filter(node => type === 'SCHEMA' || node.asset_type === 'DBT_MODEL')
        .map(node => node.id)) ?? [];
};

/**
 * Objects drawn inside territories. A schema or container title is already the
 * frame, so it is not a second node. A lone non-schema asset is the frame and
 * the only object, and stays in the count.
 */
export const atlasObjectCount = (model: AtlasModel): number => {
    let count = 0;
    for (const point of model.points.values()) {
        const territory = model.territoryByNode.get(point.node.id);
        const header = territory?.headerAssetId === point.node.id;
        const lone = Boolean(header && territory && territory.count === 1 && point.node.asset_type !== 'SCHEMA');
        if (header && !lone) continue;
        count++;
    }
    return count;
};
export type AtlasContext = 'schema' | 'sources';
const relation = new Set(['TABLE', 'VIEW', 'MATERIALIZED_VIEW']);
/** Shorten only a known physical schema prefix; never alter catalog identity. */
export const atlasPointLabel = (node: LineageNode): string => {
    if (!relation.has(node.asset_type) || !node.schema_name) return node.display_name;
    const prefixes = [node.database ? `${node.database}.${node.schema_name}.` : '', `${node.schema_name}.`];
    for (const prefix of prefixes) {
        if (prefix && node.display_name.startsWith(prefix) && node.display_name.length > prefix.length)
            return node.display_name.slice(prefix.length);
    }
    return node.display_name;
};
const cmp = (a: string, b: string) => a.localeCompare(b, 'ru') || (a < b ? -1 : a > b ? 1 : 0);
export const assetContext = (node?: LineageNode): AtlasContext => !node || node.asset_type === 'SCHEMA' || relation.has(node.asset_type) ? 'schema' : 'sources';
export const contextQuery = (context: AtlasContext) => context === 'sources' ? '?from=sources' : '';
/** Projected schema ids and native ids address the same physical schema. */
export const resolveAtlasAsset = (nodes: readonly LineageNode[], id?: string | null, original?: LineageNode) => {
    if (!id)
        return undefined;
    return nodes.find(n => n.id === id) ?? nodes.find(n => n.asset_type === 'SCHEMA' && relationSchemaId(n) === (original?.asset_type === 'SCHEMA' ? relationSchemaId(original) : id));
};
/** Apply visibility across native and projected schema ids without changing shared query data. */
export const visibleAtlasGraphs = (
    raw: { nodes: LineageNode[]; edges: LineageEdge[] },
    schema: { nodes: LineageNode[]; edges: LineageEdge[] },
) => {
    const hidden = new Set<string>();
    const hiddenSchemas = new Set<string>();
    const hasPlace = (n: LineageNode) => n.database?.trim() && n.schema_name?.trim();
    for (const graph of [raw, schema]) {
        for (const node of graph.nodes) {
            if (node.atlas_visible !== false) continue;
            hidden.add(node.id);
            if (node.asset_type === 'SCHEMA' && hasPlace(node)) hiddenSchemas.add(relationSchemaId(node));
        }
    }
    if (hiddenSchemas.size) {
        for (const graph of [raw, schema]) {
            for (const node of graph.nodes) {
                if ((node.asset_type === 'SCHEMA' || relation.has(node.asset_type)) &&
                    hasPlace(node) && hiddenSchemas.has(relationSchemaId(node))) hidden.add(node.id);
            }
        }
    }
    const filter = (graph: typeof raw) => !hidden.size ? graph : {
        nodes: graph.nodes.filter(node => !hidden.has(node.id)),
        edges: graph.edges.filter(edge => !hidden.has(edge.from_asset_id) && !hidden.has(edge.to_asset_id)),
    };
    const native = filter(raw);
    const projected = filter(schema);
    return {
        catalog: catalogWithSchemas(native.nodes, native.edges, projected.nodes),
        schemaGraph: catalogWithSchemas(projected.nodes, projected.edges, native.nodes),
    };
};

/** Add missing schema navigation nodes, not projected dependency edges, to the raw catalog. */
export const catalogWithSchemas = (nodes: LineageNode[], edges: LineageEdge[], schemas: readonly LineageNode[]) => {
    const existing = new Map(nodes.filter(n => n.asset_type === 'SCHEMA').map(n => [relationSchemaId(n), n]));
    const ids = new Set(nodes.map(n => n.id));
    const added: LineageNode[] = [];
    for (const n of schemas) {
        if (n.asset_type !== 'SCHEMA' || existing.has(relationSchemaId(n)) || ids.has(n.id))
            continue;
        existing.set(relationSchemaId(n), n);
        ids.add(n.id);
        added.push(n);
    }
    return { nodes: [...nodes, ...added], edges };
};
/** Compact shelf packing of disconnected components; no arbitrary rank-zero column. */
const pack = (items: {
    w: number;
    h: number;
    move: (x: number, y: number) => void;
}[], gap: number, aspect = 1.5) => {
    const area = items.reduce((sum, r) => sum + (r.w + gap) * (r.h + gap), 0);
    const target = items.reduce((m, r) => Math.max(m, r.w), Math.max(Math.sqrt(area * aspect), 1));
    let x = gap, y = gap, row = 0, width = 0;
    for (const r of items) {
        if (x > gap && x + r.w > target + gap) {
            x = gap;
            y += row + gap;
            row = 0;
        }
        r.move(x, y);
        x += r.w + gap;
        row = Math.max(row, r.h);
        width = Math.max(width, x);
    }
    return { width: Math.max(width, 450), height: Math.max(y + row + gap, 300) };
};
/** A single stable world: territory membership is independent of flow and zoom.
 * Layout each weakly connected component by directed ranks, then pack components.
 * No data is removed at coarse zoom. Unknown types use explicit membership. */
export const buildAtlasModel = (nodes: readonly LineageNode[], edges: readonly LineageEdge[], context: AtlasContext = 'sources', visibleCatalog?: readonly LineageNode[]): AtlasModel => {
    const byId = new Map(nodes.map(n => [n.id, n]));
    const parents = new Map<string, string>();
    for (const e of edges)
        if (e.relationship_type === 'CONTAINS' && e.from_asset_id !== e.to_asset_id && byId.has(e.from_asset_id) && byId.has(e.to_asset_id)) {
            const old = parents.get(e.to_asset_id);
            if (!old || cmp(e.from_asset_id, old) < 0)
                parents.set(e.to_asset_id, e.from_asset_id);
        }
    // A unique provider -> extraction edge is evidence of a navigation owner,
    // not a new CONTAINS edge. Multiple providers stay independent.
    const providers = new Map<string, Set<string>>();
    for (const e of edges) {
        if (e.relationship_type !== 'EXTRACTS_TO')
            continue;
        const ends = flowEndpoints(e, byId);
        if (ends?.left.asset_type !== 'DATA_SOURCE' || ends.right.asset_type !== 'EXTRACTION_SOURCE')
            continue;
        const set = providers.get(ends.right.id) ?? new Set<string>();
        set.add(ends.left.id);
        providers.set(ends.right.id, set);
    }
    const atlasOwners = new Map<string, string>();
    for (const [id, owner] of parents)
        if (['EXTRACTION_SOURCE', 'STORAGE_LOCATION'].includes(byId.get(id)?.asset_type ?? ''))
            atlasOwners.set(id, owner);
    for (const [id, set] of providers)
        if (set.size === 1 && !parents.has(id)) {
            const owner = [...set][0];
            parents.set(id, owner);
            atlasOwners.set(id, owner);
        }
    // Panorama responses omit containment. Use the catalog's scoped dbt key
    // for presentation only, never to manufacture a data-flow dependency.
    const projects = new Map(nodes.filter(n => n.asset_type === 'DBT_PROJECT').map(n => [n.qualified_name, n.id]));
    for (const n of nodes) {
        if (n.asset_type !== 'DBT_MODEL' || parents.has(n.id)) continue;
        const project = projects.get(n.qualified_name.split(':model.')[0]);
        if (project) atlasOwners.set(n.id, project);
    }
    const model = buildPanoramaModel(nodes, edges, 'flow', '', atlasOwners);
    const rootCache = new Map<string, string>();
    const root = (id: string) => {
        const path: string[] = [], seen = new Set<string>();
        let current = id;
        while (!rootCache.has(current) && !seen.has(current) && parents.has(current)) {
            seen.add(current);
            path.push(current);
            current = parents.get(current)!;
        }
        const result = rootCache.get(current) ?? (seen.has(current) ? path.slice(path.indexOf(current)).sort(cmp)[0] : current);
        for (const p of path)
            rootCache.set(p, result);
        return result;
    };
    const territories = new Map<string, Territory>();
    const territoryByNode = new Map<string, Territory>();
    const territory = (id: string, label: string, assetId: string) => {
        let t = territories.get(id);
        if (!t) {
            t = { id, label, assetId, regions: [], x: 0, y: 0, w: 0, h: 0, count: 0, internal: 0 };
            territories.set(id, t);
        }
        return t;
    };
    for (const a of model.anchors) {
        const t = territory(a.node.id, a.node.display_name, a.node.id);
        territoryByNode.set(a.node.id, t);
    }
    for (const r of model.regions) {
        const first = r.nodes[0];
        const physical = relation.has(first.asset_type) || first.asset_type === 'SCHEMA';
        const owner = physical ? (first.asset_type === 'SCHEMA' ? first.id : r.owner || relationSchemaId(first)) : root(r.owner || first.id);
        // Unowned non-relations of the same type may have been grouped by the base model.
        const key = !physical && !r.owner && r.nodes.length > 1 ? r.id : owner;
        const t = territory(key, key === r.id ? first.asset_type : byId.get(owner)?.display_name ?? (r.label || first.display_name), byId.has(owner) && key === owner ? owner : first.id);
        t.regions.push(r);
        t.count += r.nodes.length;
        for (const n of r.nodes)
            territoryByNode.set(n.id, t);
    }
    // A territory that represents a real catalog asset owns its visual identity.
    // Keep its point for search, navigation and edge endpoints, but do not give
    // it a second tile or a redundant one-object region inside itself.
    const headerRegions = new Set<string>();
    const anchorIds = new Set(model.anchors.map(p => p.node.id));
    for (const t of territories.values()) {
        if (t.id !== t.assetId || territoryByNode.get(t.assetId) !== t) continue;
        const p = model.points.get(t.assetId);
        if (!p) continue;
        t.headerAssetId = p.node.id;
        if (p.region?.nodes.length === 1) {
            headerRegions.add(p.region.id);
            t.regions = t.regions.filter(r => r !== p.region);
        }
        p.region = undefined;
        if (p.node.asset_type === 'SCHEMA') {
            t.count = t.regions.reduce((total, region) => total + region.nodes.filter(node => node.asset_type !== 'SCHEMA').length, 0);
        }
    }
    // Count before source scoping, but after Atlas visibility filtering.
    if (context === 'sources' && visibleCatalog) {
        const totals = new Map<string, number>();
        for (const n of visibleCatalog) {
            if (!relation.has(n.asset_type) || n.unresolved || !n.database?.trim() || !n.schema_name?.trim()) continue;
            const key = relationSchemaId(n);
            totals.set(key, (totals.get(key) ?? 0) + 1);
        }
        for (const t of territories.values()) {
            const schema = byId.get(t.assetId);
            if (schema?.asset_type !== 'SCHEMA' || !schema.database?.trim() || !schema.schema_name?.trim()) continue;
            const total = totals.get(relationSchemaId(schema));
            if (total && t.count < total) t.schemaCoverage = `${t.count} из ${total}`;
        }
    }
    const gap = 46;
    // Regions retain the reference's area and object coordinates relative to their own centre.
    const regionOffsets = new Map<string, Point>();
    for (const t of territories.values()) {
        t.regions.sort((a, b) => cmp(a.type, b.type) || cmp(a.id, b.id));
        const items = t.regions.map(r => ({ w: r.w, h: r.h, move: (x: number, y: number) => regionOffsets.set(r.id, { x: x + r.w / 2, y: y + r.h / 2 + 34 }) }));
        // Put type areas side by side for small groups, as in the reference panorama.
        const inner = items.length <= 3 && items.length > 0 ? (() => {
            let x = gap, h = 0;
            for (const item of items) {
                item.move(x, gap);
                x += item.w + gap;
                h = Math.max(h, item.h);
            }
            return { width: x, height: h + gap * 2 };
        })() : pack(items, gap);
        t.w = Math.max(240, items.length ? inner.width : 240);
        t.h = Math.max(140, items.length ? inner.height + 34 : 140);
        // Avoid huge minimum territory sizes for a single small group.
        if (items.length === 1) {
            t.w = Math.max(240, items[0].w + gap * 2);
            t.h = items[0].h + gap * 2 + 34;
        }
    }
    const flows = new Map<string, TerritoryFlow>();
    for (const f of model.flows) {
        const a = territoryByNode.get(f.from.node.id), b = territoryByNode.get(f.to.node.id);
        if (!a || !b)
            continue;
        if (a === b) {
            a.internal++;
            continue;
        }
        const key = JSON.stringify([a.id, b.id]);
        const link = flows.get(key) ?? { from: a, to: b, count: 0 };
        link.count++;
        flows.set(key, link);
    }
    // Category districts are navigation-only. They never create catalog assets
    // or dependency edges. Use actual kind metadata, not name heuristics.
    const districts: District[] = [];
    const districtByTerritory = new Map<string, District>();
    const databaseNames = new Set<string>();
    if (context === 'schema') {
        for (const t of territories.values()) {
            const node = byId.get(t.assetId);
            const database = node?.database?.trim();
            if (node && (node.asset_type === 'SCHEMA' || relation.has(node.asset_type)) && database) databaseNames.add(database);
        }
    }
    if (context === 'schema' ? databaseNames.size > 1 : territories.size > 32) {
        const groups = new Map<string, District>();
        for (const t of territories.values()) {
            const n = byId.get(t.assetId);
            const type = n?.asset_type ?? '';
            let label: string, key: string;
            if (type === 'DATA_SOURCE' || type === 'EXTRACTION_SOURCE') {
                const kinds = new Set(t.regions.flatMap(r => r.nodes.map(n => n.kind?.trim()).filter((v): v is string => Boolean(v))));
                const kind = n?.kind?.trim() || (kinds.size === 1 ? [...kinds][0] : 'Без категории');
                label = `Источники · ${kind}`;
                key = JSON.stringify(['source', kind]);
            }
            else if (type === 'SCHEMA' || relation.has(type)) {
                label = (context === 'schema' ? n?.database?.trim() : n?.database) || 'База не указана';
                key = JSON.stringify(['database', label]);
            }
            else {
                label = ({ PROCESS: 'Процессы', STORAGE_LOCATION: 'Хранилища', DBT_PROJECT: 'Проекты dbt', DBT_MODEL: 'Модели dbt', S3_BUCKET: 'S3 · Buckets' } as Record<string, string>)[type] ?? (type || 'Другие объекты');
                key = JSON.stringify(['type', type]);
            }
            let d = groups.get(key);
            if (!d) {
                d = { id: `district:${key}`, label, territories: [], x: 0, y: 0, w: 0, h: 0, count: 0 };
                groups.set(key, d);
            }
            d.territories.push(t);
            d.count += type === 'DBT_PROJECT' ? 1 : t.count + Number(anchorIds.has(t.assetId) || type === 'SCHEMA');
            districtByTerritory.set(t.id, d);
        }
        // Pack within each category, retaining all individual provider territories.
        for (const d of groups.values()) {
            d.territories.sort((a, b) => cmp(a.label, b.label) || cmp(a.id, b.id));
            const vertical = d.territories.every(t => {
                const type = byId.get(t.assetId)?.asset_type;
                return type === 'PROCESS' || type === 'STORAGE_LOCATION';
            });
            const inner = pack(d.territories.map(t => ({ w: t.w, h: t.h, move: (x: number, y: number) => { t.x = x + t.w / 2; t.y = y + t.h / 2 + 44; } })), 60, vertical ? .65 : undefined);
            d.w = inner.width;
            d.h = inner.height + 44;
            districts.push(d);
        }
    }
    type Box = Territory | District;
    const boxes: Box[] = districts.length ? districts : [...territories.values()];
    const verticalExtent = new Map<Box, number>();
    const isVerticalBox = (box: Box) => ('territories' in box ? box.territories : [box]).every(t => {
        const type = byId.get(t.assetId)?.asset_type;
        return type === 'PROCESS' || type === 'STORAGE_LOCATION';
    });
    const boxOf = (t: Territory): Box => districtByTerritory.get(t.id) ?? t;
    const links = [...flows.values()].flatMap(f => { const a = boxOf(f.from), b = boxOf(f.to); return a === b ? [] : [{ from: a.id, to: b.id }]; });
    const ranks = flowRanks(boxes.map(b => b.id), links);
    // Align independent dbt branches just before their first consumer without
    // moving sources, processes or physical schemas in the existing layout.
    const firstConsumer = new Map<string, number>();
    for (const { from, to } of links) {
        firstConsumer.set(from, Math.min(firstConsumer.get(from) ?? Infinity, ranks.get(to)!));
    }
    for (const box of boxes) {
        const items = 'territories' in box ? box.territories : [box];
        if (!items.every(t => byId.get(t.assetId)?.asset_type === 'DBT_PROJECT')) continue;
        const consumer = firstConsumer.get(box.id);
        if (consumer !== undefined && consumer > ranks.get(box.id)! + 1) ranks.set(box.id, consumer - 1);
    }
    const byBox = new Map(boxes.map(b => [b.id, b]));
    const neighbours = new Map(boxes.map(b => [b.id, new Set<string>()]));
    for (const l of links) {
        neighbours.get(l.from)!.add(l.to);
        neighbours.get(l.to)!.add(l.from);
    }
    const seen = new Set<string>();
    const components: {
        w: number;
        h: number;
        move: (x: number, y: number) => void;
        key: string;
        count: number;
    }[] = [];
    for (const id of [...byBox.keys()].sort(cmp)) {
        if (seen.has(id))
            continue;
        const queue = [id];
        seen.add(id);
        for (let i = 0; i < queue.length; i++)
            for (const next of neighbours.get(queue[i])!)
                if (!seen.has(next)) {
                    seen.add(next);
                    queue.push(next);
                }
        const columns = new Map<number, Box[]>();
        for (const k of queue) {
            const rank = ranks.get(k) ?? 0;
            const col = columns.get(rank) ?? [];
            col.push(byBox.get(k)!);
            columns.set(rank, col);
        }
        const positions = new Map<Box, Point>();
        const placedLanes: { boxes: Box[]; height: number }[] = [];
        const area = queue.reduce((sum, k) => { const b = byBox.get(k)!; return sum + (b.w + 80) * (b.h + 80); }, 0);
        const targetHeight = Math.max(600, Math.sqrt(area) * .85);
        let x = 0, h = 0;
        // Wide fan-in/fan-out ranks wrap into subcolumns rather than one endless column.
        for (const [, col] of [...columns].sort((a, b) => a[0] - b[0])) {
            col.sort((a, b) => cmp(a.label, b.label) || cmp(a.id, b.id));
            const lanes: Box[][] = [];
            let lane: Box[] = [], height = 0;
            for (const b of col) {
                // Keep small peer groups on the same X, using vertical space first.
                if (col.length > 4 && lane.length && height + b.h > targetHeight) {
                    lanes.push(lane);
                    lane = [];
                    height = 0;
                }
                lane.push(b);
                height += b.h + 80;
            }
            if (lane.length)
                lanes.push(lane);
            for (const lane of lanes) {
                const w = lane.reduce((m, b) => Math.max(m, b.w), 0);
                let y = 0;
                for (const b of lane) {
                    positions.set(b, { x: x + w / 2, y: y + b.h / 2 });
                    y += b.h + 80;
                }
                placedLanes.push({ boxes: lane, height: y - 80 });
                h = Math.max(h, y - 80);
                x += w + 80;
            }
            x += 100;
        }
        // Reserve balanced breathing room above and below the centre line.
        if (placedLanes.some(lane => lane.boxes.length > 1)) h += Math.min(180, h * .2);
        const sparse = queue.length >= 3 && queue.length <= 16;
        for (const [index, { boxes: lane, height }] of placedLanes.entries()) {
            if (lane.length === 1 && isVerticalBox(lane[0])) {
                const box = lane[0];
                const neighbourHeight = Math.max(placedLanes[index - 1]?.height ?? 0, placedLanes[index + 1]?.height ?? 0);
                const target = Math.min(neighbourHeight, box.h * 2);
                if (target > box.h) verticalExtent.set(box, target);
            }
            const slack = h - height;
            const gaps = lane.length - 1;
            const extraGap = gaps > 0 ? Math.min(180, slack * .8 / gaps) : 0;
            const stagger = sparse && gaps === 0 && !verticalExtent.has(lane[0]) ? Math.min(100, slack * .22) * (index % 2 ? 1 : -1) : 0;
            const top = (slack - extraGap * gaps) / 2 + stagger;
            lane.forEach((box, row) => { positions.get(box)!.y += top + row * extraGap; });
        }
        components.push({
            w: x - 180, h, key: id, count: queue.length, move: (dx, dy) => {
                for (const [b, p] of positions) {
                    b.x = p.x + dx;
                    b.y = p.y + dy;
                }
            }
        });
    }
    components.sort((a, b) => b.count - a.count || b.w * b.h - a.w * a.h || cmp(a.key, b.key));
    const world = pack(components, 100);
    for (const d of districts)
        for (const t of d.territories) {
            t.x += d.x - d.w / 2;
            t.y += d.y - d.h / 2;
        }
    for (const t of territories.values()) {
        for (const r of t.regions) {
            const offset = regionOffsets.get(r.id)!;
            const x = t.x - t.w / 2 + offset.x, y = t.y - t.h / 2 + offset.y;
            const dx = x - r.x, dy = y - r.y;
            r.x = x;
            r.y = y;
            for (const n of r.nodes) {
                const p = model.points.get(n.id)!;
                p.x += dx;
                p.y += dy;
            }
        }
    }
    for (const t of territories.values()) {
        if (!t.headerAssetId) continue;
        const p = model.points.get(t.headerAssetId)!;
        p.x = t.x;
        p.y = t.y - t.h / 2 + 18;
    }
    // Borrow height from adjacent lanes without enlarging the packed component.
    for (const [box, height] of verticalExtent) {
        const factor = height / box.h;
        const center = box.y;
        const stretchY = (y: number) => center + (y - center) * factor;
        for (const t of 'territories' in box ? box.territories : [box]) {
            t.y = stretchY(t.y);
            t.h *= factor;
            if (t.headerAssetId) {
                const header = model.points.get(t.headerAssetId)!;
                header.y = stretchY(header.y);
            }
            for (const r of t.regions) {
                r.y = stretchY(r.y);
                r.h *= factor;
                for (const n of r.nodes) {
                    const point = model.points.get(n.id)!;
                    point.y = stretchY(point.y);
                }
            }
        }
        box.h = height;
    }
    // The reference uses an oblique plane: compress vertical distances and area
    // together, preserving every coordinate and non-overlap at every zoom.
    const vertical = .68;
    for (const t of territories.values()) {
        t.y *= vertical;
        t.h *= vertical;
    }
    for (const r of model.regions) {
        r.y *= vertical;
        r.h *= vertical;
    }
    for (const p of model.points.values())
        p.y *= vertical;
    for (const t of territories.values()) {
        if (t.headerAssetId) model.points.get(t.headerAssetId)!.y = t.y - t.h / 2 + 18;
    }
    for (const d of districts) {
        d.y *= vertical;
        d.h *= vertical;
    }
    world.height *= vertical;
    return {
        ...model, ...world,
        regions: model.regions.filter(r => !headerRegions.has(r.id)),
        aggregate: model.aggregate.filter(f => !headerRegions.has(f.from.id) && !headerRegions.has(f.to.id)),
        districts, districtByTerritory, territories: [...territories.values()], territoryByNode, territoryFlows: [...flows.values()]
    };
};
/** Local flow context over the existing layout. Membership alone is not a dependency. */
export const atlasChainContext = (model: AtlasModel, id: string) => {
    const point = model.points.get(id);
    if (!point) return null;
    const home = model.territoryByNode.get(id);
    const group = home?.assetId === id ? home : undefined;
    const points = new Set([id]);
    const territories = new Set<Territory>(home ? [home] : []);
    for (const flow of model.incident.get(id) ?? []) {
        points.add(flow.from.node.id);
        points.add(flow.to.node.id);
    }
    for (const pointId of points) {
        const territory = model.territoryByNode.get(pointId);
        if (territory) territories.add(territory);
    }
    if (group) {
        for (const flow of model.territoryFlows) {
            if (flow.from === group) territories.add(flow.to);
            if (flow.to === group) territories.add(flow.from);
        }
    }
    const districts = new Set<District>();
    for (const territory of territories) {
        const district = model.districtByTerritory.get(territory.id);
        if (district) districts.add(district);
    }
    const boxes = group ? [...territories] : [...points].map(pointId => ({ ...model.points.get(pointId)!, w: 160, h: 110 }));
    const left = Math.min(...boxes.map(box => box.x - box.w / 2));
    const right = Math.max(...boxes.map(box => box.x + box.w / 2));
    const top = Math.min(...boxes.map(box => box.y - box.h / 2));
    const bottom = Math.max(...boxes.map(box => box.y + box.h / 2));
    return { group, points, territories, districts, bounds: { x: (left + right) / 2, y: (top + bottom) / 2, w: right - left, h: bottom - top } };
};

/** Focus a territory and its direct neighbours without relaying out the world. */
export const atlasFocusBounds = (model: AtlasModel, id: string, highlightedEdges?: ReadonlySet<string>) => {
    const t = model.territoryByNode.get(id);
    if (!t)
        return null;
    const neighbours = new Set<Territory>([t]);
    for (const f of model.territoryFlows) {
        if (f.from === t)
            neighbours.add(f.to);
        if (f.to === t)
            neighbours.add(f.from);
    }
    if (highlightedEdges?.size)
        for (const f of model.flows)
            if (highlightedEdges.has(f.edge.id)) {
                const a = model.territoryByNode.get(f.from.node.id), b = model.territoryByNode.get(f.to.node.id);
                if (a)
                    neighbours.add(a);
                if (b)
                    neighbours.add(b);
            }
    const list = neighbours.size <= 8 ? [...neighbours] : [t];
    return { left: Math.min(...list.map(r => r.x - r.w / 2)), right: Math.max(...list.map(r => r.x + r.w / 2)), top: Math.min(...list.map(r => r.y - r.h / 2)), bottom: Math.max(...list.map(r => r.y + r.h / 2)) };
};
/** Search matches and one-hop real dependency context. Membership is not a flow. */
export const atlasSearch = (model: AtlasModel, ids: ReadonlySet<string>) => {
    const matches = new Set<string>(), neighbours = new Set<string>(), edges = new Set<string>();
    const territories = new Map<string, number>(), districts = new Map<string, number>(), regions = new Map<string, number>();
    for (const id of ids) {
        const p = model.points.get(id);
        if (!p)
            continue;
        matches.add(id);
        const t = model.territoryByNode.get(id);
        if (t) {
            territories.set(t.id, (territories.get(t.id) ?? 0) + 1);
            const d = model.districtByTerritory.get(t.id);
            if (d)
                districts.set(d.id, (districts.get(d.id) ?? 0) + 1);
        }
        if (p.region)
            regions.set(p.region.id, (regions.get(p.region.id) ?? 0) + 1);
        for (const f of model.incident.get(id) ?? []) {
            edges.add(f.edge.id);
            neighbours.add(f.from.node.id);
            neighbours.add(f.to.node.id);
        }
    }
    for (const id of matches)
        neighbours.delete(id);
    return { matches, neighbours, edges, territories, districts, regions };
};
export type AtlasSearch = ReturnType<typeof atlasSearch>;
/** Explicit compact search projection, no fabricated edges or duplicated assets. */
export const atlasSearchScope = (model: AtlasModel, search: AtlasSearch, nodes: readonly LineageNode[], edges: readonly LineageEdge[]) => {
    const ids = new Set([...search.matches, ...search.neighbours]);
    const parents = new Map<string, string[]>();
    for (const e of edges)
        if (e.relationship_type === 'CONTAINS') {
            const list = parents.get(e.to_asset_id) ?? [];
            list.push(e.from_asset_id);
            parents.set(e.to_asset_id, list);
        }
    const queue = [...ids];
    for (let i = 0; i < queue.length; i++) {
        const id = queue[i], t = model.territoryByNode.get(id);
        for (const parent of [...(parents.get(id) ?? []), ...(t && t.id === t.assetId ? [t.assetId] : [])])
            if (!ids.has(parent)) {
                ids.add(parent);
                queue.push(parent);
            }
    }
    return { nodes: nodes.filter(n => ids.has(n.id)), edges: edges.filter(e => ids.has(e.from_asset_id) && ids.has(e.to_asset_id)) };
};
