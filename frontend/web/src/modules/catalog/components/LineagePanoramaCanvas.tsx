import { useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { PITCH, type ObjectPoint, type Point, type Region } from '../lineagePanoramaModel';
import { atlasFocusBounds, atlasLevel, type AtlasModel, type Territory } from '../lineageAtlasModel';
import { ruCardType as ruAssetLabel } from '../ruLabels';
type Camera = {
    x: number;
    y: number;
    scale: number;
    angle: number;
};
const palette: Record<string, string> = { SCHEMA: '#41658c', TABLE: '#386ba7', VIEW: '#b7cce3', MATERIALIZED_VIEW: '#91a9c4', DATA_SOURCE: '#7285a7', EXTRACTION_SOURCE: '#547ba3', PROCESS: '#5079a5', STORAGE_LOCATION: '#8094ad' };
const typeName = (type: string) => (({ TABLE: 'таблицы', VIEW: 'представления', MATERIALIZED_VIEW: 'мат. представления' } as Record<string, string>)[type] ?? ruAssetLabel(type));
const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
const rotate = (p: Point, a: number) => ({ x: p.x * Math.cos(a) - p.y * Math.sin(a), y: p.x * Math.sin(a) + p.y * Math.cos(a) });
const boundary = (r: Pick<Region, 'x' | 'y' | 'w' | 'h'>, p: Point) => { const dx = p.x - r.x, dy = p.y - r.y; const f = Math.min(dx ? r.w / 2 / Math.abs(dx) : Infinity, dy ? r.h / 2 / Math.abs(dy) : Infinity); return Number.isFinite(f) ? { x: r.x + dx * f, y: r.y + dy * f } : { x: r.x, y: r.y }; };
// Only the most recent camera for each projection is retained across view switches.
const savedCameras = new Map<string, { selected?: string; camera: Camera; w: number; h: number; worldW: number; worldH: number }>();
const LineagePanoramaCanvas = ({ model, selected, focus, onSelect, onReset, cameraKey, highlightedEdges }: {
    model: AtlasModel;
    cameraKey: string;
    highlightedEdges?: ReadonlySet<string>;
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
    const [hover, setHover] = useState<ObjectPoint | null>(null);
    const drag = useRef<{
        x: number;
        y: number;
        id: number;
        moved: boolean;
    } | null>(null);
    const hits = useRef<{
        point: ObjectPoint;
        x: number;
        y: number;
        r: number;
    }[]>([]);
    const fit = useMemo(() => ({ x: size.w / 2, y: size.h / 2, scale: Math.max(.00001, Math.min((size.w - 64) / model.width, (size.h - 64) / model.height, .9)), angle: 0 }), [size, model.width, model.height]);
    const cam = camera ?? fit;
    const level = atlasLevel(cam.scale);
    const coarse = level === 'regions';
    const project = (p: Point, c = cam) => { const v = rotate({ x: p.x - model.width / 2, y: p.y - model.height / 2 }, c.angle); return { x: c.x + v.x * c.scale, y: c.y + v.y * c.scale }; };
    const unproject = (p: Point, c = cam) => { const v = rotate({ x: (p.x - c.x) / c.scale, y: (p.y - c.y) / c.scale }, -c.angle); return { x: v.x + model.width / 2, y: v.y + model.height / 2 }; };
    const zoom = (factor: number, at = { x: size.w / 2, y: size.h / 2 }) => setCamera(old => { const c = old ?? fit; const scale = clamp(c.scale * factor, fit.scale * .2, 4); const ratio = scale / c.scale; return { ...c, scale, x: at.x - (at.x - c.x) * ratio, y: at.y - (at.y - c.y) * ratio }; });
    const center = (id: string) => {
        const p = model.points.get(id); if (!p) return;
        const territory = model.territoryByNode.get(id);
        const group = p.node.asset_type === 'SCHEMA' || territory?.assetId === id && (territory.count > 1 || ['DATA_SOURCE','EXTRACTION_SOURCE'].includes(p.node.asset_type));
        const bounds = group ? atlasFocusBounds(model,id,highlightedEdges) : null;
        if (bounds) {
            const neighbourhoodFit = Math.min((size.w-90)/Math.max(1,bounds.right-bounds.left),(size.h-100)/Math.max(1,bounds.bottom-bounds.top),1.25);
            const localFit=territory?Math.min((size.w-90)/territory.w,(size.h-100)/territory.h,.75):neighbourhoodFit;
            const local=neighbourhoodFit<.24&&localFit>neighbourhoodFit;
            const scale=Math.max(fit.scale,local?localFit:neighbourhoodFit);
            const x=local&&territory?territory.x:(bounds.left+bounds.right)/2,y=local&&territory?territory.y:(bounds.top+bounds.bottom)/2;
            setCamera({angle:0,scale,x:size.w/2-(x-model.width/2)*scale,y:size.h/2-(y-model.height/2)*scale});
        } else setCamera(old => { const c = old ?? fit, scale = Math.max(c.scale, .9), v = rotate({ x: p.x - model.width / 2, y: p.y - model.height / 2 }, c.angle); return { ...c, scale, x: size.w / 2 - v.x * scale, y: size.h / 2 - v.y * scale }; });
    };
    useEffect(() => { const el = host.current; if (!el)
        return; const resize = () => setSize({ w: el.clientWidth, h: el.clientHeight }); const obs = new ResizeObserver(resize); obs.observe(el); resize(); return () => obs.disconnect(); }, []);
    const initialized = useRef<AtlasModel | null>(null);
    useEffect(() => {
        if (size.w < 100 || size.h < 100 || initialized.current === model) return;
        initialized.current = model; setHover(null);
        const saved = savedCameras.get(cameraKey);
        if (saved && saved.selected === selected && saved.worldW === model.width && saved.worldH === model.height) {
            setCamera({...saved.camera,x:saved.camera.x+(size.w-saved.w)/2,y:saved.camera.y+(size.h-saved.h)/2});
        } else if (selected) center(selected); else setCamera(null);
    }, [model,size,cameraKey]);
    const previousSize = useRef(size);
    useEffect(() => {
        const old=previousSize.current; previousSize.current=size;
        if(old.w>=100&&old.h>=100&&initialized.current===model) setCamera(c=>c?{...c,x:c.x+(size.w-old.w)/2,y:c.y+(size.h-old.h)/2}:c);
    },[size]);
    useEffect(() => { if (focus && size.w >= 100 && size.h >= 100) center(focus.id); }, [focus,size]);
    useEffect(() => {
        if (initialized.current !== model || size.w < 100 || size.h < 100) return;
        savedCameras.set(cameraKey,{selected,camera:cam,w:size.w,h:size.h,worldW:model.width,worldH:model.height});
    }, [camera,selected,size,cameraKey,model]);
    useEffect(() => { const el = ref.current; if (!el)
        return; const wheel = (e: WheelEvent) => { e.preventDefault(); const r = el.getBoundingClientRect(); zoom(Math.exp(-e.deltaY * .0015), { x: e.clientX - r.left, y: e.clientY - r.top }); }; el.addEventListener('wheel', wheel, { passive: false }); return () => el.removeEventListener('wheel', wheel); }, [fit, size]);
    useEffect(() => {
        const canvas = ref.current;
        if (!canvas || size.w < 2 || size.h < 2)
            return;
        // Allocate only a viewport-sized backing store, never a world-sized canvas.
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const bw = Math.round(size.w * dpr), bh = Math.round(size.h * dpr);
        if (canvas.width !== bw)
            canvas.width = bw;
        if (canvas.height !== bh)
            canvas.height = bh;
        const ctx = canvas.getContext('2d');
        if (!ctx)
            return;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, size.w, size.h);
        const { w, h } = size;
        const inView = (p: Point, pad = 40) => p.x >= -pad && p.x <= w + pad && p.y >= -pad && p.y <= h + pad;
        const bounds = (r: Pick<Region,'x'|'y'|'w'|'h'>) => [project({ x: r.x - r.w / 2, y: r.y - r.h / 2 }), project({ x: r.x + r.w / 2, y: r.y - r.h / 2 }), project({ x: r.x + r.w / 2, y: r.y + r.h / 2 }), project({ x: r.x - r.w / 2, y: r.y + r.h / 2 })];
        const polygon = (p: Point[], offset = 0) => { ctx.beginPath(); p.forEach((v, i) => i ? ctx.lineTo(v.x, v.y + offset) : ctx.moveTo(v.x, v.y + offset)); ctx.closePath(); };
        const visible = new Set<string>();
        const text = (s: string, x: number, y: number, color = '#516b86', font = '11px system-ui') => { ctx.font = font; ctx.fillStyle = color; ctx.textAlign = 'center'; ctx.fillText(s, x, y); };
        const visibleTerritories = new Set<string>();
        const activeTerritory = model.territoryByNode.get(selected ?? '');
        const chainTerritories = new Set<string>();
        const chainPairs = new Set<string>();
        const chainRegions = new Set<string>();
        if(highlightedEdges?.size) for(const f of model.flows) if(highlightedEdges.has(f.edge.id)){
            const a=model.territoryByNode.get(f.from.node.id),b=model.territoryByNode.get(f.to.node.id);
            if(a&&b){chainTerritories.add(a.id);chainTerritories.add(b.id);chainPairs.add(JSON.stringify([a.id,b.id]));}
            if(f.from.region&&f.to.region)chainRegions.add(JSON.stringify([f.from.region.id,f.to.region.id]));
        }
        const territoryLabels: { t: Territory; p: Point }[] = [];
        for (const t of model.territories) {
            const corners = bounds(t);
            if (Math.max(...corners.map(p=>p.x))<0 || Math.min(...corners.map(p=>p.x))>w || Math.max(...corners.map(p=>p.y))<0 || Math.min(...corners.map(p=>p.y))>h) continue;
            visibleTerritories.add(t.id);
            polygon(corners,3); ctx.fillStyle='#d9e4ef'; ctx.fill();
            polygon(corners); ctx.fillStyle=t===activeTerritory?'#e3edf9':chainTerritories.has(t.id)?'#edf4fc':'#f8fafc'; ctx.fill();
            ctx.strokeStyle=t===activeTerritory?'#356ca9':'#b9ccdf'; ctx.lineWidth=t===activeTerritory?1.8:1; ctx.stroke();
            const top=project({x:t.x,y:t.y-t.h/2+17});
            territoryLabels.push({t,p:top});
            if(coarse) {
                // A miniature of the actual type areas, not an empty schema card.
                for(const r of t.regions){const rc=bounds(r);polygon(rc);ctx.fillStyle=(palette[r.type]??'#7893b0')+'44';ctx.fill();ctx.strokeStyle=(palette[r.type]??'#7893b0')+'88';ctx.lineWidth=.6;ctx.stroke();}
                const p=project({x:t.x,y:t.y+t.h/2});
                if(inView(p)&&t.w*cam.scale>45){ctx.font='11px system-ui';ctx.fillStyle='#607c98';ctx.textAlign='center';ctx.fillText(`${t.count} об. · ${t.internal} св.`,p.x,p.y-4);}
            }
        }
        if (!coarse) for (const r of model.regions) {
            const corners = bounds(r);
            if (Math.max(...corners.map(p => p.x)) < 0 || Math.min(...corners.map(p => p.x)) > w || Math.max(...corners.map(p => p.y)) < 0 || Math.min(...corners.map(p => p.y)) > h)
                continue;
            visible.add(r.id);
            polygon(corners, 4);
            ctx.fillStyle = '#d9e4f0';
            ctx.fill();
            polygon(corners);
            ctx.fillStyle = r.primary ? '#dfeaf8' : '#edf3f9';
            ctx.fill();
            ctx.strokeStyle = r.primary ? '#7ba1cf' : '#c7d7e8';
            ctx.lineWidth = r.primary ? 1.4 : 1;
            ctx.stroke();
            const top = project({ x: r.x, y: r.y - r.h / 2 });
            if (inView(top) && (r.nodes.length>1 || r.type==='TABLE' || r.type==='VIEW' || r.type==='MATERIALIZED_VIEW'))
                text(`${r.nodes.length} · ${typeName(r.type)}${r.internal && model.flows.length > 75 ? ` · ${r.internal} внутри` : ''}`, top.x, top.y - 7, '#365779');
        }
        const arrow = (a: Point, b: Point, color: string, width: number, hot = false) => {
            if (Math.max(a.x, b.x) < -30 || Math.min(a.x, b.x) > w + 30 || Math.max(a.y, b.y) < -30 || Math.min(a.y, b.y) > h + 30)
                return;
            const dx = b.x - a.x, dy = b.y - a.y;
            if (Math.hypot(dx, dy) < 3)
                return;
            const mid = (a.x + b.x) / 2;
            const c1 = { x: mid, y: a.y }, c2 = { x: mid, y: b.y };
            if (Math.abs(dx) < 8) {
                c1.x = a.x + 28;
                c2.x = b.x + 28;
            }
            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.bezierCurveTo(c1.x, c1.y, c2.x, c2.y, b.x, b.y);
            ctx.strokeStyle = color;
            ctx.lineWidth = width;
            ctx.stroke();
            const angle = Math.atan2(b.y - c2.y, b.x - c2.x);
            const len = hot ? 8 : 6;
            ctx.beginPath();
            ctx.moveTo(b.x, b.y);
            ctx.lineTo(b.x - len * Math.cos(angle - .45), b.y - len * Math.sin(angle - .45));
            ctx.lineTo(b.x - len * Math.cos(angle + .45), b.y - len * Math.sin(angle + .45));
            ctx.closePath();
            ctx.fillStyle = color;
            ctx.fill();
        };
        const hot = new Set([...(model.incident.get(selected ?? '') ?? []), ...(model.incident.get(hover?.node.id ?? '') ?? [])]);
        const active = model.points.get(selected ?? '');
        // At overview density aggregate the background; selected/hovered real edges remain exact.
        const visibleExact: typeof model.flows = [];
        if (level === 'labels') for (const f of model.flows) {
            if (inView(project(f.from), 0) && inView(project(f.to), 0)) visibleExact.push(f);
            if (visibleExact.length > 75) break;
        }
        const individual = !coarse && model.flows.length <= 75;
        const detailed = !individual && visibleExact.length <= 75 ? visibleExact : [];
        if (coarse) {
            for (const f of model.territoryFlows) {
                if (!visibleTerritories.has(f.from.id) && !visibleTerritories.has(f.to.id)) continue;
                const hot=f.from===activeTerritory||f.to===activeTerritory||chainPairs.has(JSON.stringify([f.from.id,f.to.id]));
                arrow(project(boundary(f.from,f.to)),project(boundary(f.to,f.from)),hot?'#245b9b':'#7292b68c',Math.min(5,1+Math.sqrt(f.count)*.5),hot);
            }
        } else if (!individual)
            for (const f of model.aggregate) {
                if (!visible.has(f.from.id) && !visible.has(f.to.id))
                    continue;
                const activeLink=chainRegions.has(JSON.stringify([f.from.id,f.to.id]))||activeTerritory?.regions.includes(f.from)||activeTerritory?.regions.includes(f.to);
                arrow(project(boundary(f.from, f.to)), project(boundary(f.to, f.from)), activeLink?'#356ca9':'#7292b68c', Math.min(4, .65 + Math.sqrt(f.count) * .46),activeLink);
            }
        const exact = (f: typeof model.flows[number], highlight: boolean) => { const a = project(f.from), b = project(f.to); const d = Math.hypot(b.x - a.x, b.y - a.y); if (d < 3)
            return; const r = clamp(cam.scale * 14, 3, 9); const end = { x: b.x - (b.x - a.x) / d * r, y: b.y - (b.y - a.y) / d * r }; arrow(a, end, highlight || highlightedEdges?.has(f.edge.id) ? '#245b9b' : '#819ebc80', highlight ? 2 : 1, highlight); };
        if (individual)
            for (const f of model.flows)
                if (!hot.has(f))
                    exact(f, false);
        for (const f of detailed)
            if (!hot.has(f))
                exact(f, false);
        // A very high-degree selection stays aggregated until the user zooms into
        // the relevant endpoints. The inspector still has every real edge.
        if (!coarse && hot.size <= 1000) for (const f of hot) exact(f, true);
        else if (!coarse) {
            const selectedRegions = new Map<string, { from: Region; to: Region; count: number }>();
            for (const f of hot) {
                if (level === 'labels' && inView(project(f.from), 0) && inView(project(f.to), 0)) exact(f, true);
                else if (f.from.region && f.to.region && f.from.region !== f.to.region) {
                    const key = JSON.stringify([f.from.region.id, f.to.region.id]);
                    const item = selectedRegions.get(key) ?? { from: f.from.region, to: f.to.region, count: 0 };
                    item.count++; selectedRegions.set(key, item);
                }
            }
            for (const f of selectedRegions.values()) if (visible.has(f.from.id) || visible.has(f.to.id)) arrow(project(boundary(f.from,f.to)),project(boundary(f.to,f.from)),'#245b9b',Math.min(5,1+Math.sqrt(f.count)*.46),true);
        }
        const drawn: typeof hits.current = [];
        const labels: {
            p: ObjectPoint;
            s: Point;
            radius: number;
            priority: number;
        }[] = [];
        const mark = (p: ObjectPoint) => {
            const s = project(p);
            if (!inView(s, 16))
                return;
            const isActive = p.node.id === selected, isHover = p.node.id === hover?.node.id;
            const isAnchor = !p.region;
            const radius = isAnchor ? 9 : clamp(cam.scale * 13, 2.3, 9);
            const color = palette[p.node.asset_type] ?? '#7893b0';
            ctx.fillStyle = color;
            ctx.strokeStyle = isActive || isHover ? '#174e90' : '#6b8eae';
            ctx.lineWidth = isActive || isHover ? 2 : 0.7;
            const rect = () => { ctx.beginPath(); ctx.roundRect(s.x - radius, s.y - radius * .7, radius * 2, radius * 1.4, 2); };
            if (p.node.asset_type === 'MATERIALIZED_VIEW') {
                ctx.fillRect(s.x - radius + 2, s.y - radius * .7 - 2, radius * 2, radius * 1.4);
            }
            rect();
            ctx.fill();
            ctx.stroke();
            if (isAnchor) {
                ctx.fillStyle = '#fff';
                for (let j = 0; j < 2; j++)
                    for (let i = 0; i < 3; i++)
                        ctx.fillRect(s.x - 5 + i * 4, s.y - 3 + j * 4, 2, 2);
            }
            if (isActive || isHover) {
                ctx.strokeStyle = '#245b9b';
                ctx.strokeRect(s.x - radius - 3, s.y - radius * .7 - 3, radius * 2 + 6, radius * 1.4 + 6);
            }
            drawn.push({ point: p, x: s.x, y: s.y, r: Math.max(6, radius + 3) });
            if (isAnchor || isActive || isHover || level === 'labels' || (p.region?.nodes.length === 1 && cam.scale * PITCH >= 20))
                labels.push({ p, s, radius, priority: isActive || isHover ? 0 : isAnchor ? 1 : 2 });
        };
        // At coarse zoom keep a region summary; all positions and list entries remain available.
        // Territory labels are the schema navigation affordance at every zoom.
        // Schema anchors are not extra flow stages.
        for (const {t,p} of territoryLabels) {
            if (!inView(p)) continue;
            ctx.font='600 11px system-ui'; ctx.fillStyle='#24476e'; ctx.textAlign='center';
            const short=t.label.split('.').at(-1)??t.label;
            const label=ctx.measureText(t.label).width<=Math.max(80,t.w*cam.scale)?t.label:short;
            const tw=Math.min(220,ctx.measureText(label).width+8);
            ctx.fillStyle='#f8fafc';ctx.fillRect(p.x-tw/2,p.y-8,tw,15);ctx.fillStyle='#24476e';ctx.fillText(label,p.x,p.y+3,tw-6);
        }
        if (level !== 'regions')
            for (const r of model.regions) {
                if (!visible.has(r.id))
                    continue;
                for (const n of r.nodes)
                    mark(model.points.get(n.id)!);
            }
        else if (active?.region)
            mark(active);
        const occupied: {
            l: number;
            r: number;
            t: number;
            b: number;
        }[] = [];
        labels.sort((a, b) => a.priority - b.priority);
        for (const { p, s, radius, priority } of labels) {
            const name = p.node.display_name;
            ctx.font = `${priority === 0 ? 600 : 400} 12px system-ui`;
            const tw = Math.min(ctx.measureText(name).width + 12, 260);
            const anchor = !p.region && model.regions.some(r => r.owner === p.node.id && r.x > p.x + 100);
            const lx = anchor ? s.x - 8 : s.x;
            const box = { l: lx - tw / 2, r: lx + tw / 2, t: s.y + radius + 5, b: s.y + radius + 23 };
            if (box.l < 0 || box.r > w || box.b > h || occupied.some(o => box.l < o.r && box.r > o.l && box.t < o.b && box.b > o.t))
                continue;
            occupied.push(box);
            if (priority === 0) {
                ctx.fillStyle = '#fff';
                ctx.fillRect(box.l, box.t, tw, 18);
            }
            ctx.fillStyle = '#24476e';
            ctx.textAlign = 'center';
            ctx.fillText(name, lx, box.t + 13, tw - 8);
        }
        hits.current = drawn;
    }, [model, cam, size, selected, hover, level, highlightedEdges]);
    const hit = (e: {
        currentTarget: HTMLCanvasElement;
        clientX: number;
        clientY: number;
    }) => { const r = e.currentTarget.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top; let best: ObjectPoint | null = null, d = Infinity; for (const p of hits.current) {
        const dist = Math.hypot(p.x - x, p.y - y);
        if (dist <= p.r && dist < d) {
            best = p.point;
            d = dist;
        }
    } return best; };
    const territoryHit = (e: {currentTarget: HTMLCanvasElement; clientX:number; clientY:number}) => { const r = e.currentTarget.getBoundingClientRect(), p = unproject({ x: e.clientX - r.left, y: e.clientY - r.top }); return model.territories.find(r => Math.abs(p.x - r.x) <= r.w / 2 && Math.abs(p.y - r.y) <= r.h / 2); };
    return <div className="lp-canvas-shell" ref={host}>
  <canvas ref={ref} aria-label="Атлас объектов и направленных зависимостей" data-level={level} onPointerDown={e => { if (e.button !== 0)
        return; drag.current = { x: e.clientX, y: e.clientY, id: e.pointerId, moved: false }; e.currentTarget.setPointerCapture(e.pointerId); }} onPointerMove={e => { const d = drag.current; if (!d) {
        setHover(hit(e));
        return;
    } const dx = e.clientX - d.x, dy = e.clientY - d.y; if (!d.moved && Math.hypot(dx, dy) < 4)
        return; d.moved = true; d.x = e.clientX; d.y = e.clientY; setHover(null); setCamera(old => { const c = old ?? fit; return mode === 'rotate' ? { ...c, angle: c.angle + dx * .005 } : { ...c, x: c.x + dx, y: c.y + dy }; }); }} onPointerUp={e => { const d = drag.current; drag.current = null; if (e.currentTarget.hasPointerCapture(e.pointerId))
        e.currentTarget.releasePointerCapture(e.pointerId); if (d?.moved)
        return; const p = hit(e); if (p) {
        onSelect(p.node.id);
        return;
    } const r = territoryHit(e); if (r) onSelect(r.assetId); }} onPointerCancel={() => { drag.current = null; }} onPointerLeave={() => setHover(null)} onDoubleClick={e => { const p = hit(e); if (p) {
        center(p.node.id);
        onSelect(p.node.id);
    } else { const t=territoryHit(e); if(t){center(t.assetId);onSelect(t.assetId);} } }}/>
  {hover && <div className="lp-hover"><b>{hover.node.display_name}</b><span>{ruAssetLabel(hover.node.asset_type)} · {model.incident.get(hover.node.id)?.length ?? 0} связей</span></div>}
  <div className="lp-controls"><span>{level === 'regions' ? 'Территории' : level === 'objects' ? 'Объекты' : 'Названия и связи'} · {Math.round(cam.scale / fit.scale * 100)}%</span><button aria-pressed={mode === 'pan'} onClick={() => setMode('pan')}>Сдвиг</button><button aria-pressed={mode === 'rotate'} onClick={() => setMode('rotate')}>Поворот</button><button aria-label="Отдалить" onClick={() => zoom(1 / 1.25)}>−</button><button aria-label="Приблизить" onClick={() => zoom(1.25)}>+</button>{[['←', 48, 0], ['↑', 0, 48], ['↓', 0, -48], ['→', -48, 0]].map(([label, dx, dy]) => <button key={label} onClick={() => setCamera(old => { const c = old ?? fit; return { ...c, x: c.x + Number(dx), y: c.y + Number(dy) }; })}>{label}</button>)}<button onClick={() => {setCamera(null);onReset();}}>Вся область</button></div>
 </div>;
};
export default LineagePanoramaCanvas;
