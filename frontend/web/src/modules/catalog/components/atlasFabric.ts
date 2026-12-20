import { LINEAGE_EDGE_LEGEND } from './lineageVisualSemantics';
/** Canvas-only visual grammar. Coordinates are screen-space CSS pixels; no graph
 * membership, camera state or layout is owned by this module. */
export type FabricPoint = { x: number; y: number };
export type FabricView = { angle: number; pitch: number };
export type FabricState = 'idle' | 'linked' | 'match' | 'hover' | 'selected';
export const fabricColors = (dark: boolean) => dark ? {
    paper: '#172638', face: '#26384b', edge: '#40566e', depth: '#101b29',
    ink: '#d9e5f2', muted: '#b4c3d4', accent: '#9bc5ff', focus: '#79aef8',
    focusFace: '#304b6b', link: '#71879f', label: '#182a40',
} : {
    paper: '#f7f9fc', face: '#edf2f7', edge: '#b0bfce', depth: '#c4d0dc',
    ink: '#273b51', muted: '#63758a', accent: '#285d9d', focus: '#3975bd',
    focusFace: '#e1ecfa', link: '#8497ad', label: '#f6f9fd',
};
export const fabricMarkerRadius = (scale: number) => Math.min(18, Math.max(2.3, scale * 19));
/** Individual names are detail-level only. Use the narrowest projected cell
 * spacing in CSS pixels, so tilting the map cannot force labels into a crowd.
 * Selection, hover and fit-to-subgraph do not override this rule. */
export const fabricObjectLabelsVisible = (scale: number, pitch: number, worldPitch: number) =>
    worldPitch * scale * Math.cos(pitch) >= 64 && fabricMarkerRadius(scale) >= 9;
const fabricAccents: Readonly<Record<string, string>> = {
    SCHEMA: '#72859b', TABLE: '#507eae', VIEW: '#829fc3', MATERIALIZED_VIEW: '#687fa4',
    DATA_SOURCE: '#a98d60', EXTRACTION_SOURCE: '#b29b76', PROCESS: '#8f83ad',
    STORAGE_LOCATION: '#668e91', DBT_PROJECT: '#b96a42', DBT_PACKAGE: '#8f83ad', DBT_MODEL: '#e87942',
    S3_BUCKET: '#668e91', S3_PREFIX: '#668e91', S3_OBJECT: '#668e91',
};
export const fabricAccent = (type?: string) => fabricAccents[type ?? ''] ?? '#8195aa';

const interpolate = (a: FabricPoint, b: FabricPoint, distance: number): FabricPoint => {
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    const ratio = length ? Math.min(.45, distance / length) : 0;
    return { x: a.x + (b.x - a.x) * ratio, y: a.y + (b.y - a.y) * ratio };
};
function roundedPolygon(ctx: CanvasRenderingContext2D, points: FabricPoint[], radius: number, offset = 0) {
    ctx.beginPath();
    for (let i = 0; i < points.length; i++) {
        const v = points[i];
        const a = interpolate(v, points[(i + points.length - 1) % points.length], radius);
        const b = interpolate(v, points[(i + 1) % points.length], radius);
        if (i === 0) ctx.moveTo(a.x, a.y + offset);
        else ctx.lineTo(a.x, a.y + offset);
        ctx.quadraticCurveTo(v.x, v.y + offset, b.x, b.y + offset);
    }
    ctx.closePath();
}
/** Project a rectangular footprint onto the orthographic ground plane. */
export function fabricFootprint(p: FabricPoint, w: number, h: number, view: FabricView): FabricPoint[] {
    const cos = Math.cos(view.angle), sin = Math.sin(view.angle), tilt = Math.cos(view.pitch);
    return [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]].map(([x, y]) => ({ x: p.x + x * cos - y * sin, y: p.y + (x * sin + y * cos) * tilt }));
}
/** Visible vertical faces only. A face whose edge runs right-to-left faces the viewer. */
function drawSides(ctx: CanvasRenderingContext2D, points: FabricPoint[], depth: number, dark: boolean, stroke: string) {
    if (depth < .3) return;
    for (let i = 0; i < points.length; i++) {
        const a = points[i], b = points[(i + 1) % points.length];
        if (b.x >= a.x) continue;
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
        ctx.lineTo(b.x, b.y + depth); ctx.lineTo(a.x, a.y + depth); ctx.closePath();
        ctx.fillStyle = dark ? (i % 2 ? '#1b2c41' : '#334a63') : (i % 2 ? '#93a8bd' : '#bdcbd9');
        ctx.fill(); ctx.strokeStyle = stroke; ctx.lineWidth = .7; ctx.stroke();
    }
}
/** The node base is anchored on the platform plane. Only its roof has z > 0. */
export function fabricNodeGeometry(p: FabricPoint, radius: number, view: FabricView) {
    const base = fabricFootprint(p, radius * 2, radius * 1.4, view);
    const rise = radius * .95 * Math.sin(view.pitch);
    const top = base.map(v => ({ x: v.x, y: v.y - rise }));
    const faces = [top, ...top.flatMap((a, i) => {
        const j = (i + 1) % top.length;
        return top[j].x < a.x ? [[a, top[j], base[j], base[i]]] : [];
    })];
    return { base, top, rise, faces };
}
export function fabricContains(p: FabricPoint, polygon: readonly FabricPoint[]): boolean {
    let positive = false, negative = false;
    for (let i = 0; i < polygon.length; i++) {
        const a = polygon[i], b = polygon[(i + 1) % polygon.length];
        const cross = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
        positive ||= cross > 1e-6; negative ||= cross < -1e-6;
        if (positive && negative) return false;
    }
    return positive || negative;
}
export function fabricPlatformDepth(points: readonly FabricPoint[], outlined: boolean, pitch: number): number {
    const edge = Math.min(...points.map((p, i) => Math.hypot(p.x - points[(i + 1) % points.length].x, p.y - points[(i + 1) % points.length].y)));
    return outlined && edge > 12 ? Math.min(13, Math.max(3, edge * .075)) * Math.sin(pitch) : 0;
}
/** Sample the same quadratic corner on roof and extruded side. The rounding
 * shrinks with projected edge length, including near-horizontal views. */
