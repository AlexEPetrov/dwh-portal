import type { LineageEdge, LineageNode } from '@shared/api/generated';
import { relationSchemaId } from './lineageExport';
import { buildPanoramaModel, flowRanks, type PanoramaModel, type Region, type Point, PITCH } from './lineagePanoramaModel';
export type Territory = Point & {
    id: string;
    label: string;
    regions: Region[];
    assetId: string;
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
export type AtlasModel = PanoramaModel & {
    territories: Territory[];
    territoryByNode: Map<string, Territory>;
    territoryFlows: TerritoryFlow[];
};
export const atlasLevel = (scale: number) => scale * PITCH < 18 ? 'regions' : scale * PITCH < 64 ? 'objects' : 'labels';
export type AtlasContext = 'schema' | 'sources';
const relation = new Set(['TABLE', 'VIEW', 'MATERIALIZED_VIEW']);
const cmp = (a: string, b: string) => a.localeCompare(b, 'ru') || (a < b ? -1 : a > b ? 1 : 0);
export const assetContext = (node?: LineageNode): AtlasContext => !node || node.asset_type === 'SCHEMA' || relation.has(node.asset_type) ? 'schema' : 'sources';
export const contextQuery = (context: AtlasContext) => context === 'sources' ? '?from=sources' : '';
/** Projected schema ids and native ids address the same physical schema. */
export const resolveAtlasAsset = (nodes: readonly LineageNode[], id?: string | null, original?: LineageNode) => {
    if (!id)
        return undefined;
    return nodes.find(n => n.id === id) ?? nodes.find(n => n.asset_type === 'SCHEMA' && relationSchemaId(n) === (original?.asset_type === 'SCHEMA' ? relationSchemaId(original) : id));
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
}[], gap: number) => {
    const area = items.reduce((sum, r) => sum + (r.w + gap) * (r.h + gap), 0);
    const target = items.reduce((m, r) => Math.max(m, r.w), Math.max(Math.sqrt(area * 1.5), 1));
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
export const buildAtlasModel = (nodes: readonly LineageNode[], edges: readonly LineageEdge[]): AtlasModel => {
    const model = buildPanoramaModel(nodes, edges, 'flow');
    const byId = new Map(nodes.map(n => [n.id, n]));
    const parents = new Map<string, string>();
    for (const e of edges)
        if (e.relationship_type === 'CONTAINS' && e.from_asset_id !== e.to_asset_id && byId.has(e.from_asset_id) && byId.has(e.to_asset_id)) {
            const old = parents.get(e.to_asset_id);
            if (!old || cmp(e.from_asset_id, old) < 0)
                parents.set(e.to_asset_id, e.from_asset_id);
        }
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
    const gap = 46;
    // Regions retain the reference's area and object coordinates relative to their own centre.
    const regionOffsets = new Map<string, Point>();
    for (const t of territories.values()) {
        t.regions.sort((a, b) => cmp(a.type, b.type) || cmp(a.id, b.id));
        const items = t.regions.map(r => ({ w: r.w, h: r.h, move: (x: number, y: number) => regionOffsets.set(r.id, { x: x + r.w / 2, y: y + r.h / 2 + 34 }) }));
        // Put type areas side by side for small groups, as in the reference panorama.
        const inner = items.length <= 3 && items.length > 0 ? (() => { let x = gap, h = 0; for (const item of items) {
            item.move(x, gap);
            x += item.w + gap;
            h = Math.max(h, item.h);
        } return { width: x, height: h + gap * 2 }; })() : pack(items, gap);
        t.w = Math.max(240, items.length ? inner.width : 240);
        t.h = Math.max(140, items.length ? inner.height + 34 : 140);
        // Avoid huge minimum territory sizes for a single small group.
        if (items.length === 1) {
            t.w = Math.max(240, items[0].w + gap * 2);
            t.h = items[0].h + gap * 2 + 34;
        }
    }
    const flows = new Map<string, TerritoryFlow>();
    const adj = new Map([...territories.keys()].map(id => [id, new Set<string>()]));
    for (const f of model.flows) {
        const a = territoryByNode.get(f.from.node.id), b = territoryByNode.get(f.to.node.id);
        if (!a || !b)
            continue;
        if (a === b) {
            a.internal++;
            continue;
        }
        adj.get(a.id)!.add(b.id);
        adj.get(b.id)!.add(a.id);
        const key = JSON.stringify([a.id, b.id]);
        const link = flows.get(key) ?? { from: a, to: b, count: 0 };
        link.count++;
        flows.set(key, link);
    }
    const links = [...flows.values()].map(f => ({ from: f.from.id, to: f.to.id }));
    const ranks = flowRanks([...territories.keys()], links);
    const seen = new Set<string>();
    const components: {
        w: number;
        h: number;
        move: (x: number, y: number) => void;
        key: string;
        count: number;
    }[] = [];
    for (const id of [...territories.keys()].sort(cmp)) {
        if (seen.has(id))
            continue;
        const queue = [id];
        seen.add(id);
        for (let i = 0; i < queue.length; i++)
            for (const next of adj.get(queue[i])!)
                if (!seen.has(next)) {
                    seen.add(next);
                    queue.push(next);
                }
        const columns = new Map<number, Territory[]>();
        for (const k of queue) {
            const rank = ranks.get(k) ?? 0;
            const col = columns.get(rank) ?? [];
            col.push(territories.get(k)!);
            columns.set(rank, col);
        }
        const positions = new Map<Territory, Point>();
        let x = 0, h = 0;
        for (const [, col] of [...columns].sort((a, b) => a[0] - b[0])) {
            col.sort((a, b) => cmp(a.label, b.label) || cmp(a.id, b.id));
            const w = col.reduce((m, t) => Math.max(m, t.w), 0);
            let y = 0;
            for (const t of col) {
                positions.set(t, { x: x + w / 2, y: y + t.h / 2 });
                y += t.h + 80;
            }
            h = Math.max(h, y - 80);
            x += w + 180;
        }
        // Centre shorter columns vertically so converging flows read as a composition.
        for (const col of columns.values()) {
            const ch = col.reduce((sum, t) => sum + t.h, 0) + 80 * (col.length - 1);
            for (const t of col)
                positions.get(t)!.y += (h - ch) / 2;
        }
        components.push({ w: x - 180, h, key: id, count: queue.length, move: (dx, dy) => { for (const [t, p] of positions) {
                t.x = p.x + dx;
                t.y = p.y + dy;
            } } });
    }
    components.sort((a, b) => b.count - a.count || b.w * b.h - a.w * a.h || cmp(a.key, b.key));
    const world = pack(components, 100);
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
    for (const a of model.anchors) {
        const t = territoryByNode.get(a.node.id)!;
        a.x = t.x;
        a.y = t.y - t.h / 2 + 22;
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
    world.height *= vertical;
    return { ...model, ...world, territories: [...territories.values()], territoryByNode, territoryFlows: [...flows.values()] };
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
