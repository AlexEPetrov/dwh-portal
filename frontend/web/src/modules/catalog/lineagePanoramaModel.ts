import type { LineageEdge, LineageNode } from '@shared/api/generated';
import { flowEndpoints } from './components/lineageFlow';

export type GraphParts = { nodes: LineageNode[]; edges: LineageEdge[] };
export type Direction = 'downstream' | 'both';

/** Membership is not a dependency. Walk each direction independently, never through siblings. */
export const scopePanorama = (nodes: readonly LineageNode[], edges: readonly LineageEdge[], root: string, direction: Direction, includeMembers = false, memberIds: readonly string[] = [], includeAncestors = true): GraphParts => {
    const byId = new Map(nodes.map((node) => [node.id, node]));
    if (!byId.has(root)) return { nodes: [], edges: [] };
    const next = new Map<string, string[]>();
    const prev = new Map<string, string[]>();
    const add = (index: Map<string, string[]>, a: string, b: string) => {
        const values = index.get(a) ?? [];
        values.push(b);
        index.set(a, values);
    };
    for (const edge of edges) {
        if (edge.relationship_type === 'CONTAINS') continue;
        const ends = flowEndpoints(edge, byId);
        if (!ends) continue;
        add(next, ends.left.id, ends.right.id);
        add(prev, ends.right.id, ends.left.id);
    }
    const seeds = new Set([root, ...memberIds.filter(id => byId.has(id))]);
    if (includeMembers) {
        const children = new Map<string, string[]>();
        for (const edge of edges) if (edge.relationship_type === 'CONTAINS' && byId.has(edge.to_asset_id)) add(children, edge.from_asset_id, edge.to_asset_id);
        const queue = [...seeds];
        for (let i = 0; i < queue.length; i += 1) for (const child of children.get(queue[i]) ?? []) {
            if (!seeds.has(child)) { seeds.add(child); queue.push(child); }
        }
    }
    const walk = (index: Map<string, string[]>) => {
        const seen = new Set(seeds);
        const queue = [...seeds];
        for (let i = 0; i < queue.length; i += 1) {
            for (const id of index.get(queue[i]) ?? []) {
                if (!seen.has(id)) { seen.add(id); queue.push(id); }
            }
        }
        return seen;
    };
    const kept = walk(next);
    if (direction === 'both') for (const id of walk(prev)) kept.add(id);
    if (!includeAncestors) {
        return { nodes: nodes.filter(node => kept.has(node.id)), edges: edges.filter(edge => kept.has(edge.from_asset_id) && kept.has(edge.to_asset_id)) };
    }
    // Include explicit ancestors for context, not their other members.
    const parents = new Map<string, string[]>();
    for (const edge of edges) {
        if (edge.relationship_type === 'CONTAINS' && byId.has(edge.from_asset_id)) add(parents, edge.to_asset_id, edge.from_asset_id);
    }
    const queue = [...kept];
    for (let i = 0; i < queue.length; i += 1) {
        for (const parent of parents.get(queue[i]) ?? []) {
            if (!kept.has(parent)) { kept.add(parent); queue.push(parent); }
        }
    }
    return { nodes: nodes.filter((node) => kept.has(node.id)), edges: edges.filter((edge) => kept.has(edge.from_asset_id) && kept.has(edge.to_asset_id)) };
};

/** Catalog roots: external sources plus extractions with no owning data source. */
export const sourceRoots = (nodes: readonly LineageNode[], edges: readonly LineageEdge[]) => {
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const owned = new Set<string>();
    for (const edge of edges) {
        if (edge.relationship_type !== 'EXTRACTS_TO') continue;
        const ends = flowEndpoints(edge, byId);
        if (ends?.left.asset_type === 'DATA_SOURCE' && ends.right.asset_type === 'EXTRACTION_SOURCE') owned.add(ends.right.id);
    }
    return nodes.filter((node) => node.asset_type === 'DATA_SOURCE' || (node.asset_type === 'EXTRACTION_SOURCE' && !owned.has(node.id)));
};

const RELATIONS = new Set(['TABLE', 'VIEW', 'MATERIALIZED_VIEW']);
const TYPES = ['TABLE', 'VIEW', 'MATERIALIZED_VIEW'];
export const PITCH = 84;
const PAD = 48;
export type Point = {
    x: number;
    y: number;
};
export type Region = {
    id: string;
    owner: string;
    label: string;
    type: string;
    nodes: LineageNode[];
    x: number;
    y: number;
    w: number;
    h: number;
    cols: number;
    primary: boolean;
    internal: number;
};
export type ObjectPoint = Point & {
    node: LineageNode;
    region?: Region;
};
export type Flow = {
    from: ObjectPoint;
    to: ObjectPoint;
    edge: LineageEdge;
};
export type RegionFlow = {
    from: Region;
    to: Region;
    count: number;
};
export type PanoramaModel = {
    regions: Region[];
    points: Map<string, ObjectPoint>;
    anchors: ObjectPoint[];
    flows: Flow[];
    aggregate: RegionFlow[];
    incident: Map<string, Flow[]>;
    width: number;
    height: number;
};
const compare = (a: string, b: string) => a.localeCompare(b, 'ru');
const schemaKey = (n: LineageNode) => JSON.stringify([n.database ?? '', n.schema_name ?? '']);
/** A schema opened from the source overview keeps its raw upstream and downstream
 * context. A projected schema identity may be absent from the raw catalog. */