export function fabricPlatformOutline(points: FabricPoint[]): FabricPoint[] {
    const edge = Math.min(...points.map((p, i) => Math.hypot(p.x - points[(i + 1) % points.length].x, p.y - points[(i + 1) % points.length].y)));
    const radius = Math.min(7, edge * .09);
    if (radius < .4) return points;
    return points.flatMap((v, i) => {
        const a = interpolate(v, points[(i + points.length - 1) % points.length], radius);
        const b = interpolate(v, points[(i + 1) % points.length], radius);
        return Array.from({ length: 9 }, (_, k) => {
            const t = k / 8, u = 1 - t;
            return { x: u * u * a.x + 2 * u * t * v.x + t * t * b.x, y: u * u * a.y + 2 * u * t * v.y + t * t * b.y };
        });
    });
}
export function fabricPlatformFaces(points: FabricPoint[], pitch: number): FabricPoint[][] {
    const depth = fabricPlatformDepth(points, true, pitch);
    const roof = fabricPlatformOutline(points);
    return [roof, ...roof.flatMap((a, i) => {
        const b = roof[(i + 1) % roof.length];
        return depth >= .3 && b.x < a.x ? [[a, b, { x: b.x, y: b.y + depth }, { x: a.x, y: a.y + depth }]] : [];
    })];
}
function tracePlatform(ctx: CanvasRenderingContext2D, points: FabricPoint[]) {
    ctx.beginPath();
    points.forEach((p, i) => i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y));
    ctx.closePath();
}
/** A convex roof has one continuous visible side, including the rounded corners. */
function drawPlatformSide(ctx: CanvasRenderingContext2D, roof: FabricPoint[], depth: number, dark: boolean, stroke: string) {
    if (depth < .3) return;
    const visible = (i: number) => roof[(i + 1) % roof.length].x < roof[i].x;
    for (let i = 0; i < roof.length; i++) {
        if (!visible(i) || visible((i + roof.length - 1) % roof.length)) continue;
        const rim = [roof[i]];
        for (let k = i, n = 0; n < roof.length && visible(k); n++, k = (k + 1) % roof.length)
            rim.push(roof[(k + 1) % roof.length]);
        const lower = rim.slice().reverse().map(p => ({ x: p.x, y: p.y + depth }));
        tracePlatform(ctx, [...rim, ...lower]);
        ctx.fillStyle = dark ? '#263c52' : '#b2c4d5';
        ctx.fill(); ctx.strokeStyle = stroke; ctx.lineWidth = .7; ctx.stroke();
    }
}
/** Compact modules gain depth only when there is enough projected area. */
export function drawFabricPlatform(ctx: CanvasRenderingContext2D, points: FabricPoint[], options: {
    dark: boolean; fill: string; stroke: string | null; opacity: number; hot?: boolean; tint?: string; pitch?: number;
}) {
    const { dark, fill, opacity, hot, tint } = options;
    const stroke = options.stroke && tint === 'SCHEMA' ? LINEAGE_EDGE_LEGEND.structure[dark ? 'dark' : 'light'] : options.stroke;
    const c = fabricColors(dark);
    const edge = Math.min(...points.map((p, i) => Math.hypot(p.x - points[(i + 1) % points.length].x, p.y - points[(i + 1) % points.length].y)));
    const radius = Math.min(7, edge * .09);
    const depth = fabricPlatformDepth(points, Boolean(stroke), options.pitch ?? 0);
    ctx.save();
    ctx.globalAlpha = opacity;
    if (depth >= .3) {
        const roof = fabricPlatformOutline(points);
        drawPlatformSide(ctx, roof, depth, dark, stroke ?? c.edge);
        tracePlatform(ctx, roof);
    } else {
        roundedPolygon(ctx, points, radius);
    }
    ctx.fillStyle = fill;
    ctx.fill();
    if (tint) {
        ctx.fillStyle = `${fabricAccent(tint)}${dark ? '18' : '10'}`;
        ctx.fill();
    }
    if (stroke) {
        ctx.strokeStyle = hot ? c.focus : stroke;
        ctx.lineWidth = hot ? 1.8 : .9;
        ctx.stroke();
        if (edge > 55) {
            // A quiet rail distinguishes the top face from its contents.
            const a = interpolate(points[0], points[1], radius + 3);
            const b = interpolate(points[1], points[0], radius + 3);
            ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
            ctx.strokeStyle = tint ? fabricAccent(tint) : c.edge;
            ctx.lineWidth = hot ? 2 : 1.3;
            ctx.stroke();
        }
    }
    ctx.restore();
}
/** Mix two opaque six-digit palette colours without adding visual layers. */
function mixNodeColor(base: string, accent: string, weight: number): string {
    const a = Number.parseInt(base.slice(1), 16), b = Number.parseInt(accent.slice(1), 16);
    return '#' + [16, 8, 0].map(shift => Math.round(((a >> shift) & 255) * (1 - weight) + ((b >> shift) & 255) * weight).toString(16).padStart(2, '0')).join('');
}
/** Choose the higher contrast sign against the actual painted surface. */
function nodeSignColor(surface: string): string {
    const rgb = Number.parseInt(surface.slice(1), 16);
    const linear = (shift: number) => {
        const v = ((rgb >> shift) & 255) / 255;
        return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4;
    };
    const l = .2126 * linear(16) + .7152 * linear(8) + .0722 * linear(0);
    return l > .18 ? '#101b29' : '#f7f9fc';
}
/** A type sign is useful only when the roof has room for it. Selection and
 * hover must never override the detail threshold. */
