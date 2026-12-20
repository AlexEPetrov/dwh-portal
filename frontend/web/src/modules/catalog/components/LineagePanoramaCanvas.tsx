import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { atlasChainContext, atlasFocusBounds, atlasLevel, atlasPanelEndpoint, atlasPointLabel, type AtlasModel, type AtlasSearch, type District, type Territory } from '../lineageAtlasModel';
import { PITCH, type ObjectPoint, type Point, type Region } from '../lineagePanoramaModel';
import { ruCardType as ruAssetLabel, ruCount, ruCountedType } from '../ruLabels';
import LineageEdgeLegend from './LineageEdgeLegend';
import { drawFabricNode, drawFabricPlatform, fabricAccent, fabricColors, fabricContains, fabricMarkerRadius, fabricNodeGeometry, fabricObjectLabelsVisible, fabricPlatformFaces, type FabricState } from './atlasFabric';
import { orbitDragAzimuth, orbitDragSide, type OrbitDragSide } from './atlasOrbit';
import { lineageBundleKey, lineageEdgeKind, lineageEdgeStyle, lineageParallelOffsets, type LineageEdgeKind } from './lineageVisualSemantics';
type Camera = {
    x: number;
    y: number;
    scale: number;
    angle: number;
    pitch: number;
};
const ORBIT_START_PITCH = 50 * Math.PI / 180;
// Open, single-weight signs. No miniature windows or nested outlines.
const nodeGlyphs: Readonly<Record<string, string>> = {
    SCHEMA: 'M2 3H5L6.5 4.5H10 M2 8.5H10',
    TABLE: 'M2 3H10 M2 6H10 M2 9H7',
    VIEW: 'M2 6Q6 1 10 6Q6 11 2 6 M6 6h.01',
    MATERIALIZED_VIEW: 'M2 3H10 M2 6H10 M2 9H10 M8 8L10 9L8 10',
    DATA_SOURCE: 'M2 6H9 M6 3L9 6L6 9',
    EXTRACTION_SOURCE: 'M2 3H10 M4 6H8 M6 9v.01',
    PROCESS: 'M3 3L6 6L3 9 M7 3L10 6L7 9',
    STORAGE_LOCATION: 'M2 4H10 M2 8H10 M3 2V10',
    DBT_PROJECT: 'M2 3H5L6.5 4.5H10 M2 8.5H10',
    DBT_PACKAGE: 'M2 3H10 M2 6H10 M2 9H7',
    DBT_MODEL: 'M3 3L6 6L3 9 M7 3L10 6L7 9',
    S3_BUCKET: 'M2 4H10 M2 8H10 M3 2V10',
    S3_PREFIX: 'M2 3H5L6.5 4.5H10 M2 8.5H10',
    S3_OBJECT: 'M2 3H10 M2 6H10 M2 9H7',
};
const fallbackGlyph = 'M4 6H8';
/** Painted space between a glyph and the name under it. The hit target covers
 * this seam, otherwise the schema plate underneath takes the pointer. */