export const scopeSchemaFlow = (nodes: readonly LineageNode[], edges: readonly LineageEdge[], schema: LineageNode) => {
    const raw = nodes.find(n => n.id === schema.id && n.asset_type === 'SCHEMA') ?? nodes.find(n => n.asset_type === 'SCHEMA' && schemaKey(n) === schemaKey(schema)) ?? schema;
    const all = nodes.some(n => n.id === raw.id) ? nodes : [...nodes, raw];
    const members = nodes.filter(n => RELATIONS.has(n.asset_type) && schemaKey(n) === schemaKey(raw)).map(n => n.id);
    return { rootId: raw.id, ...scopePanorama(all, edges, raw.id, 'both', true, members) };
};
const shape = (count: number, small = false, vertical = false) => {
    const oneColumn = (small && count <= 4) || (vertical && count <= 3);
    const cols = oneColumn ? 1 : Math.max(1, Math.ceil(Math.sqrt(count * (vertical ? .6 : 1.25))));
    return { cols, w: Math.max(small ? 250 : 0, cols * PITCH + PAD * 2), h: Math.ceil(count / cols) * PITCH + PAD * 2 };
};
/** The reference panorama: schema rows, type lanes, variable-area regions, every asset has a position.
 * For a source/project the same regions are arranged by actual flow ranks instead of SQL types. */
