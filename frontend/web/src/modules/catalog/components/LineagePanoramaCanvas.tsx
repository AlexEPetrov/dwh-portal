import { useEffect, useMemo, useRef, useState } from 'react';
import { atlasChainContext, atlasFocusBounds, atlasLevel, atlasPointLabel, type AtlasModel, type AtlasSearch, type District, type Territory } from '../lineageAtlasModel';
import { PITCH, type ObjectPoint, type Point, type Region } from '../lineagePanoramaModel';
import { ruCardType as ruAssetLabel } from '../ruLabels';
type Camera = {
    x: number;
    y: number;
    scale: number;
    angle: number;
    pitch: number;
};
const ORBIT_START_PITCH = .75;
const nodeGlyphs: Readonly<Record<string, string>> = {
    SCHEMA: 'M1 1H11V11H1Z M3 6H9 M6 3V9',
    TABLE: 'M1 2H11V10H1Z',
    VIEW: 'M1 6L6 1L11 6L6 11Z',
    MATERIALIZED_VIEW: 'M3 1H11V9H10 M1 3H9V11H1Z',
    DATA_SOURCE: 'M11 6A5 5 0 1 1 1 6A5 5 0 1 1 11 6Z',
    EXTRACTION_SOURCE: 'M6 1L11 10H1Z',
    PROCESS: 'M3 1H9L12 6L9 11H3L0 6Z',
    STORAGE_LOCATION: 'M1 3C1 0 11 0 11 3V9C11 12 1 12 1 9Z M1 3C1 6 11 6 11 3',
};
const fallbackGlyph = 'M3 1H9L11 3V9L9 11H3L1 9V3Z';
const palette: Record<string, string> = { SCHEMA: '#64748b', TABLE: '#4a7bc2', VIEW: '#8eaedf', MATERIALIZED_VIEW: '#a3b5d0', DATA_SOURCE: '#ae8547', EXTRACTION_SOURCE: '#bd9b64', PROCESS: '#9378c1', STORAGE_LOCATION: '#56868b' };
const typeColor = (type?: string) => type ? palette[type] ?? '#7893b0' : '#7893b0';
const nightInk: Readonly<Record<string, string>> = {
    '#d9e4ef': '#0b1220', '#e5eef9': '#233e60', '#edf3f9': '#18283e', '#356ca9': '#6ba7ea',
    '#b9ccdf': '#4a6280', '#b4cce7': '#294a70', '#d8e5f2': '#21344d', '#c4d5e7': '#475f7e',
    '#e3edf9': '#223b5c', '#f8fafc': '#17263a', '#123f72': '#9bcdff', '#c1d2e4': '#526e91',
    '#dce9f8': '#2b4667', '#739ac7': '#79ace5', '#c7d7e8': '#536b89', '#245b9b': '#80bdff',
    '#7292b68c': '#9ab9dfad', '#174e90': '#b1d8ff', '#6b8eae': '#789aba', '#24476e': '#d0e4fd',
};
const typeName = (type: string) => (({ TABLE: 'таблицы', VIEW: 'представления', MATERIALIZED_VIEW: 'мат. представления' } as Record<string, string>)[type] ?? ruAssetLabel(type));
const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
const rotate = (p: Point, a: number) => ({ x: p.x * Math.cos(a) - p.y * Math.sin(a), y: p.x * Math.sin(a) + p.y * Math.cos(a) });
const boundary = (r: Pick<Region, 'x' | 'y' | 'w' | 'h'>, p: Point) => { const dx = p.x - r.x, dy = p.y - r.y; const f = Math.min(dx ? r.w / 2 / Math.abs(dx) : Infinity, dy ? r.h / 2 / Math.abs(dy) : Infinity); return Number.isFinite(f) ? { x: r.x + dx * f, y: r.y + dy * f } : { x: r.x, y: r.y }; };
// Only the most recent camera for each projection is retained across view switches.
const savedCameras = new Map<string, {
    selected?: string;
    camera: Camera;
    w: number;
    h: number;
    worldW: number;
    worldH: number;
}>();
const LineagePanoramaCanvas = ({ model, selected, focus, onSelect, onReset, cameraKey, highlightedEdges, search, chainMode, dark, fitOverview, resetCameraOnMount }: {
    model: AtlasModel;
    cameraKey: string;
    highlightedEdges?: ReadonlySet<string>;
    search?: AtlasSearch;
    chainMode?: boolean;
    dark?: boolean;
    fitOverview?: boolean;
    resetCameraOnMount?: boolean;
    onReset: () => void;
    selected?: string;
    focus: {
        id: string;
        revision: number;
    } | null;
    onSelect: (id: string) => void;
}) => {
    const ref = useRef<HTMLCanvasElement>(null), host = useRef<HTMLDivElement>(null);
    const [size, setSize] = useState({ w: 1, h: 1 }), [camera, setCamera] = useState<Camera | null>(null), [mode, setMode] = useState<'pan' | 'rotate'>('pan');
    const [hover, setHover] = useState<ObjectPoint | Territory | District | null>(null);
    const hoveredPoint = hover && 'node' in hover ? hover : null;
    const legendTypes = useMemo(() => [...new Set([...model.points.values()].map(point => point.node.asset_type))], [model]);
    const glyphPaths = useMemo(() => new Map(legendTypes.map(type => [type, new Path2D(nodeGlyphs[type] ?? fallbackGlyph)])), [legendTypes]);
    const chain = useMemo(() => chainMode && selected ? atlasChainContext(model, selected) : null, [chainMode, model, selected]);
    const selectedSchema = selected && model.points.get(selected)?.node.asset_type === 'SCHEMA' ? chain?.group : undefined;
    const drag = useRef<{
        x: number;
        y: number;
        id: number;
        moved: boolean;
        tool: 'pan' | 'rotate';
        select: boolean;
    } | null>(null);
    const hits = useRef<{
        point: ObjectPoint;
        x: number;
        y: number;
        r: number;
    }[]>([]);
    const fit = useMemo(() => ({ x: size.w / 2, y: size.h / 2, scale: Math.max(.00001, Math.min((size.w - 64) / model.width, (size.h - 64) / model.height, .9)), angle: 0, pitch: 0 }), [size, model.width, model.height]);
    const cam = camera ?? fit;
    const level = atlasLevel(cam.scale);
    // As in the reference chain view, orbit is orthographic: distant groups stay readable.
    const tiltScale = Math.cos(cam.pitch);
    const project = (p: Point, c = cam) => {
        const v = rotate({ x: p.x - model.width / 2, y: p.y - model.height / 2 }, c.angle);
        return { x: c.x + v.x * c.scale, y: c.y + v.y * (c === cam ? tiltScale : Math.cos(c.pitch)) * c.scale };
    };
    const unproject = (p: Point, c = cam) => {
        const v = rotate({ x: (p.x - c.x) / c.scale, y: (p.y - c.y) / (c.scale * Math.cos(c.pitch)) }, -c.angle);
        return { x: v.x + model.width / 2, y: v.y + model.height / 2 };
    };
    const keepAnchor = (previous: Camera, next: Camera, anchor: Point) => {
        const projected = project(unproject(anchor, previous), next);
        return { ...next, x: next.x + anchor.x - projected.x, y: next.y + anchor.y - projected.y };
    };
    const animation = useRef(0);
    const liveCamera = useRef(cam);
    liveCamera.current = cam;
    const stopAnimation = () => cancelAnimationFrame(animation.current);
    const moveCamera = (target: Camera) => {
        setHover(null);
        stopAnimation();
        const start = liveCamera.current, time = performance.now();
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            setCamera(target);
            return;
        }
        const frame = (now: number) => {
            const t = Math.min(1, (now - time) / 320), v = 1 - Math.pow(1 - t, 3);
            setCamera({ x: start.x + (target.x - start.x) * v, y: start.y + (target.y - start.y) * v, scale: start.scale + (target.scale - start.scale) * v, angle: start.angle + (target.angle - start.angle) * v, pitch: start.pitch + (target.pitch - start.pitch) * v });
            if (t < 1)
                animation.current = requestAnimationFrame(frame);
        };
        animation.current = requestAnimationFrame(frame);
    };
    useEffect(() => () => cancelAnimationFrame(animation.current), []);
    const chooseRotate = () => {
        setMode('rotate');
        const current = liveCamera.current;
        if (current.pitch === 0) {
            moveCamera(keepAnchor(current, { ...current, pitch: ORBIT_START_PITCH }, { x: size.w / 2, y: size.h / 2 }));
        }
    };
    const zoom = (factor: number, at = { x: size.w / 2, y: size.h / 2 }) => { stopAnimation(); setCamera(old => { const c = old ?? fit; const scale = clamp(c.scale * factor, fit.scale * .2, 4); const ratio = scale / c.scale; return { ...c, scale, x: at.x - (at.x - c.x) * ratio, y: at.y - (at.y - c.y) * ratio }; }); };
    const fitBox = (box: {
        x: number;
        y: number;
        w: number;
        h: number;
    }, max = 1.25) => {
        const c = liveCamera.current;
        const cos = Math.abs(Math.cos(c.angle)), sin = Math.abs(Math.sin(c.angle));
        const width = box.w * cos + box.h * sin;
        const height = (box.w * sin + box.h * cos) * Math.cos(c.pitch);
        const scale = Math.max(fit.scale, Math.min((size.w - 90) / Math.max(1, width), (size.h - 100) / Math.max(1, height), max));
        const offset = project(box, { ...c, scale, x: 0, y: 0 });
        moveCamera({ ...c, scale, x: size.w / 2 - offset.x, y: size.h / 2 - offset.y });
    };
    const center = (id: string) => {
        if (chain && id === selected) {
            fitBox(chain.bounds, selectedSchema && chain.territories.size === 1 ? 2.2 : 1.25);
            return;
        }
        const p = model.points.get(id);
        if (!p)
            return;
        const t = model.territoryByNode.get(id);
        const group = t?.headerAssetId === id || p.node.asset_type === 'SCHEMA';
        const b = group ? atlasFocusBounds(model, id, highlightedEdges) : null;
        if (b && t) {
            const w = b.right - b.left, h = b.bottom - b.top;
            if (Math.min((size.w - 90) / w, (size.h - 100) / h) < .24)
                fitBox(t);
            else
                fitBox({ x: (b.left + b.right) / 2, y: (b.top + b.bottom) / 2, w, h });
        }
        else {
            const c = liveCamera.current, scale = Math.max(c.scale, .9);
            const v = project(p, { ...c, scale, x: 0, y: 0 });
            moveCamera({ ...c, scale, x: size.w / 2 - v.x, y: size.h / 2 - v.y });
        }
    };
    useEffect(() => {
        const el = host.current;
        if (!el)
            return;
        const resize = () => setSize({ w: el.clientWidth, h: el.clientHeight });
        const obs = new ResizeObserver(resize);
        obs.observe(el);
        resize();
        return () => obs.disconnect();
    }, []);
    const initialized = useRef<AtlasModel | null>(null);
    useEffect(() => {
        if (size.w < 100 || size.h < 100 || initialized.current === model)
            return;
        initialized.current = model;
        setHover(null);
        const saved = savedCameras.get(cameraKey);
        if (!fitOverview && !resetCameraOnMount && saved && saved.selected === selected && saved.worldW === model.width && saved.worldH === model.height) {
            setCamera({ ...saved.camera, x: saved.camera.x + (size.w - saved.w) / 2, y: saved.camera.y + (size.h - saved.h) / 2 });
        }
        else if (selected && !focus && !fitOverview)
            center(selected);
        else
            setCamera(null);
    }, [model, size, cameraKey]);
    const previousSize = useRef(size);
    useEffect(() => {
        const old = previousSize.current;
        previousSize.current = size;
        if (old.w >= 100 && old.h >= 100 && initialized.current === model)
            setCamera(c => c ? { ...c, x: c.x + (size.w - old.w) / 2, y: c.y + (size.h - old.h) / 2 } : c);
    }, [size]);
    useEffect(() => { if (focus && size.w >= 100 && size.h >= 100)
        center(focus.id); }, [focus, size, chain]);
    const wasChain = useRef(false);
    useEffect(() => {
        if (wasChain.current && !chainMode) {
            stopAnimation();
            setHover(null);
            setCamera(null);
        }
        wasChain.current = Boolean(chainMode);
    }, [chainMode]);
    useEffect(() => {
        if (initialized.current !== model || size.w < 100 || size.h < 100)
            return;
        savedCameras.set(cameraKey, { selected, camera: cam, w: size.w, h: size.h, worldW: model.width, worldH: model.height });
    }, [camera, selected, size, cameraKey, model]);
    useEffect(() => {
        const el = ref.current;
        if (!el)
            return;
        const wheel = (e: WheelEvent) => { e.preventDefault(); setHover(null); const r = el.getBoundingClientRect(); zoom(Math.exp(-e.deltaY * .0015), { x: e.clientX - r.left, y: e.clientY - r.top }); };
        el.addEventListener('wheel', wheel, { passive: false });
        return () => el.removeEventListener('wheel', wheel);
    }, [fit, size]);
    const districtHits = useRef<District[]>([]);
    const territoryHits = useRef<Territory[]>([]);
    const searchPrevious = useRef<AtlasSearch | undefined>(undefined);
    const searchTransition = useRef<{
        from?: AtlasSearch;
        to?: AtlasSearch;
        start: number;
    }>({ start: 0 });
    useEffect(() => { searchTransition.current = { from: searchPrevious.current, to: search, start: performance.now() }; searchPrevious.current = search; }, [search]);
    useEffect(() => {
        const canvas = ref.current;
        if (!canvas || size.w < 2 || size.h < 2)
            return;
        const dpr = Math.min(2, window.devicePixelRatio || 1), bw = Math.round(size.w * dpr), bh = Math.round(size.h * dpr);
        if (canvas.width !== bw)
            canvas.width = bw;
        if (canvas.height !== bh)
            canvas.height = bh;
        const ctx = canvas.getContext('2d');
        if (!ctx)
            return;
        const ink = (color: string) => dark ? nightInk[color] ?? color : color;
        const { w, h } = size;
        const inView = (p: Point, pad = 40) => p.x >= -pad && p.x <= w + pad && p.y >= -pad && p.y <= h + pad;
        type Box = Pick<Region, 'x' | 'y' | 'w' | 'h'>;
        const corners = (r: Box) => [project({ x: r.x - r.w / 2, y: r.y - r.h / 2 }), project({ x: r.x + r.w / 2, y: r.y - r.h / 2 }), project({ x: r.x + r.w / 2, y: r.y + r.h / 2 }), project({ x: r.x - r.w / 2, y: r.y + r.h / 2 })];
        const visible = (r: Box) => { const c = corners(r); return Math.max(...c.map(p => p.x)) >= 0 && Math.min(...c.map(p => p.x)) <= w && Math.max(...c.map(p => p.y)) >= 0 && Math.min(...c.map(p => p.y)) <= h; };
        const polygon = (p: Point[], offset = 0) => { ctx.beginPath(); p.forEach((v, i) => i ? ctx.lineTo(v.x, v.y + offset) : ctx.moveTo(v.x, v.y + offset)); ctx.closePath(); };
        const activeTerritory = model.territoryByNode.get(selected ?? '');
        const activeDistrict = activeTerritory && model.districtByTerritory.get(activeTerritory.id);
        // Build a visible hierarchy cut. A district expands only when its child
        // territories have enough screen area; a region expands only at readable pitch.
        const collapsed = new Set<string>();
        for (const d of model.districts) {
            const minChild = d.territories.reduce((m, t) => Math.min(m, Math.min(t.w, t.h)), Infinity);
            if (minChild * cam.scale < 34)
                collapsed.add(d.id);
        }
        const visibleT = model.territories.filter(t => { const d = model.districtByTerritory.get(t.id); return (!d || !collapsed.has(d.id)) && visible(t); });
        const standalone = new Map<Territory, ObjectPoint>();
        for (const territory of visibleT) {
            const point = model.points.get(territory.assetId);
            if (territory.count === 1 && point && point.node.asset_type !== 'SCHEMA' && model.territoryByNode.get(point.node.id) === territory) {
                standalone.set(territory, point);
            }
        }
        const expandedT = new Set(visibleT.filter(t => Math.min(t.w, t.h) * cam.scale >= 42 && cam.scale * PITCH >= 12).map(t => t.id));
        const visibleR = model.regions.filter(r => { const t = model.territoryByNode.get(r.nodes[0].id); return t && expandedT.has(t.id) && visible(r); });
        const visiblePoints = new Set<string>();
        // Screen-space density budget, not a cap on catalog data. At high zoom
        // cull points before counting; off-screen objects remain searchable.
        const pointBudget = Math.max(100, Math.floor(w * h / 900));
        if (cam.scale * PITCH >= 18)
            for (const r of visibleR)
                for (const n of r.nodes) {
                    const p = model.points.get(n.id)!;
                    if (model.territoryByNode.get(n.id)?.headerAssetId === n.id) continue;
                    if (inView(project(p), 12))
                        visiblePoints.add(n.id);
                }
        if (visiblePoints.size > pointBudget)
            visiblePoints.clear();
        const visibleDistricts = model.districts.filter(visible);
        const activePoint = model.points.get(selected ?? '');
        const neighbourIds = (s?: AtlasSearch) => { const ts = new Set<string>(), ds = new Set<string>(), rs = new Set<string>(); for (const id of s?.neighbours ?? []) {
            const t = model.territoryByNode.get(id), r = model.points.get(id)?.region;
            if (t) {
                ts.add(t.id);
                const d = model.districtByTerritory.get(t.id);
                if (d)
                    ds.add(d.id);
            }
            if (r)
                rs.add(r.id);
        } return { ts, ds, rs }; };
        const transition = searchTransition.current, oldNeighbours = neighbourIds(transition.from), newNeighbours = neighbourIds(search);
        const strength = (s: AtlasSearch | undefined, n: ReturnType<typeof neighbourIds>, kind: 'district' | 'territory' | 'region' | 'point' | 'edge', id: string) => {
            if (!s || !s.matches.size)
                return 1;
            const match = kind === 'district' ? s.districts.has(id) : kind === 'territory' ? s.territories.has(id) : kind === 'region' ? s.regions.has(id) : kind === 'point' ? s.matches.has(id) : s.edges.has(id);
            const near = kind === 'district' ? n.ds.has(id) : kind === 'territory' ? n.ts.has(id) : kind === 'region' ? n.rs.has(id) : kind === 'point' ? s.neighbours.has(id) : false;
            return match ? 1 : near ? .7 : .17;
        };
        type Label = {
            name: string;
            p: Point;
            priority: number;
            max: number;
            alpha: number;
            hot: boolean;
            below?: boolean;
        };
        let frame = 0;
        const draw = (now: number) => {
            const blend = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 1 : Math.min(1, (now - transition.start) / 180);
            const alpha = (kind: Parameters<typeof strength>[2], id: string) => strength(transition.from, oldNeighbours, kind, id) * (1 - blend) + strength(search, newNeighbours, kind, id) * blend;
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            ctx.clearRect(0, 0, w, h);
            const labels: Label[] = [];
            const drawn: typeof hits.current = [];
            const box = (r: Box, fill: string, stroke: string | null, a: number, hot = false, tint?: string) => {
                const c = corners(r);
                ctx.globalAlpha = a;
                if (stroke) {
                    polygon(c, 3);
                    ctx.fillStyle = ink('#d9e4ef');
                    ctx.fill();
                }
                polygon(c);
                ctx.fillStyle = ink(fill);
                ctx.fill();
                if (tint) {
                    ctx.fillStyle = `${typeColor(tint)}${dark ? '32' : '26'}`;
                    ctx.fill();
                }
                if (stroke) {
                    ctx.strokeStyle = ink(stroke);
                    ctx.lineWidth = hot ? 1.8 : 1;
                    ctx.stroke();
                }
                ctx.globalAlpha = 1;
            };
            const label = (name: string, p: Point, priority: number, max: number, a: number, hot = false, below = false) => { if (inView(p, 0) && max >= 28)
                labels.push({ name, p, priority, max, alpha: a, hot, below }); };
            districtHits.current = visibleDistricts.filter(d => collapsed.has(d.id));
            territoryHits.current = visibleT.filter(t => !standalone.has(t));
            const labelledHeaders = new Set<string>();
            for (const d of visibleDistricts) {
                const hot = d === hover || search?.districts.has(d.id) || d === activeDistrict;
                const a = hot ? 1 : alpha('district', d.id) * (chain && !chain.districts.has(d) ? .3 : 1);
                if (collapsed.has(d.id)) {
                    box(d, hot ? '#e5eef9' : '#edf3f9', d === hover ? '#123f72' : hot ? '#356ca9' : '#b9ccdf', a, hot);
                }
                label(`${d.label} · ${search?.districts.has(d.id) ? `${search.districts.get(d.id)} найдено` : `${d.count} об.`}`, project({ x: d.x, y: d.y - d.h / 2 + 20 }), hot ? 0 : 2, Math.min(300, d.w * cam.scale - 6), a, hot);
                if (collapsed.has(d.id))
                    for (const t of d.territories) {
                        if (!visible(t))
                            continue;
                        const hot = search?.territories.has(t.id) || t === activeTerritory;
                        box(t, hot ? '#b4cce7' : '#d8e5f2', null, hot ? 1 : alpha('territory', t.id) * (chain && !chain.territories.has(t) ? .3 : 1), hot, model.points.get(t.assetId)?.node.asset_type ?? t.regions[0]?.type);
                        if (hot && search && search.matches.size <= 12)
                            label(t.label, project({ x: t.x, y: t.y }), 0, 180, 1, true);
                    }
            }
            for (const t of visibleT) {
                if (standalone.has(t)) continue;
                const hot = t === hover || t === activeTerritory || search?.territories.has(t.id);
                const contextOpacity = chain && !chain.territories.has(t) ? .3 : 1;
                const a = hot ? 1 : alpha('territory', t.id) * contextOpacity;
                box(t, hot ? '#e3edf9' : '#f8fafc', t === hover ? '#123f72' : hot ? '#356ca9' : '#b9ccdf', a, hot, model.points.get(t.assetId)?.node.asset_type ?? (t.regions.length === 1 ? t.regions[0].type : undefined));
                const header = t.headerAssetId ? model.points.get(t.headerAssetId) : undefined;
                const position = project({ x: t.x, y: t.y - t.h / 2 + 18 });
                const maxWidth = Math.min(260, t.w * cam.scale - 4);
                const typedHeader = header && (fitOverview || header.node.id === selected || (model.incident.get(selected ?? '') ?? []).some(flow => flow.from === header || flow.to === header));
                if (typedHeader && inView(position, 0) && maxWidth >= 28) labelledHeaders.add(header.node.id);
                label(`${typedHeader ? `${ruAssetLabel(header.node.asset_type)} · ` : ''}${t.label}${search?.territories.has(t.id) ? ` · ${search.territories.get(t.id)}` : ''}`, position, typedHeader ? -1 : hot ? 1 : 3, maxWidth, a, Boolean(typedHeader || hot));
                if (!expandedT.has(t.id))
                    for (const r of t.regions) {
                        if (visible(r))
                            box(r, typeColor(r.type) + '44', null, alpha('region', r.id) * contextOpacity);
                    }
            }
            for (const r of visibleR) {
                const territory = model.territoryByNode.get(r.nodes[0].id);
                if (territory && standalone.has(territory)) continue;
                const hot = (selectedSchema && territory === selectedSchema) || search?.regions.has(r.id) || r.nodes.some(n => n.id === selected);
                const a = hot ? 1 : alpha('region', r.id) * (chain && territory && !chain.territories.has(territory) ? .3 : 1);
                const separateGroups = territory && territory.regions.length > 1;
                if (separateGroups) box(r, hot ? '#dce9f8' : '#edf3f9', null, a * .65, false, r.type);
                if (r.nodes.length > 1 || ['TABLE', 'VIEW', 'MATERIALIZED_VIEW'].includes(r.type))
                    label(`${r.nodes.length} · ${typeName(r.type)}`, project({ x: r.x, y: r.y - r.h / 2 }), hot ? 2 : 4, Math.min(240, r.w * cam.scale), a, hot);
            }
            // Context follows the visible hierarchy; selected links bypass aggregation.
            type Endpoint = Point & {
                id: string;
                w?: number;
                h?: number;
            };
            const endpoint = (p: ObjectPoint, force: boolean): Endpoint => { const t = model.territoryByNode.get(p.node.id)!; const d = model.districtByTerritory.get(t.id); if (standalone.has(t)) return { id: p.node.id, x: p.x, y: p.y }; if (d && collapsed.has(d.id))
                return d; if (!expandedT.has(t.id))
                return t; if (t.headerAssetId === p.node.id)
                return { id: `header:${p.node.id}`, x: p.x, y: p.y }; if (p.region && (!visiblePoints.has(p.node.id) || (level !== 'labels' && model.flows.length > 75 && !force)))
                return p.region; const radius = clamp(cam.scale * 13, 2.3, 9) / cam.scale; return { id: p.node.id, x: p.x, y: p.y, w: radius * 2, h: radius * 1.4 }; };
            const links = new Map<string, {
                a: Endpoint;
                b: Endpoint;
                count: number;
                hot: boolean;
                opacity: number;
            }>();
            const focusedPoints = new Set<ObjectPoint>();
            const detailLinks: { from: ObjectPoint; to: ObjectPoint }[] = [];
            for (const f of model.flows) {
                if (f.from.node.id === selected || f.to.node.id === selected || highlightedEdges?.has(f.edge.id)) {
                    focusedPoints.add(f.from);
                    focusedPoints.add(f.to);
                    detailLinks.push(f);
                    continue;
                }
                const fromGroup = model.territoryByNode.get(f.from.node.id);
                const toGroup = model.territoryByNode.get(f.to.node.id);
                const schemaInternal = Boolean(selectedSchema && fromGroup === selectedSchema && toGroup === selectedSchema);
                if (schemaInternal && visiblePoints.has(f.from.node.id) && visiblePoints.has(f.to.node.id)) {
                    focusedPoints.add(f.from);
                    focusedPoints.add(f.to);
                    detailLinks.push(f);
                    continue;
                }
                const groupFlow = chain?.group && fromGroup && toGroup && fromGroup !== toGroup &&
                    (fromGroup === chain.group || toGroup === chain.group);
                const hot = Boolean(f.from.node.id === hoveredPoint?.node.id || f.to.node.id === hoveredPoint?.node.id || search?.edges.has(f.edge.id));
                const a = groupFlow && !standalone.has(fromGroup) ? fromGroup : schemaInternal && f.from.region ? f.from.region : endpoint(f.from, hot);
                const b = groupFlow && !standalone.has(toGroup) ? toGroup : schemaInternal && f.to.region ? f.to.region : endpoint(f.to, hot);
                if (a.id === b.id)
                    continue;
                const key = JSON.stringify([a.id, b.id]);
                const item = links.get(key) ?? { a, b, count: 0, hot: false, opacity: 0 };
                item.count++;
                item.hot ||= hot;
                item.opacity = Math.max(item.opacity, alpha('edge', f.edge.id) * (chain && !groupFlow && !schemaInternal ? .22 : 1));
                links.set(key, item);
            }
            const edgePoint = (a: Endpoint, b: Endpoint) => project(a.w !== undefined && a.h !== undefined ? boundary({ x: a.x, y: a.y, w: a.w, h: a.h }, b) : a);
            const drawEdge = (a: Point, b: Point, hot: boolean, opacity: number, count: number) => {
                    if (Math.max(a.x, b.x) < -30 || Math.min(a.x, b.x) > w + 30 || Math.max(a.y, b.y) < -30 || Math.min(a.y, b.y) > h + 30 || Math.hypot(b.x - a.x, b.y - a.y) < 4)
                        return;
                    const vertical = Math.abs(b.y - a.y) > Math.abs(b.x - a.x);
                    const mid = vertical ? (a.y + b.y) / 2 : (a.x + b.x) / 2;
                    ctx.globalAlpha = hot ? 1 : opacity;
                    ctx.beginPath();
                    ctx.moveTo(a.x, a.y);
                    if (vertical) ctx.bezierCurveTo(a.x, mid, b.x, mid, b.x, b.y);
                    else ctx.bezierCurveTo(mid, a.y, mid, b.y, b.x, b.y);
                    ctx.strokeStyle = hot ? (dark ? '#49e2c2' : '#007d76') : (dark ? '#637a9b' : '#8096b3');
                    ctx.lineWidth = hot ? Math.min(6, 2.6 + Math.sqrt(count) * .35) : Math.min(3, .65 + Math.sqrt(count) * .35);
                    ctx.stroke();
                    const angle = vertical ? (b.y >= mid ? Math.PI / 2 : -Math.PI / 2) : (b.x >= mid ? 0 : Math.PI);
                    ctx.beginPath();
                    ctx.moveTo(b.x, b.y);
                    const head = hot ? 9 : 6;
                    ctx.lineTo(b.x - head * Math.cos(angle - .5), b.y - head * Math.sin(angle - .5));
                    ctx.lineTo(b.x - head * Math.cos(angle + .5), b.y - head * Math.sin(angle + .5));
                    ctx.closePath();
                    ctx.fillStyle = ctx.strokeStyle;
                    ctx.fill();
                    ctx.globalAlpha = 1;
            };
            for (const hot of [false, true])
                for (const f of links.values()) {
                    if (f.hot === hot)
                        drawEdge(edgePoint(f.a, f.b), edgePoint(f.b, f.a), hot, f.opacity * (!chain && detailLinks.length ? .55 : 1), f.count);
                }
            const markerRadius = clamp(cam.scale * 13, 2.3, 9);
            for (const { from, to } of detailLinks) {
                const a = project(from), b = project(to);
                const axis = Math.abs(b.y - a.y) > Math.abs(b.x - a.x) ? 'y' : 'x';
                const delta = b[axis] - a[axis];
                const inset = Math.sign(delta) * Math.min(markerRadius * (axis === 'y' ? .7 : 1), Math.max(0, (Math.abs(delta) - 6) / 2));
                a[axis] += inset;
                b[axis] -= inset;
                drawEdge(a, b, true, 1, 1);
            }
            const mark = (p: ObjectPoint) => {
                const territory = model.territoryByNode.get(p.node.id);
                const isStandalone = territory && standalone.get(territory) === p;
                if (!isStandalone && !fitOverview && !focusedPoints.has(p) && territory?.headerAssetId === p.node.id) return;
                const v = project(p);
                if (!inView(v, 10))
                    return;
                const linked = focusedPoints.has(p);
                const hot = p.node.id === selected || p === hoveredPoint || Boolean(search?.matches.has(p.node.id));
                const radius = markerRadius, a = hot || focusedPoints.has(p) ? 1 : alpha('point', p.node.id) * (chain && territory && !chain.territories.has(territory) ? .3 : 1);
                ctx.globalAlpha = a;
                ctx.save();
                const scale = radius / 6;
                ctx.translate(v.x - radius, v.y - radius);
                ctx.scale(scale, scale);
                const glyph = glyphPaths.get(p.node.asset_type)!;
                ctx.fillStyle = typeColor(p.node.asset_type);
                ctx.fill(glyph);
                ctx.strokeStyle = ink(hot ? '#174e90' : '#6b8eae');
                ctx.lineWidth = (hot ? 1.6 : .9) / scale;
                ctx.stroke(glyph);
                ctx.restore();
                if (p === hoveredPoint) {
                    ctx.beginPath();
                    ctx.arc(v.x, v.y, radius + 4, 0, Math.PI * 2);
                    ctx.strokeStyle = ink('#123f72');
                    ctx.lineWidth = 1.5;
                    ctx.stroke();
                }
                ctx.globalAlpha = 1;
                drawn.push({ point: p, x: v.x, y: v.y, r: Math.max(6, radius + 3) });
                if (!labelledHeaders.has(p.node.id) && (isStandalone || hot || linked || level === 'labels' || p.region?.nodes.length === 1 || fitOverview && model.points.size <= 24)) {
                    const name = atlasPointLabel(p.node);
                    label(isStandalone || hot || linked || fitOverview && model.points.size <= 24 ? `${ruAssetLabel(p.node.asset_type)} · ${name}` : name, { x: v.x, y: v.y + radius + 7 }, hot ? -2 : linked ? -1 : 5, 300, a, hot || linked, true);
                }
            };
            for (const id of visiblePoints) {
                const point = model.points.get(id)!;
                if (!focusedPoints.has(point)) mark(point);
            }
            for (const point of focusedPoints) mark(point);
            for (const point of standalone.values()) {
                if (!visiblePoints.has(point.node.id) && !focusedPoints.has(point)) mark(point);
            }
            if (fitOverview && model.points.size <= 24) {
                for (const point of model.points.values()) {
                    const territory = model.territoryByNode.get(point.node.id);
                    if (!visiblePoints.has(point.node.id) && !focusedPoints.has(point) && !(territory && standalone.has(territory))) mark(point);
                }
            }
            else if (activePoint && !(activeTerritory && standalone.has(activeTerritory)) && !focusedPoints.has(activePoint) && !visiblePoints.has(activePoint.node.id) && (!activeDistrict || !collapsed.has(activeDistrict.id)))
                mark(activePoint);
            // One shared spatial collision index for every label type. No labels
            // on tiny tiles, and no fixed-size text pile-up at fit-to-world.
            const grid = new Map<string, {
                l: number;
                r: number;
                t: number;
                b: number;
            }[]>();
            const cells = (r: {
                l: number;
                r: number;
                t: number;
                b: number;
            }) => { const out: string[] = []; for (let x = Math.floor(r.l / 48); x <= Math.floor(r.r / 48); x++)
                for (let y = Math.floor(r.t / 24); y <= Math.floor(r.b / 24); y++)
                    out.push(`${x}:${y}`); return out; };
            labels.sort((a, b) => a.priority - b.priority || b.alpha - a.alpha);
            for (const l of labels) {
                ctx.font = `${l.hot ? 600 : 400} 11px system-ui`;
                const tw = Math.min(l.max, Math.max(28, ctx.measureText(l.name).width + 10));
                if (tw < 28)
                    continue;
                const y = l.below ? l.p.y : l.p.y - 9;
                const r = { l: l.p.x - tw / 2, r: l.p.x + tw / 2, t: y, b: y + 17 };
                if (r.l < 0 || r.r > w || r.t < 0 || r.b > h)
                    continue;
                const keys = cells(r);
                if (keys.some(k => (grid.get(k) ?? []).some(o => r.l < o.r && r.r > o.l && r.t < o.b && r.b > o.t)))
                    continue;
                for (const k of keys) {
                    const list = grid.get(k) ?? [];
                    list.push(r);
                    grid.set(k, list);
                }
                ctx.globalAlpha = l.alpha;
                ctx.fillStyle = dark ? 'rgba(46, 68, 95, 0.48)' : '#f8fafc';
                ctx.fillRect(r.l, r.t, tw, 17);
                ctx.fillStyle = ink('#24476e');
                ctx.textAlign = 'center';
                let name = l.name;
                while (name.length > 1 && ctx.measureText(name).width > tw - 6)
                    name = name.slice(0, -2) + '…';
                ctx.fillText(name, l.p.x, r.t + 12, tw - 6);
                ctx.globalAlpha = 1;
            }
            hits.current = drawn;
            canvas.dataset.visibleLabels = String([...new Set([...grid.values()].flat())].length);
            canvas.dataset.collapsedDistricts = String(collapsed.size);
            if (blend < 1)
                frame = requestAnimationFrame(draw);
        };
        draw(performance.now());
        return () => cancelAnimationFrame(frame);
    }, [model, cam, size, selected, hover, level, highlightedEdges, search, chain, selectedSchema, dark, fitOverview, glyphPaths]);
    const hit = (e: {
        currentTarget: HTMLCanvasElement;
        clientX: number;
        clientY: number;
    }) => {
        const r = e.currentTarget.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
        let best: ObjectPoint | null = null, d = Infinity;
        for (const p of hits.current) {
            const dist = Math.hypot(p.x - x, p.y - y);
            if (dist <= p.r && dist < d) {
                best = p.point;
                d = dist;
            }
        }
        if (best) return best;
        const world = unproject({ x, y });
        const contains = (box: Territory | District) =>
            Math.abs(world.x - box.x) <= box.w / 2 && Math.abs(world.y - box.y) <= box.h / 2;
        return territoryHits.current.find(contains) ?? districtHits.current.find(contains) ?? null;
    };
    const revealDistrict = (d: District, e: {
        currentTarget: HTMLCanvasElement;
        clientX: number;
        clientY: number;
    }) => {
        const rect = e.currentTarget.getBoundingClientRect(), p = unproject({ x: e.clientX - rect.left, y: e.clientY - rect.top });
        const min = d.territories.reduce((m, t) => Math.min(m, t.w, t.h), Infinity);
        const scale = Math.min(4, Math.max(cam.scale * 1.35, 44 / min));
        const offset = project(p, { ...cam, scale, x: 0, y: 0 });
        moveCamera({ ...cam, scale, x: size.w / 2 - offset.x, y: size.h / 2 - offset.y });
    };
    return <div className="lp-canvas-shell" ref={host}>
  <canvas ref={ref} aria-label="Атлас объектов и направленных зависимостей" data-level={level} data-actionable={hover ? 'true' : undefined} onContextMenu={e => e.preventDefault()} onPointerDown={e => {
            if (e.button < 0 || e.button > 2 || drag.current)
                return;
            if (e.button !== 0) e.preventDefault();
            stopAnimation();
            drag.current = {
                x: e.clientX, y: e.clientY, id: e.pointerId, moved: false,
                tool: e.button !== 0 ? 'pan' : e.shiftKey || e.altKey ? 'rotate' : mode,
                select: e.button === 0 && !e.shiftKey && !e.altKey,
            };
            e.currentTarget.setPointerCapture(e.pointerId);
        }} onPointerMove={e => {
            const d = drag.current;
            if (!d) {
                if (e.pointerType !== 'touch') setHover(hit(e));
                return;
            }
            if (d.id !== e.pointerId) return;
            const dx = e.clientX - d.x, dy = e.clientY - d.y;
            if (!d.moved && Math.hypot(dx, dy) < 4)
                return;
            d.moved = true;
            d.x = e.clientX;
            d.y = e.clientY;
            setHover(null);
            setCamera(old => {
                const c = old ?? fit;
                if (d.tool === 'pan') return { ...c, x: c.x + dx, y: c.y + dy };
                const pivot = { x: size.w / 2, y: size.h / 2 };
                const next = { ...c, angle: c.angle + dx * .004, pitch: clamp(c.pitch - dy * .0035, 0, 1.15) };
                return keepAnchor(c, next, pivot);
            });
        }} onPointerUp={e => {
            const d = drag.current;
            if (!d || d.id !== e.pointerId) return;
            drag.current = null;
            if (e.currentTarget.hasPointerCapture(e.pointerId))
                e.currentTarget.releasePointerCapture(e.pointerId);
            if (d.moved || !d.select)
                return;
            const target = hit(e);
            if (!target) return;
            if ('node' in target) onSelect(target.node.id);
            else if ('assetId' in target) onSelect(target.assetId);
            else revealDistrict(target, e);
        }} onLostPointerCapture={e => { if (drag.current?.id === e.pointerId) drag.current = null; }} onPointerCancel={e => { if (drag.current?.id === e.pointerId) drag.current = null; setHover(null); }} onPointerLeave={() => setHover(null)} onDoubleClick={e => {
            if (e.shiftKey || e.altKey) return;
            const target = hit(e);
            if (!target) return;
            if ('territories' in target) revealDistrict(target, e);
            else {
                const id = 'node' in target ? target.node.id : target.assetId;
                center(id);
                onSelect(id);
            }
        }}/>
  <details className="lp-legend">
    <summary>Типы узлов</summary>
    <ul>
      {legendTypes.map(type => (
        <li key={type}>
          <svg viewBox="-1 -1 14 14" aria-hidden="true"><path d={nodeGlyphs[type] ?? fallbackGlyph} style={{ fill: typeColor(type) }} /></svg>
          {ruAssetLabel(type)}
        </li>
      ))}
    </ul>
  </details>
  {hover && (
    <div className="lp-hover">
      <b>{'node' in hover ? hover.node.qualified_name || hover.node.display_name : hover.label}</b>
      <span>{'node' in hover
        ? `${ruAssetLabel(hover.node.asset_type)} · ${model.incident.get(hover.node.id)?.length ?? 0} связей`
        : `${'territories' in hover ? 'Область' : 'Территория'} · ${hover.count} об.`}</span>
      <span>{'territories' in hover ? 'Клик — приблизить область' : 'Клик — показать цепочку объекта'}</span>
    </div>
  )}
  <div className="lp-controls"><span>{level === 'regions' ? 'Территории' : level === 'objects' ? 'Объекты' : 'Названия и связи'} · {Math.round(cam.scale / fit.scale * 100)}%</span><button aria-pressed={mode === 'pan'} onClick={() => setMode('pan')}>Сдвиг</button><button aria-pressed={mode === 'rotate'} onClick={chooseRotate}>Поворот</button><button aria-label="Отдалить" onClick={() => zoom(1 / 1.25)}>−</button><button aria-label="Приблизить" onClick={() => zoom(1.25)}>+</button>{[['←', 48, 0], ['↑', 0, 48], ['↓', 0, -48], ['→', -48, 0]].map(([label, dx, dy]) => <button key={label} onClick={() => { stopAnimation(); setCamera(old => { const c = old ?? fit; return { ...c, x: c.x + Number(dx), y: c.y + Number(dy) }; }); }}>{label}</button>)}<button onClick={() => { stopAnimation(); setCamera(null); setMode('pan'); onReset(); }}>Вся область</button></div>
 </div>;
};
export default LineagePanoramaCanvas;