const OBJECT_LABEL_GAP = 7;
const typeColor = fabricAccent;
const nightInk: Readonly<Record<string, string>> = {
    '#d9e4ef': '#0b1220', '#e5eef9': '#233e60', '#edf3f9': '#18283e', '#356ca9': '#6ba7ea',
    '#b9ccdf': '#4a6280', '#b4cce7': '#294a70', '#d8e5f2': '#21344d', '#c4d5e7': '#475f7e',
    '#e3edf9': '#223b5c', '#f8fafc': '#17263a', '#123f72': '#9bcdff', '#c1d2e4': '#526e91',
    '#dce9f8': '#2b4667', '#739ac7': '#79ace5', '#c7d7e8': '#536b89', '#245b9b': '#80bdff',
    '#7292b68c': '#9ab9dfad', '#174e90': '#b1d8ff', '#6b8eae': '#789aba', '#24476e': '#d0e4fd',
};
const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
const rotate = (p: Point, a: number) => ({ x: p.x * Math.cos(a) - p.y * Math.sin(a), y: p.x * Math.sin(a) + p.y * Math.cos(a) });
const boundary = (r: Pick<Region, 'x' | 'y' | 'w' | 'h'>, p: Point) => { const dx = p.x - r.x, dy = p.y - r.y; const f = Math.min(dx ? r.w / 2 / Math.abs(dx) : Infinity, dy ? r.h / 2 / Math.abs(dy) : Infinity); return Number.isFinite(f) ? { x: r.x + dx * f, y: r.y + dy * f } : { x: r.x, y: r.y }; };
export type AtlasOrientation = Pick<Camera, 'angle' | 'pitch'> & { mode: 'pan' | 'rotate' };
export type AtlasFocus = { id: string; revision: number; recenter?: true };
// Only the most recent camera for each projection is retained across view switches.
const savedCameras = new Map<string, {
    selected?: string;
    camera: Camera;
    mode: AtlasOrientation['mode'];
    w: number;
    h: number;
    worldW: number;
    worldH: number;
}>();
const LineagePanoramaCanvas = ({ model, selected, focus, onSelect, onReset, cameraKey, highlightedEdges, search, chainMode, dark, fitOverview, resetCameraOnMount, orientationRef, onRecenter }: {
    model: AtlasModel;
    cameraKey: string;
    highlightedEdges?: ReadonlySet<string>;
    search?: AtlasSearch;
    chainMode?: boolean;
    dark?: boolean;
    fitOverview?: boolean;
    resetCameraOnMount?: boolean;
    orientationRef?: MutableRefObject<AtlasOrientation>;
    onReset: () => void;
    selected?: string;
    focus: AtlasFocus | null;
    onSelect: (id: string) => void;
    onRecenter: (id: string) => void;
}) => {
    const ref = useRef<HTMLCanvasElement>(null), host = useRef<HTMLDivElement>(null);
    // Capture the last committed view before a keyed subgraph remount. Only the
    // orientation transfers; the new graph has its own fitted center and scale.
    const initialOrientation = useRef<AtlasOrientation>(fitOverview && orientationRef ? { ...orientationRef.current } : { angle: 0, pitch: 0, mode: 'pan' }).current;
    const [size, setSize] = useState({ w: 1, h: 1 }), [camera, setCamera] = useState<Camera | null>(null), [mode, setMode] = useState<'pan' | 'rotate'>(initialOrientation.mode);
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
        orbitSide: OrbitDragSide;
        select: boolean;
    } | null>(null);
    const hits = useRef<{
        point: ObjectPoint;
        x: number;
        y: number;
        r: number;
        faces: Point[][];
    }[]>([]);
    type HitTarget = ObjectPoint | Territory | District;
    const labelHits = useRef<{ target: HitTarget; l: number; r: number; t: number; b: number }[]>([]);
    const clickCandidate = useRef<HitTarget | null>(null);
    const clickValid = useRef(false);
    const fit = useMemo(() => {
        const { angle, pitch } = initialOrientation;
        const cos = Math.abs(Math.cos(angle)), sin = Math.abs(Math.sin(angle));
        const width = model.width * cos + model.height * sin;
        const height = (model.width * sin + model.height * cos) * Math.cos(pitch);
        return { x: size.w / 2, y: size.h / 2, scale: Math.max(.00001, Math.min((size.w - 64) / Math.max(1, width), (size.h - 64) / Math.max(1, height), .9)), angle, pitch };
    }, [size, model.width, model.height, initialOrientation]);
    const cam = camera ?? fit;
    useLayoutEffect(() => {
        if (orientationRef && size.w >= 100 && size.h >= 100) {
            orientationRef.current = { angle: cam.angle, pitch: cam.pitch, mode };
        }
    }, [orientationRef, cam.angle, cam.pitch, mode, size.w, size.h]);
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
    const moveCamera = (target: Camera, anchor?: Point) => {
        setHover(null);
        stopAnimation();
        const start = liveCamera.current, time = performance.now();
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            setCamera(target);
            return;
        }
        const anchorStart = anchor && project(anchor, start), anchorEnd = anchor && project(anchor, target);
        const frame = (now: number) => {
            const t = Math.min(1, (now - time) / 320), v = 1 - Math.pow(1 - t, 3);
            const next = { x: start.x + (target.x - start.x) * v, y: start.y + (target.y - start.y) * v, scale: start.scale + (target.scale - start.scale) * v, angle: start.angle + (target.angle - start.angle) * v, pitch: start.pitch + (target.pitch - start.pitch) * v };
            if (anchor && anchorStart && anchorEnd) {
                const projected = project(anchor, next);
                next.x += anchorStart.x + (anchorEnd.x - anchorStart.x) * v - projected.x;
                next.y += anchorStart.y + (anchorEnd.y - anchorStart.y) * v - projected.y;
            }
            setCamera(next);
            if (t < 1)
                animation.current = requestAnimationFrame(frame);
        };
        animation.current = requestAnimationFrame(frame);
    };
    useEffect(() => () => cancelAnimationFrame(animation.current), []);
    const chooseFlat = () => {
        if (mode === 'pan') return;
        const current = liveCamera.current;
        const center = { x: size.w / 2, y: size.h / 2 };
        const target = keepAnchor(current, { ...current, angle: 0, pitch: 0 }, center);
        moveCamera(target, unproject(center, current));
        setMode('pan');
    };
    const chooseRotate = () => {
        if (mode === 'rotate') return;
        setMode('rotate');
        const current = liveCamera.current;
        const screenCenter = { x: size.w / 2, y: size.h / 2 };
        const point = selected ? model.points.get(selected) : undefined;
        const territory = selected ? model.territoryByNode.get(selected) : undefined;
        // The centre of a schema platform, not its header label, is the pivot.
        const anchor = point && territory && (territory.headerAssetId === selected || point.node.asset_type === 'SCHEMA')
            ? territory : point ?? unproject(screenCenter, current);
        const next = current.pitch < .001 ? { ...current, angle: current.angle || -.32, pitch: ORBIT_START_PITCH } : current;
        const offset = project(anchor, { ...next, x: 0, y: 0 });
        moveCamera({ ...next, x: screenCenter.x - offset.x, y: screenCenter.y - offset.y }, anchor);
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
    // Recenter one object (or its group platform), without fitting the entire
    // chain or changing the current zoom / orthographic orientation.
    const recenter = (id: string) => {
        const point = model.points.get(id);
        if (!point) return;
        const territory = model.territoryByNode.get(id);
        const anchor = territory && (territory.headerAssetId === id || point.node.asset_type === 'SCHEMA')
            ? territory : point;
        const current = liveCamera.current;
        const offset = project(anchor, { ...current, x: 0, y: 0 });
        moveCamera({ ...current, x: size.w / 2 - offset.x, y: size.h / 2 - offset.y });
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
            setMode(saved.mode);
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
    const appliedRecenter = useRef<AtlasFocus | null>(null);
    useEffect(() => {
        if (!focus || size.w < 100 || size.h < 100) return;
        if (!focus.recenter) {
            center(focus.id);
            return;
        }
        // A discrete gesture must not re-center again on a later resize.
        if (appliedRecenter.current === focus || !model.points.has(focus.id)) return;
        appliedRecenter.current = focus;
        recenter(focus.id);
    }, [focus, size, chain, model]);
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
        savedCameras.set(cameraKey, { selected, camera: cam, mode, w: size.w, h: size.h, worldW: model.width, worldH: model.height });
    }, [camera, mode, selected, size, cameraKey, model]);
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
        const fabric = fabricColors(Boolean(dark));
        const activeTerritory = model.territoryByNode.get(selected ?? '');
        const selectedType = model.points.get(selected ?? '')?.node.asset_type;
        const panel = selectedType === 'SCHEMA' || selectedType === 'DBT_PROJECT' ? activeTerritory : undefined;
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
            target?: HitTarget;
        };
        let frame = 0;
        const draw = (now: number) => {
            const blend = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 1 : Math.min(1, (now - transition.start) / 180);
            const alpha = (kind: Parameters<typeof strength>[2], id: string) => strength(transition.from, oldNeighbours, kind, id) * (1 - blend) + strength(search, newNeighbours, kind, id) * blend;
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            ctx.clearRect(0, 0, w, h);
            const labels: Label[] = [];
            const drawn: typeof hits.current = [];
            const drawnLabels: typeof labelHits.current = [];
            // Hover moves the platform surface away from the child fills, not toward them.
            // Keep the normal stroke width; the strong perimeter is reserved for selection.
            const groupHover = dark
                ? { fill: '#101c2d', stroke: '#607b97' }
                : { fill: '#ffffff', stroke: '#8aa5bf' };
            const box = (r: Box, fill: string, stroke: string | null, a: number, hot = false, tint?: string) => {
                drawFabricPlatform(ctx, corners(r), { dark: Boolean(dark), fill: ink(fill), stroke: stroke ? ink(stroke) : null, opacity: a, hot, tint, pitch: cam.pitch });
            };
            const label = (name: string, p: Point, priority: number, max: number, a: number, hot = false, below = false, target?: HitTarget) => { if (inView(p, 0) && max >= 28)
                labels.push({ name, p, priority, max, alpha: a, hot, below, target }); };
            districtHits.current = visibleDistricts.filter(d => collapsed.has(d.id));
            territoryHits.current = visibleT.filter(t => !standalone.has(t));
            const labelledHeaders = new Set<string>();
            for (const d of visibleDistricts) {
                const selectedDistrict = d === activeDistrict;
                const matched = Boolean(search?.districts.has(d.id));
                const hovered = d === hover;
                const hot = selectedDistrict || matched;
                const a = hot || hovered ? 1 : alpha('district', d.id) * (chain && !chain.districts.has(d) ? .3 : 1);
                if (collapsed.has(d.id)) {
                    const fill = selectedDistrict ? '#e5eef9' : matched ? '#dce9f8' : hovered ? groupHover.fill : '#edf3f9';
                    box(d, fill, selectedDistrict ? '#356ca9' : hovered && !matched ? groupHover.stroke : '#b9ccdf', a, selectedDistrict);
                }
                const single = d.territories.length === 1 ? d.territories[0] : undefined;
                const projectGroup = single && model.points.get(single.assetId)?.node.asset_type === 'DBT_PROJECT';
                const title = projectGroup ? `Модели dbt · ${single.regions.reduce((n, r) => n + r.nodes.length, 0)}`
                    : `${d.label} · ${d.count} об.`;
                label(search?.districts.has(d.id) ? `${d.label} · ${search.districts.get(d.id)} найдено` : title,
                    project({ x: d.x, y: d.y - d.h / 2 + 20 }), hot ? 0 : 2, Math.min(300, d.w * cam.scale - 6), a, hot, true);
                if (collapsed.has(d.id))
                    for (const t of d.territories) {
                        if (!visible(t))
                            continue;
                        const hot = search?.territories.has(t.id) || t === activeTerritory;
                        box(t, hot ? '#b4cce7' : '#d8e5f2', null, hot ? 1 : alpha('territory', t.id) * (chain && !chain.territories.has(t) ? .3 : 1), hot, model.points.get(t.assetId)?.node.asset_type ?? t.regions[0]?.type);
                        if (hot && search && search.matches.size <= 12)
                            label(t.label, project({ x: t.x, y: t.y }), 0, 180, 1, true, false, t);
                    }
            }
            for (const t of visibleT) {
                if (standalone.has(t)) continue;
                // Only an actual selection gets the strong perimeter. Hover changes the surface.
                const selectedTerritory = t === activeTerritory;
                const matched = Boolean(search?.territories.has(t.id));
                const hovered = t === hover;
                const hot = selectedTerritory || matched;
                const contextOpacity = chain && !chain.territories.has(t) ? .3 : 1;
                const a = hot || hovered ? 1 : alpha('territory', t.id) * contextOpacity;
                const fill = selectedTerritory ? '#e3edf9' : matched ? '#dce9f8' : hovered ? groupHover.fill : '#f8fafc';
                box(t, fill, selectedTerritory ? '#356ca9' : hovered && !matched ? groupHover.stroke : '#b9ccdf', a, selectedTerritory, model.points.get(t.assetId)?.node.asset_type ?? (t.regions.length === 1 ? t.regions[0].type : undefined));
                const header = t.headerAssetId ? model.points.get(t.headerAssetId) : undefined;
                const position = project({ x: t.x, y: t.y - t.h / 2 + 18 });
                const district = model.districtByTerritory.get(t.id);
                const maxWidth = Math.min(260, (district?.territories.length === 1 ? district.w : t.w) * cam.scale - 4);
                const typedHeader = header && (fitOverview || header.node.id === selected || (model.incident.get(selected ?? '') ?? []).some(flow => flow.from === header || flow.to === header));
                if (typedHeader && inView(position, 0) && maxWidth >= 28) labelledHeaders.add(header.node.id);
                const typeOnly = !header && t.regions.length === 1 && t.label === t.regions[0].type;
                if (!typeOnly || !district) {
                    const caption = t.schemaCoverage ? `${t.label} · ${t.schemaCoverage}`
                        : typeOnly ? ruAssetLabel(t.label) : t.label;
                    label(`${typedHeader ? `${ruAssetLabel(header.node.asset_type)} · ` : ''}${caption}${search?.territories.has(t.id) ? ` · ${search.territories.get(t.id)}` : ''}`, position, typedHeader ? -1 : hot ? 1 : 3, maxWidth, a, Boolean(typedHeader || hot), true, t);
                }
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
                    label(`${r.nodes.length} · ${ruCountedType(r.type, r.nodes.length)}`, project({ x: r.x, y: r.y - r.h / 2 }), hot ? 2 : 4, Math.min(240, r.w * cam.scale), a, hot, true);
            }
            // Context follows the visible hierarchy; selected links bypass aggregation.
            type Endpoint = Point & {
                id: string;
                w?: number;
                h?: number;
                marker?: boolean;
            };
            const markerEndpoint = (p: ObjectPoint): Endpoint => {
                return { id: p.node.id, x: p.x, y: p.y, marker: true };
            };
            const endpoint = (p: ObjectPoint, force: boolean): Endpoint => { const t = model.territoryByNode.get(p.node.id)!; const d = model.districtByTerritory.get(t.id); if (standalone.has(t)) return markerEndpoint(p); if (d && collapsed.has(d.id))
                return d; if (!expandedT.has(t.id))
                return t; if (t.headerAssetId === p.node.id)
                return { id: `header:${p.node.id}`, x: p.x, y: p.y }; if (p.region && (!visiblePoints.has(p.node.id) || (level !== 'labels' && model.flows.length > 75 && !force)))
                return p.region; return markerEndpoint(p); };
            type RenderLink = { a: Endpoint; b: Endpoint; kind: LineageEdgeKind; count: number; hot: boolean; opacity: number };
            const links = new Map<string, RenderLink>();
            const focusedPoints = new Set<ObjectPoint>();
            const detailLinks = new Map<string, RenderLink>();
            const addDetail = (f: typeof model.flows[number], a = markerEndpoint(f.from), b = markerEndpoint(f.to)) => {
                const kind = lineageEdgeKind(f.edge.relationship_type);
                const key = lineageBundleKey(a.id, b.id, kind);
                const item = detailLinks.get(key) ?? { a, b, kind, count: 0, hot: true, opacity: 1 };
                item.count++;
                detailLinks.set(key, item);
            };
            for (const f of model.flows) {
                if (f.from.node.id === selected || f.to.node.id === selected || highlightedEdges?.has(f.edge.id)) {
                    focusedPoints.add(f.from);
                    focusedPoints.add(f.to);
                    addDetail(f);
                    continue;
                }
                const fromGroup = model.territoryByNode.get(f.from.node.id);
                const toGroup = model.territoryByNode.get(f.to.node.id);
                const side = atlasPanelEndpoint(panel, fromGroup, toGroup, f.from.node.id, f.to.node.id, visiblePoints);
                if (side) {
                    focusedPoints.add(f[side]);
                    // Preserve the other panel's zoom level instead of revealing hidden members.
                    addDetail(f, endpoint(f.from, true), endpoint(f.to, true));
                    continue;
                }
                const schemaInternal = Boolean(selectedSchema && fromGroup === selectedSchema && toGroup === selectedSchema);
                if (schemaInternal && visiblePoints.has(f.from.node.id) && visiblePoints.has(f.to.node.id)) {
                    focusedPoints.add(f.from);
                    focusedPoints.add(f.to);
                    addDetail(f);
                    continue;
                }
                const groupFlow = chain?.group && fromGroup && toGroup && fromGroup !== toGroup &&
                    (fromGroup === chain.group || toGroup === chain.group);
                const hot = Boolean(f.from.node.id === hoveredPoint?.node.id || f.to.node.id === hoveredPoint?.node.id || search?.edges.has(f.edge.id));
                const a = groupFlow && !standalone.has(fromGroup) ? fromGroup : schemaInternal && f.from.region ? f.from.region : endpoint(f.from, hot);
                const b = groupFlow && !standalone.has(toGroup) ? toGroup : schemaInternal && f.to.region ? f.to.region : endpoint(f.to, hot);
                if (a.id === b.id)
                    continue;
                const kind = lineageEdgeKind(f.edge.relationship_type);
                const key = lineageBundleKey(a.id, b.id, kind);
                const item = links.get(key) ?? { a, b, kind, count: 0, hot: false, opacity: 0 };
                item.count++;
                item.hot ||= hot;
                item.opacity = Math.max(item.opacity, alpha('edge', f.edge.id) * (chain && !groupFlow && !schemaInternal ? .22 : 1));
                links.set(key, item);
            }
            const edgePoint = (a: Endpoint, b: Endpoint) => {
                if (a.marker) {
                    const radius = fabricMarkerRadius(cam.scale) / cam.scale;
                    return project(boundary({ ...a, w: radius * 2, h: radius * 1.4 }, b));
                }
                return project(a.w !== undefined && a.h !== undefined ? boundary({ x: a.x, y: a.y, w: a.w, h: a.h }, b) : a);
            };
            const drawEdge = (a: Point, b: Point, hot: boolean, opacity: number, count: number, kind: LineageEdgeKind, lane = 0) => {
                    if (Math.max(a.x, b.x) < -30 || Math.min(a.x, b.x) > w + 30 || Math.max(a.y, b.y) < -30 || Math.min(a.y, b.y) > h + 30 || Math.hypot(b.x - a.x, b.y - a.y) < 4)
                        return;
                    const length = Math.hypot(b.x - a.x, b.y - a.y);
                    const dx = -(b.y - a.y) / length * lane, dy = (b.x - a.x) / length * lane;
                    a = { x: a.x + dx, y: a.y + dy };
                    b = { x: b.x + dx, y: b.y + dy };
                    const style = lineageEdgeStyle(kind, Boolean(dark), hot, count, opacity);
                    const vertical = Math.abs(b.y - a.y) > Math.abs(b.x - a.x);
                    const mid = vertical ? (a.y + b.y) / 2 : (a.x + b.x) / 2;
                    ctx.save();
                    ctx.globalAlpha = style.opacity;
                    ctx.setLineDash(style.dash);
                    ctx.beginPath();
                    ctx.moveTo(a.x, a.y);
                    if (vertical) ctx.bezierCurveTo(a.x, mid, b.x, mid, b.x, b.y);
                    else ctx.bezierCurveTo(mid, a.y, mid, b.y, b.x, b.y);
                    if (hot) {
                        // A narrow casing separates active dependencies from platform edges.
                        ctx.strokeStyle = style.casing;
                        ctx.lineWidth = style.width + 2.2;
                        ctx.lineCap = 'round';
                        ctx.stroke();
                    }
                    ctx.strokeStyle = style.color;
                    ctx.lineWidth = style.width;
                    ctx.stroke();
                    const angle = vertical ? (b.y >= mid ? Math.PI / 2 : -Math.PI / 2) : (b.x >= mid ? 0 : Math.PI);
                    ctx.beginPath();
                    ctx.moveTo(b.x, b.y);
                    const head = style.head;
                    ctx.lineTo(b.x - head * Math.cos(angle - .5), b.y - head * Math.sin(angle - .5));
                    ctx.lineTo(b.x - head * Math.cos(angle + .5), b.y - head * Math.sin(angle + .5));
                    ctx.closePath();
                    ctx.fillStyle = style.color;
                    ctx.fill();
                    ctx.restore();
            };
            const renderLinks = new Map(links);
            for (const [key, detail] of detailLinks) {
                const existing = renderLinks.get(key);
                renderLinks.set(key, existing ? { ...detail, count: detail.count + existing.count } : detail);
            }
            const lanes = lineageParallelOffsets([...renderLinks.values()].map(f => ({ from: f.a.id, to: f.b.id, kind: f.kind })));
            for (const hot of [false, true])
                for (const [key, f] of renderLinks) {
                    if (f.hot === hot)
                        drawEdge(edgePoint(f.a, f.b), edgePoint(f.b, f.a), hot, f.opacity * (!chain && detailLinks.size ? .55 : 1), f.count, f.kind, lanes.get(key));
                }
            const markerRadius = fabricMarkerRadius(cam.scale);
            const showObjectLabels = fabricObjectLabelsVisible(cam.scale, cam.pitch, PITCH);
            const mark = (p: ObjectPoint) => {
                const territory = model.territoryByNode.get(p.node.id);
                const isStandalone = territory && standalone.get(territory) === p;
                if (!isStandalone && !fitOverview && !focusedPoints.has(p) && territory?.headerAssetId === p.node.id) return;
                const v = project(p);
                if (!inView(v, 10))
                    return;
                const linked = focusedPoints.has(p);
                const state: FabricState = p.node.id === selected ? 'selected' : p === hoveredPoint ? 'hover' : search?.matches.has(p.node.id) ? 'match' : linked ? 'linked' : 'idle';
                const hot = state === 'selected' || state === 'hover' || state === 'match';
                const radius = markerRadius, a = hot || linked ? 1 : alpha('point', p.node.id) * (chain && territory && !chain.territories.has(territory) ? .3 : 1);
                drawFabricNode(ctx, v, radius, p.node.asset_type, glyphPaths.get(p.node.asset_type)!, state, a, Boolean(dark), cam);
                const geometry = fabricNodeGeometry(v, radius, cam);
                if (p.node.traits?.includes('dbt_managed')) {
                    // Screen-space badge stays upright when the atlas rotates.
                    const x = v.x + radius, y = v.y - geometry.rise - radius * .75;
                    ctx.save();
                    ctx.globalAlpha = a;
                    ctx.fillStyle = '#ff925c';
                    ctx.strokeStyle = '#702b13';
                    ctx.lineWidth = 1;
                    ctx.beginPath();
                    const detailed = showObjectLabels && radius >= 12;
                    if (detailed) ctx.roundRect(x - 11, y - 6, 22, 12, 4);
                    else ctx.arc(x, y, Math.min(4, radius * .55), 0, Math.PI * 2);
                    ctx.fill();
                    ctx.stroke();
                    if (detailed) {
                        ctx.fillStyle = '#351609';
                        ctx.font = 'bold 10px system-ui';
                        ctx.textAlign = 'center';
                        ctx.textBaseline = 'middle';
                        ctx.fillText('dbt', x, y);
                    }
                    ctx.restore();
                }
                drawn.push({ point: p, x: v.x, y: v.y - geometry.rise / 2, r: Math.max(3, radius), faces: geometry.faces });
                if (showObjectLabels && !labelledHeaders.has(p.node.id)) {
                    const name = atlasPointLabel(p.node);
                    const priority = state === 'selected' ? -3 : state === 'hover' ? -2 : hot || linked ? -1 : 5;
                    const typedGroup = !isStandalone && p.region?.type === p.node.asset_type && Boolean(territory);
                    const showType = !typedGroup && (isStandalone || hot || linked || fitOverview && model.points.size <= 24);
                    label(showType ? `${ruAssetLabel(p.node.asset_type)} · ${name}` : name, { x: v.x, y: Math.max(...geometry.base.map(q => q.y)) + OBJECT_LABEL_GAP }, priority, 300, a, hot || linked, true, p);
                }
            };
            const paintPoints = new Set<ObjectPoint>(focusedPoints);
            for (const id of visiblePoints) paintPoints.add(model.points.get(id)!);
            for (const point of standalone.values()) paintPoints.add(point);
            if (fitOverview && model.points.size <= 24) {
                for (const point of model.points.values()) paintPoints.add(point);
            }
            else if (activePoint && (!activeDistrict || !collapsed.has(activeDistrict.id))) paintPoints.add(activePoint);
            // Painter order is determined by the projected ground position, not selection.
            for (const point of [...paintPoints].sort((a, b) => project(a).y - project(b).y || a.node.id.localeCompare(b.node.id))) mark(point);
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
                ctx.font = `${l.hot ? 600 : l.priority <= 3 ? 500 : 400} ${l.priority <= 3 ? 12 : 11}px "IBM Plex Sans", system-ui, sans-serif`;
                const tw = Math.min(l.max, Math.max(28, ctx.measureText(l.name).width + 12));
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
                if (l.priority <= -2) {
                    ctx.beginPath(); ctx.roundRect(r.l, r.t, r.r - r.l, r.b - r.t, 4);
                    ctx.fillStyle = fabric.label; ctx.fill();
                }
                // Context fades geometry and links, not the ability to read names.
                // Preserve the opacity ordering and keep small text legible at night.
                ctx.globalAlpha = dark ? .68 + .32 * l.alpha : l.alpha;
                ctx.fillStyle = l.hot ? fabric.accent : l.priority <= 3 ? fabric.ink : fabric.muted;
                ctx.textAlign = 'center';
                let name = l.name;
                while (name.length > 1 && ctx.measureText(name).width > tw - 6)
                    name = name.slice(0, -2) + '…';
                ctx.fillText(name, l.p.x, r.t + 12, tw - 6);
                if (l.target) drawnLabels.push({
                    ...r,
                    // Overlap the glyph by 2px so the stroke, which sits outside
                    // the hit polygon, cannot leave a schema-owned sliver.
                    t: r.t - (l.below && 'node' in l.target ? OBJECT_LABEL_GAP + 2 : 0),
                    target: l.target,
                });
                ctx.globalAlpha = 1;
            }
            hits.current = drawn;
            labelHits.current = drawnLabels;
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
        // Labels are painted above geometry, so their actual visible bounds win.
        const label = labelHits.current.find(l => x >= l.l && x <= l.r && y >= l.t && y <= l.b);
        if (label) return label.target;
        for (let i = hits.current.length - 1; i >= 0; i--) {
            const node = hits.current[i];
            if (node.faces.some(face => fabricContains({ x, y }, face))) return node.point;
        }
        // Only tiny markers get an accessibility hit margin; large tilted nodes use their faces.
        const tiny = hits.current.find(p => p.r <= 4 && Math.hypot(p.x - x, p.y - y) <= 5);
        if (tiny) return tiny.point;
        const facesHit = (box: Territory | District) => {
            const points = [
                { x: box.x - box.w / 2, y: box.y - box.h / 2 },
                { x: box.x + box.w / 2, y: box.y - box.h / 2 },
                { x: box.x + box.w / 2, y: box.y + box.h / 2 },
                { x: box.x - box.w / 2, y: box.y + box.h / 2 },
            ].map(p => project(p));
            return fabricPlatformFaces(points, cam.pitch).some(face => fabricContains({ x, y }, face));
        };
        return [...territoryHits.current].reverse().find(facesHit) ?? [...districtHits.current].reverse().find(facesHit) ?? null;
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
    const tip = selected && hoveredPoint && hoveredPoint.node.id !== selected ? project(hoveredPoint) : null;
    return <div className="lp-canvas-shell" ref={host}>
  <canvas ref={ref} aria-label="Атлас объектов и направленных зависимостей" data-level={level} data-actionable={hover ? 'true' : undefined} onContextMenu={e => e.preventDefault()} onPointerDown={e => {
            if (e.button < 0 || e.button > 2 || drag.current)
                return;
            if (e.button !== 0) e.preventDefault();
            stopAnimation();
            drag.current = {
                x: e.clientX, y: e.clientY, id: e.pointerId, moved: false,
                tool: e.button !== 0 ? 'pan' : e.shiftKey || e.altKey ? 'rotate' : mode,
                orbitSide: orbitDragSide(e.clientY - e.currentTarget.getBoundingClientRect().top, size.h / 2),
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
            if (d.tool === 'rotate' && mode !== 'rotate') setMode('rotate');
            setCamera(old => {
                const c = old ?? fit;
                if (d.tool === 'pan') return { ...c, x: c.x + dx, y: c.y + dy };
                const pivot = { x: size.w / 2, y: size.h / 2 };
                const next = { ...c, angle: orbitDragAzimuth(c.angle, dx, d.orbitSide), pitch: clamp(c.pitch - dy * .0055, 0, Math.PI * 86 / 180) };
                return keepAnchor(c, next, pivot);
            });
        }} onPointerUp={e => {
            const d = drag.current;
            if (!d || d.id !== e.pointerId) return;
            drag.current = null;
            if (e.currentTarget.hasPointerCapture(e.pointerId))
                e.currentTarget.releasePointerCapture(e.pointerId);
            clickValid.current = !d.moved && d.select;
            clickCandidate.current = clickValid.current ? hit(e) : null;
        }} onClick={e => {
            if (e.detail > 1) return;
            const target = clickCandidate.current;
            if (!target) return;
            if ('node' in target) onSelect(target.node.id);
            else if ('assetId' in target) onSelect(target.assetId);
            else revealDistrict(target, e);
        }} onLostPointerCapture={e => { if (drag.current?.id === e.pointerId) drag.current = null; }} onPointerCancel={e => { if (drag.current?.id === e.pointerId) drag.current = null; clickCandidate.current = null; clickValid.current = false; setHover(null); }} onPointerLeave={() => setHover(null)} onDoubleClick={e => {
            if (e.shiftKey || e.altKey || !clickValid.current || !selected) return;
            // Double-clicking the background works too: don't require a hit.
            onRecenter(selected);
        }}/>
  <details className="lp-legend">
    <summary>Условные обозначения</summary>
    <ul>
      {legendTypes.map(type => (
        <li key={type}>
          <svg viewBox="-1 -1 14 14" aria-hidden="true"><path d={nodeGlyphs[type] ?? fallbackGlyph} style={{ fill: 'none', stroke: typeColor(type), strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' }} /></svg>
          {ruAssetLabel(type)}
        </li>
      ))}
    </ul>
    <LineageEdgeLegend dark={Boolean(dark)} kinds={[...new Set(model.flows.map(flow => lineageEdgeKind(flow.edge.relationship_type)))]}/>
  </details>
  {tip && hoveredPoint && (
    <div className="lp-hover lp-object-tip" role="tooltip" style={{
      left: Math.max(0, Math.min(tip.x - 160, size.w - 320)),
      ...(tip.y < size.h / 2 ? { top: tip.y + 22 } : { bottom: size.h - tip.y + 22 }),
    }}>
      <b>{hoveredPoint.node.qualified_name || hoveredPoint.node.display_name}</b>
      <span>{ruAssetLabel(hoveredPoint.node.asset_type)}</span>
    </div>
  )}
  <div className="lp-bottom-dock">
  {hover && !tip && (
    <div className="lp-hover">
      <b>{'node' in hover ? hover.node.qualified_name || hover.node.display_name : hover.label}</b>
      <span>{'node' in hover
        ? `${ruAssetLabel(hover.node.asset_type)} · ${model.incident.get(hover.node.id)?.length ?? 0} ${ruCount(model.incident.get(hover.node.id)?.length ?? 0, 'связь', 'связи', 'связей')}`
        : `${'territories' in hover ? 'Область' : (() => {
            const header = model.points.get(hover.headerAssetId ?? hover.id);
            return header ? ruAssetLabel(header.node.asset_type) : 'Группа объектов';
          })()} · ${hover.count} ${ruCount(hover.count, 'объект', 'объекта', 'объектов')}`}</span>
      <span>{'territories' in hover ? 'Клик — приблизить область' : 'Клик — связи · двойной клик — в центр'}</span>
    </div>
  )}
  <div className="lp-controls">
    <span>{level === 'regions' ? 'Территории' : level === 'objects' ? 'Объекты' : 'Названия и связи'} · {Math.round(cam.scale / fit.scale * 100)}%</span>
    <div className="lm-switch" role="group" aria-label="Вид Атласа">
      <button type="button" aria-pressed={mode === 'pan'} onClick={chooseFlat}>Плоский вид</button>
      <button type="button" aria-pressed={mode === 'rotate'} onClick={chooseRotate}>3D</button>
    </div>
    <button aria-label="Отдалить" onClick={() => zoom(1 / 1.25)}>−</button>
    <button aria-label="Приблизить" onClick={() => zoom(1.25)}>+</button>
    {[['←', 48, 0], ['↑', 0, 48], ['↓', 0, -48], ['→', -48, 0]].map(([label, dx, dy]) => <button key={label} onClick={() => { stopAnimation(); setCamera(old => { const c = old ?? fit; return { ...c, x: c.x + Number(dx), y: c.y + Number(dy) }; }); }}>{label}</button>)}
    <button onClick={() => { stopAnimation(); setCamera(null); setMode(initialOrientation.mode); onReset(); }}>Вся область</button>
  </div>
  </div>
 </div>;
};
export default LineagePanoramaCanvas;