export const buildPanoramaModel = (nodes: readonly LineageNode[], edges: readonly LineageEdge[], mode: 'schema' | 'flow' = 'schema', rootId = '', atlasOwners?: ReadonlyMap<string, string>): PanoramaModel => {
    const byId = new Map(nodes.map(n => [n.id, n]));
    const schemaByKey = new Map(nodes.filter(n => n.asset_type === 'SCHEMA').map(n => [schemaKey(n), n]));
    const parent = new Map<string, LineageNode>();
    for (const e of edges) {
        if (e.relationship_type !== 'CONTAINS')
            continue;
        const a = byId.get(e.from_asset_id), b = byId.get(e.to_asset_id);
        if (!a || !b || a.id === b.id)
            continue;
        const old = parent.get(b.id);
        if (!old || (a.asset_type === 'SCHEMA' && old.asset_type !== 'SCHEMA' && RELATIONS.has(b.asset_type)) || (a.asset_type === old.asset_type && compare(a.id, old.id) < 0))
            parent.set(b.id, a);
    }
    const ownerOf = (n: LineageNode) => atlasOwners?.has(n.id) ? byId.get(atlasOwners.get(n.id)!) : RELATIONS.has(n.asset_type) ? (parent.get(n.id)?.asset_type === 'SCHEMA' ? parent.get(n.id) : schemaByKey.get(schemaKey(n)) ?? parent.get(n.id)) : parent.get(n.id);
    const regions = new Map<string, Region>();
    const regionByNode = new Map<string, Region>();
    const anchors: ObjectPoint[] = [];
    const points = new Map<string, ObjectPoint>();
    const flowEndpointsIds = new Set(edges.filter(e => e.relationship_type !== 'CONTAINS').flatMap(e => [e.from_asset_id, e.to_asset_id]));
    for (const n of nodes) {
        if (n.asset_type === 'SCHEMA' && (mode === 'schema' || !flowEndpointsIds.has(n.id))) {
            const p = { node: n, x: 0, y: 0 };
            anchors.push(p);
            points.set(n.id, p);
            continue;
        }
        const owner = ownerOf(n);
        const key = owner?.id ?? (RELATIONS.has(n.asset_type) ? schemaKey(n) : '');
        const singleton = (['DATA_SOURCE', 'EXTRACTION_SOURCE', 'STORAGE_LOCATION', 'SCHEMA'].includes(n.asset_type) && !(atlasOwners?.has(n.id) && n.asset_type !== 'SCHEMA')) || n.id === rootId;
        const id = JSON.stringify([key, n.asset_type, singleton || (atlasOwners && n.asset_type === 'DBT_PROJECT') ? n.id : '']);
        let r = regions.get(id);
        if (!r) {
            r = { id, owner: key, label: owner?.display_name ?? (RELATIONS.has(n.asset_type) ? [n.database, n.schema_name].filter(Boolean).join('.') : ''), type: n.asset_type, nodes: [], x: 0, y: 0, w: 0, h: 0, cols: 0, primary: owner?.id === rootId || n.id === rootId, internal: 0 };
            regions.set(id, r);
        }
        r.nodes.push(n);
        regionByNode.set(n.id, r);
    }
    for (const r of regions.values()) {
        r.nodes.sort((a, b) => compare(a.display_name, b.display_name) || compare(a.id, b.id));
        const vertical = Boolean(atlasOwners) && (r.type === 'PROCESS' || r.type === 'STORAGE_LOCATION');
        Object.assign(r, shape(r.nodes.length, mode === 'schema' && nodes.length <= 20, vertical));
    }
    const rawFlows = edges.flatMap(edge => {
        if (edge.relationship_type === 'CONTAINS')
            return [];
        const ends = flowEndpoints(edge, byId);
        return ends ? [{ edge, from: ends.left.id, to: ends.right.id }] : [];
    });
    let width = 0, height = 0;
    if (mode === 'schema') {
        const rows = new Map<string, {
            label: string;
            regions: Region[];
            anchors: ObjectPoint[];
        }>();
        const row = (key: string, label: string) => {
            let r = rows.get(key); if (!r) {
                r = { label, regions: [], anchors: [] };
                rows.set(key, r);
            } return r;
        };
        for (const a of anchors)
            row(a.node.id, a.node.display_name).anchors.push(a);
        for (const r of regions.values())
            row(r.owner, r.label).regions.push(r);
        const ordered = [...rows.entries()].sort((a, b) => compare(b[1].label, a[1].label));
        const primary = ordered.findIndex(([key]) => key === rootId);
        if (primary >= 0)
            ordered.splice(Math.floor(ordered.length / 2), 0, ordered.splice(primary, 1)[0]);
        const types = [...new Set([...regions.values()].map(r => r.type))].sort((a, b) => (TYPES.indexOf(a) < 0 ? 99 : TYPES.indexOf(a)) - (TYPES.indexOf(b) < 0 ? 99 : TYPES.indexOf(b)) || compare(a, b));
        const laneWidths = new Map<string, number>();
        for (const r of regions.values())
            laneWidths.set(r.type, Math.max(laneWidths.get(r.type) ?? 0, r.w));
        const lanes = new Map<string, number>();
        let x = 300;
        for (const t of types) {
            const w = laneWidths.get(t)!;
            lanes.set(t, x + w / 2);
            x += w + 125;
        }
        let y = 65;
        for (const [, row] of ordered) {
            const h = row.regions.reduce((v, r) => Math.max(v, r.h), 180), mid = y + h / 2;
            for (const a of row.anchors) {
                a.x = 125;
                a.y = mid;
            }
            for (const r of row.regions) {
                r.x = lanes.get(r.type)!;
                r.y = mid;
            }
            y += h + 130;
        }
        width = Math.max(450, x - 65);
        height = Math.max(260, y - 65);
    }
    else {
        const links = rawFlows.flatMap(f => { const a = regionByNode.get(f.from), b = regionByNode.get(f.to); return a && b ? [{ from: a.id, to: b.id }] : []; });
        const ranks = flowRanks([...regions.keys()], links);
        const connected = new Set(links.flatMap(l => [l.from, l.to]));
        for (const e of edges) {
            if (e.relationship_type !== 'CONTAINS')
                continue;
            const a = regionByNode.get(e.from_asset_id), b = regionByNode.get(e.to_asset_id);
            if (a && b && !connected.has(a.id))
                ranks.set(a.id, ranks.get(b.id) ?? 0);
        }
        const cols = new Map<number, Region[]>();
        for (const r of regions.values()) {
            const rank = ranks.get(r.id) ?? 0;
            const col = cols.get(rank) ?? [];
            col.push(r);
            cols.set(rank, col);
        }
        let x = 65;
        for (const [, col] of [...cols].sort((a, b) => a[0] - b[0])) {
            const w = col.reduce((v, r) => Math.max(v, r.w), 0);
            let y = 160;
            col.sort((a, b) => compare(a.label, b.label) || compare(a.type, b.type) || compare(a.id, b.id));
            for (const r of col) {
                r.x = x + w / 2;
                r.y = y + r.h / 2;
                y += r.h + 130;
            }
            x += w + 150;
            height = Math.max(height, y - 65);
        }
        width = Math.max(450, x - 85);
        height = Math.max(260, height);
        // Schema membership is a spatial annotation, never an additional flow stage.
        const firstRegionByOwner = new Map<string, Region>();
        for (const r of regions.values()) {
            const old = firstRegionByOwner.get(r.owner);
            if (!old || r.x < old.x || r.x === old.x && r.y < old.y)
                firstRegionByOwner.set(r.owner, r);
        }
        let unplaced = 0;
        for (const a of anchors) {
            const r = firstRegionByOwner.get(a.node.id);
            if (r) {
                a.x = r.x;
                a.y = r.y - r.h / 2 - 100;
            }
            else {
                a.x = 100;
                a.y = height + 40 + unplaced++ * 100;
            }
        }
        if (unplaced)
            height += unplaced * 100 + 50;
    }
    for (const r of regions.values())
        r.nodes.forEach((node, i) => {
            const row = Math.floor(i / r.cols), col = i % r.cols, count = Math.min(r.cols, r.nodes.length - row * r.cols);
            points.set(node.id, { node, region: r, x: r.x + (col - (count - 1) / 2) * PITCH, y: r.y - r.h / 2 + PAD + PITCH / 2 + row * PITCH });
        });
    // The reference's oblique map compresses the vertical axis. Keep the layout
    // geometry stable across zoom levels, including every individual object.
    if (mode === 'schema') {
        const vertical = .68;
        for (const r of regions.values()) {
            r.y *= vertical;
            r.h *= vertical;
        }
        for (const p of points.values())
            p.y *= vertical;
        height *= vertical;
    }
    const flows: Flow[] = [];
    const incident = new Map<string, Flow[]>();
    const aggregate = new Map<string, RegionFlow>();
    for (const f of rawFlows) {
        const from = points.get(f.from), to = points.get(f.to);
        if (!from || !to)
            continue;
        const flow = { from, to, edge: f.edge };
        flows.push(flow);
        for (const id of new Set([f.from, f.to])) {
            const list = incident.get(id) ?? [];
            list.push(flow);
            incident.set(id, list);
        }
        if (!from.region || !to.region)
            continue;
        if (from.region === to.region) {
            from.region.internal++;
            continue;
        }
        const key = JSON.stringify([from.region.id, to.region.id]);
        const a = aggregate.get(key) ?? { from: from.region, to: to.region, count: 0 };
        a.count++;
        aggregate.set(key, a);
    }
    return { regions: [...regions.values()], points, anchors, flows, aggregate: [...aggregate.values()], incident, width, height };
};
/** Screen-space LOD, not a destructive cap on graph data. */
export const panoramaLevel = (scale: number) => scale * PITCH >= 64 ? 'labels' : scale * PITCH >= 5 ? 'objects' : 'regions';
/** Longest-path ranks on the SCC condensation DAG. Iterative DFS avoids stack overflow. */
export const flowRanks = (ids: readonly string[], links: readonly { from: string; to: string }[]) => {
    const next = new Map(ids.map((id) => [id, [] as string[]]));
    const prev = new Map(ids.map((id) => [id, [] as string[]]));
    for (const { from, to } of links) {
        if (!next.has(from) || !next.has(to)) continue;
        next.get(from)!.push(to); prev.get(to)!.push(from);
    }
    const seen = new Set<string>();
    const finished: string[] = [];
    for (const id of ids) {
        if (seen.has(id)) continue;
        seen.add(id);
        const stack = [{ id, index: 0 }];
        while (stack.length) {
            const frame = stack[stack.length - 1];
            const children = next.get(frame.id)!;
            if (frame.index === children.length) { finished.push(frame.id); stack.pop(); continue; }
            const child = children[frame.index++];
            if (!seen.has(child)) { seen.add(child); stack.push({ id: child, index: 0 }); }
        }
    }
    const component = new Map<string, number>();
    let count = 0;
    for (const id of finished.reverse()) {
        if (component.has(id)) continue;
        const queue = [id]; component.set(id, count);
        for (let i = 0; i < queue.length; i += 1) for (const parent of prev.get(queue[i])!) {
            if (!component.has(parent)) { component.set(parent, count); queue.push(parent); }
        }
        count += 1;
    }
    const dag = Array.from({ length: count }, () => new Set<number>());
    const indegree = Array(count).fill(0) as number[];
    const rank = Array(count).fill(0) as number[];
    for (const { from, to } of links) {
        const a = component.get(from), b = component.get(to);
        if (a === undefined || b === undefined || a === b || dag[a].has(b)) continue;
        dag[a].add(b); indegree[b] += 1;
    }
    const queue = indegree.flatMap((degree, i) => degree === 0 ? [i] : []);
    for (let i = 0; i < queue.length; i += 1) for (const child of dag[queue[i]]) {
        rank[child] = Math.max(rank[child], rank[queue[i]] + 1);
        if (--indegree[child] === 0) queue.push(child);
    }
    return new Map(ids.map((id) => [id, rank[component.get(id)!]]));
};