export const fabricGlyphVisible = (radius: number, pitch: number): boolean =>
    radius >= 11 && radius * 1.4 * Math.cos(pitch) >= 12;

/** A single matte surface, with a single emphasis contour. Keep the original
 * footprint and depth so hit testing and connection anchors stay unchanged. */
export function drawFabricNode(ctx: CanvasRenderingContext2D, p: FabricPoint, radius: number, type: string, glyph: Path2D, state: FabricState, opacity: number, dark: boolean, view: FabricView = { angle: 0, pitch: 0 }) {
    const c = fabricColors(dark), accent = fabricAccent(type);
    const selected = state === 'selected', hover = state === 'hover', match = state === 'match', linked = state === 'linked';
    const emphasized = selected || hover || match;
    const w = radius * 2, h = radius * 1.4;
    const rotated = Math.abs(view.angle) > .001 || view.pitch > .001;
    const geometry = fabricNodeGeometry(p, radius, view);
    const sign = fabricGlyphVisible(radius, view.pitch);
    ctx.save(); ctx.globalAlpha = opacity;
    if (rotated) {
        drawSides(ctx, geometry.top, geometry.rise, dark, c.edge);
        roundedPolygon(ctx, geometry.top, geometry.rise > .3 ? 0 : Math.min(2, radius * .18));
    } else {
        ctx.beginPath();
        ctx.roundRect(p.x - w / 2, p.y - h / 2, w, h, Math.min(3, radius * .23));
    }
    // At small scales the tile itself conveys the type. At detail scale a
    // restrained tint leaves sufficient contrast for the simple type sign.
    const surface = mixNodeColor(c.face, accent, selected ? .88 : hover ? .76 : match ? .67 : sign ? (dark ? .36 : .24) : linked ? .82 : .65);
    ctx.fillStyle = surface;
    ctx.fill();
    if (emphasized) {
        ctx.strokeStyle = selected ? c.accent : c.focus;
        ctx.lineWidth = selected ? 1.8 : match ? 1.4 : 1.25;
        ctx.stroke();
    }
    if (sign) {
        ctx.translate(p.x, p.y - geometry.rise);
        ctx.transform(Math.cos(view.angle), Math.sin(view.angle) * Math.cos(view.pitch), -Math.sin(view.angle), Math.cos(view.angle) * Math.cos(view.pitch), 0, 0);
        const s = Math.min(1.45, radius / 10);
        ctx.translate(-6 * s, -6 * s); ctx.scale(s, s);
        ctx.strokeStyle = nodeSignColor(surface);
        ctx.lineWidth = 1.7 / s;
        ctx.lineCap = 'round'; ctx.lineJoin = 'round';
        ctx.stroke(glyph);
    }
    ctx.restore();
}
