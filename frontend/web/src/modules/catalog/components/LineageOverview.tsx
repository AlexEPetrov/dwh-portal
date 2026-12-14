import { Alert, Input, Segmented, Spin } from 'antd';
import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ASSET_TYPE_LABELS } from '../assetTypes';
import { lineagePaths } from '../lineagePaths';
import {
  CENSUS,
  OVERVIEW_WIDTH,
  SCHEMA_BOX,
  buildOverviewModel,
  buildSourceOverviewModel,
  initialOverviewSchema,
  overviewFreshnessText,
  schemaDetail,
  type OverviewModel,
  type OverviewView,
} from '../lineageOverviewModel';
import { useCatalogPanorama, useCatalogSchemaPanorama } from '../queries';
import './lineageExplorer.css';

const TILE_COLOR: Record<string, string> = {
  TABLE: '#527fae',
  MATERIALIZED_VIEW: '#91a9c4',
};
const TILE_DEFAULT = '#b7cce3';

const clip = (text: string) => (text.length > 21 ? `${text.slice(0, 20)}…` : text);

type MapView = { k: number; x: number; y: number };
const HOME: MapView = { k: 1, x: 0, y: 0 };
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 6;

/** Zoom around an svg-space point so that the point stays under the cursor. */
const zoomAt = (view: MapView, factor: number, px: number, py: number): MapView => {
  const k = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, view.k * factor));
  const ratio = k / view.k;
  return { k, x: px - (px - view.x) * ratio, y: py - (py - view.y) * ratio };
};

const OverviewMap = ({
  model,
  selected,
  view,
  onView,
  onSelect,
  onOpen,
}: {
  model: OverviewModel;
  view: MapView;
  onView: (update: (current: MapView) => MapView) => void;
  selected: string | null;
  onSelect: (name: string) => void;
  onOpen: (name: string) => void;
}) => {
  const svgRef = useRef<SVGSVGElement>(null);
  const drag = useRef<{ id: number; sx: number; sy: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);
  const tall = model.height > 570;

  // The wheel listener is not passive so that zooming does not scroll the page.
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return undefined;
    const onWheel = (event: WheelEvent) => {
      // A tall map sits in the page flow: the wheel scrolls it, Ctrl + wheel zooms.
      if (tall && !event.ctrlKey && !event.metaKey) return;
      const matrix = svg.getScreenCTM();
      if (!matrix) return;
      event.preventDefault();
      const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
      onView((current) => zoomAt(current, Math.exp(-event.deltaY * 0.0015), point.x, point.y));
    };
    svg.addEventListener('wheel', onWheel, { passive: false });
    return () => svg.removeEventListener('wheel', onWheel);
  }, [onView, tall]);

  const onPointerDown = (event: PointerEvent<SVGSVGElement>) => {
    if (event.button !== 0) return;
    drag.current = { id: event.pointerId, sx: event.clientX, sy: event.clientY, moved: false };
  };
  const onPointerMove = (event: PointerEvent<SVGSVGElement>) => {
    const state = drag.current;
    const matrix = svgRef.current?.getScreenCTM();
    if (!state || state.id !== event.pointerId || !matrix) return;
    const dx = event.clientX - state.sx;
    const dy = event.clientY - state.sy;
    if (!state.moved) {
      if (Math.hypot(dx, dy) < 4) return;
      state.moved = true;
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    state.sx = event.clientX;
    state.sy = event.clientY;
    onView((current) => ({ ...current, x: current.x + dx / matrix.a, y: current.y + dy / matrix.d }));
  };
  const onPointerEnd = (event: PointerEvent<SVGSVGElement>) => {
    if (drag.current?.moved) suppressClick.current = true;
    drag.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };

  const labels = new Map(model.schemas.map((schema) => [schema.name, schema.label]));
  const related = (name: string) =>
    model.links.some((link) => (link.from === selected && link.to === name) || (link.to === selected && link.from === name));
  return (
    <svg ref={svgRef} viewBox={`0 0 ${OVERVIEW_WIDTH} ${model.height}`} role="img"
      style={{ ...(tall ? { height: 'auto' } : null), touchAction: 'none', cursor: drag.current?.moved ? 'grabbing' : 'grab' }}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerEnd} onPointerCancel={onPointerEnd}
      onClickCapture={(event) => { if (suppressClick.current) { suppressClick.current = false; event.stopPropagation(); } }} aria-label={model.view === 'sources' ? 'Источники данных и хранилища' : 'Схемы и межсхемные зависимости'}>
      <defs>
        <marker id="lineage-overview-arrow" viewBox="0 0 8 8" refX={7} refY={4} markerWidth={9} markerHeight={9} markerUnits="userSpaceOnUse" orient="auto">
          <path d="M0 0L8 4L0 8Z" fill="#7c98b8" />
        </marker>
      </defs>
      <g transform={`translate(${view.x} ${view.y}) scale(${view.k})`}>
      {model.routes.map((route) => {
        const hot = route.from === selected || route.to === selected;
        const className = ['edge', selected && hot ? 'hot' : '', selected && !hot ? 'dim' : ''].filter(Boolean).join(' ');
        return (
          <path key={route.key} d={route.path} className={className} strokeWidth={route.width} markerEnd="url(#lineage-overview-arrow)">
            <title>{`${labels.get(route.from) ?? route.from} → ${labels.get(route.to) ?? route.to}: ${route.count} ${model.view === 'sources' ? 'объектов' : 'зависимостей'}`}</title>
          </path>
        );
      })}
      {model.schemas.map((schema) => {
        const active = schema.name === selected;
        const dim = selected !== null && !active && !related(schema.name);
        const className = ['schema-node', active ? 'active' : '', dim ? 'dim' : ''].filter(Boolean).join(' ');
        const onKeyDown = (event: KeyboardEvent<SVGGElement>) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onSelect(schema.name);
          }
        };
        return (
          <g
            key={schema.name}
            data-key={schema.name}
            className={className}
            tabIndex={0}
            role="button"
            aria-label={schema.label}
            onClick={() => onSelect(schema.name)}
            onDoubleClick={() => onOpen(schema.name)}
            onKeyDown={onKeyDown}
          >
            <rect x={schema.x - SCHEMA_BOX.width / 2} y={schema.y - SCHEMA_BOX.height / 2} width={SCHEMA_BOX.width} height={SCHEMA_BOX.height} rx={5} fill="#fff" stroke="#c1d0e2" />
            <text x={schema.x - SCHEMA_BOX.width / 2 + 12} y={schema.y - 7} fontSize={14} fontWeight={600}>{clip(schema.label)}<title>{schema.label}</title></text>
            <text x={schema.x - SCHEMA_BOX.width / 2 + 12} y={schema.y + 13} fontSize={11} fill="#53677d">{`${schema.objects.length} объектов`}</text>
            {schema.tiles.map((tile) => (
              <rect
                key={tile.id}
                className="ds-census"
                x={tile.x}
                y={tile.y}
                width={CENSUS.size}
                height={CENSUS.size}
                rx={0.5}
                fill={TILE_COLOR[tile.type] ?? TILE_DEFAULT}
              />
            ))}
          </g>
        );
      })}
      </g>
    </svg>
  );
};

type DetailView = {
  eyebrow: string;
  title: string;
  blurb: string;
  rows: Array<[string, number]>;
  groups: Array<{ title: string; empty: string; items: Array<{ key: string; count: number }> }>;
  openLabel: string;
  hint: string;
};

const sum = (rows: Array<{ count: number }>) => rows.reduce((total, row) => total + row.count, 0);

const detailView = (model: OverviewModel, selected: string): DetailView | null => {
  const box = model.schemas.find((schema) => schema.name === selected);
  if (!box) return null;
  const incoming = model.links.filter((link) => link.to === selected);
  const outgoing = model.links.filter((link) => link.from === selected);
  const byCount = (rows: Array<{ key: string; count: number }>) => rows.sort((a, b) => b.count - a.count);
  if (model.view === 'storage') {
    const detail = schemaDetail(model, selected);
    return {
      eyebrow: 'ВЫБРАННАЯ СХЕМА',
      title: box.label,
      blurb: 'Состав схемы и известные связи с другими схемами.',
      rows: [
        ['Таблицы', detail.tables],
        ['Представления', detail.views],
        ['Материализованные представления', detail.materialized],
        ['Входящие из других схем', detail.incomingTotal],
        ['Исходящие в другие схемы', detail.outgoingTotal],
      ],
      groups: [
        { title: 'Источники', empty: 'Нет межсхемных связей', items: byCount(detail.incoming.map((l) => ({ key: l.from, count: l.count }))) },
        { title: 'Потребители', empty: 'Нет межсхемных связей', items: byCount(detail.outgoing.map((l) => ({ key: l.to, count: l.count }))) },
      ],
      openLabel: 'Открыть схему ↗',
      hint: 'Выберите другую схему, чтобы выделить её потоки. Двойное нажатие открывает схему.',
    };
  }
  if (box.node.asset_type === 'DATA_SOURCE') {
    return {
      eyebrow: 'ВЫБРАННЫЙ ИСТОЧНИК',
      title: box.label,
      blurb: 'Куда источник загружает данные.',
      rows: [
        ['Хранилищ', outgoing.length],
        ['Загружено объектов', sum(outgoing)],
      ],
      groups: [{ title: 'Хранилища', empty: 'Нет загруженных объектов', items: byCount(outgoing.map((l) => ({ key: l.to, count: l.count }))) }],
      openLabel: 'Открыть источник ↗',
      hint: 'Выберите хранилище, чтобы выделить его источники. Двойное нажатие открывает источник.',
    };
  }
  const count = (type: string) => box.objects.filter((object) => object.asset_type === type).length;
  const bucket = box.node.asset_type === 'STORAGE_LOCATION';
  return {
    eyebrow: bucket ? 'ВЫБРАННОЕ ХРАНИЛИЩЕ' : 'ВЫБРАННАЯ СХЕМА',
    title: box.label,
    blurb: 'Откуда в хранилище попадают данные.',
    rows: bucket
      ? [['Источников', incoming.length], ['Загружено объектов', sum(incoming)]]
      : [
          ['Таблицы', count('TABLE')],
          ['Представления', count('VIEW')],
          ['Материализованные представления', count('MATERIALIZED_VIEW')],
          ['Источников', incoming.length],
        ],
    groups: [{ title: 'Источники', empty: 'Нет источников', items: byCount(incoming.map((l) => ({ key: l.from, count: l.count }))) }],
    openLabel: bucket ? 'Открыть хранилище ↗' : 'Открыть схему ↗',
    hint: 'Выберите источник, чтобы выделить его потоки. Двойное нажатие открывает хранилище.',
  };
};

const INTRO: Record<OverviewView, { eyebrow: string; title: string; subtitle: (model: OverviewModel) => string; direction: string; note: string }> = {
  storage: {
    eyebrow: '02 / СТРУКТУРА ДАННЫХ',
    title: 'Откуда поступают данные',
    subtitle: (model) => `Карта зависимостей между схемами · ${model.database}`,
    direction: 'Источник → потребитель',
    note: 'Толщина линии — число межсхемных зависимостей · каждый маленький квадрат — один объект каталога.',
  },
  sources: {
    eyebrow: '03 / ИСТОЧНИКИ ДАННЫХ',
    title: 'Куда попадают данные',
    subtitle: () => 'Карта загрузок: источники данных и хранилища, в которые они попадают',
    direction: 'Источник данных → хранилище',
    note: 'Толщина линии — число объектов, которые источник загружает в хранилище · каждый маленький квадрат — один объект каталога.',
  },
};

/**
 * Landing screen with two starting points: storage (schemas, buckets) or loading (data sources).
 * Boxes are the starting points, routes are what flows between them.
 */
const LineageOverview = () => {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [showIdle, setShowIdle] = useState(false);
  const [mapView, setMapView] = useState<MapView>(HOME);
  const [search, setSearch] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const mapRef = useRef<HTMLDivElement>(null);
  const schemaQuery = useCatalogSchemaPanorama();
  const rawQuery = useCatalogPanorama();
  const hasSources = (rawQuery.data?.nodes ?? []).some((node) => node.asset_type === 'DATA_SOURCE');
  const view: OverviewView = hasSources && params.get('from') === 'sources' ? 'sources' : 'storage';
  const query = view === 'sources' ? rawQuery : schemaQuery;
  const data = query.data;
  const model = useMemo(
    () => (data ? (view === 'sources' ? buildSourceOverviewModel(data.nodes, data.edges, showIdle) : buildOverviewModel(data.nodes, data.edges)) : null),
    [data, view, showIdle],
  );
  const [selected, setSelected] = useState<string | null>(null);

  useEffect(() => setMapView(HOME), [view, showIdle]);

  // Boxes by name first, then the objects inside them.
  const hits = useMemo(() => {
    const needle = search.trim().toLowerCase();
    if (!model || needle.length < 2) return [];
    const boxes = model.schemas
      .filter((box) => box.label.toLowerCase().includes(needle))
      .map((box) => ({ id: `box:${box.name}`, key: box.name, title: box.label, hint: ASSET_TYPE_LABELS[box.node.asset_type] ?? box.node.asset_type }));
    const objects = model.schemas.flatMap((box) =>
      box.objects
        .filter((object) => `${object.display_name} ${object.name}`.toLowerCase().includes(needle))
        .map((object) => ({
          id: `object:${object.id}`,
          key: box.name,
          title: object.display_name,
          hint: `${ASSET_TYPE_LABELS[object.asset_type] ?? object.asset_type} · ${box.label}`,
        })),
    );
    return [...boxes, ...objects].slice(0, 10);
  }, [model, search]);

  useEffect(() => {
    if (!model) return;
    setSelected((current) =>
      current && model.schemas.some((schema) => schema.name === current) ? current : initialOverviewSchema(model),
    );
  }, [model]);

  if (query.isPending) {
    return (
      <main className="ds-overview">
        <div className="lineage-universe-state"><Spin size="large" /></div>
      </main>
    );
  }
  if (query.isError || !model || !data) {
    return (
      <main className="ds-overview">
        <Alert type="error" showIcon message="Не удалось загрузить связи данных" description={query.error?.message} />
      </main>
    );
  }
  if (!model.schemas.length) {
    return (
      <main className="ds-overview">
        <Alert type="info" showIcon message="Нет данных о связях объектов." />
      </main>
    );
  }

  const openBox = (name: string) => {
    const box = model.schemas.find((item) => item.name === name);
    if (!box) return;
    navigate(lineagePaths.panorama(box.openId));
  };
  const pickHit = (key: string) => {
    const box = model.schemas.find((item) => item.name === key);
    if (!box) return;
    setSelected(key);
    setSearch('');
    setSearchOpen(false);
    if (model.height > 570) {
      // A long map scrolls with the page: bring the box into view.
      const target = [...(mapRef.current?.querySelectorAll<SVGGElement>('g[data-key]') ?? [])].find((g) => g.dataset.key === key);
      target?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      return;
    }
    const k = 1.5;
    setMapView({ k, x: OVERVIEW_WIDTH / 2 - k * box.x, y: model.height / 2 - k * box.y });
  };
  const switchView = (next: OverviewView) => {
    setParams(next === 'sources' ? { from: 'sources' } : {}, { replace: true });
  };
  const detail = selected ? detailView(model, selected) : null;
  const labels = new Map(model.schemas.map((schema) => [schema.name, schema.label]));
  const intro = INTRO[view];

  return (
    <main className="ds-overview">
      <div className="ds-intro">
        <div>
          <div className="ds-eyebrow">{intro.eyebrow}</div>
          <h1>{intro.title}</h1>
          <p>{intro.subtitle(model)}</p>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{ position: 'relative' }}>
            <Input
              allowClear
              size="middle"
              style={{ width: 260 }}
              value={search}
              placeholder={view === 'sources' ? 'Поиск источника, схемы, таблицы…' : 'Поиск схемы, таблицы…'}
              aria-label="Поиск по имени"
              onChange={(event) => { setSearch(event.target.value); setSearchOpen(true); }}
              onFocus={() => setSearchOpen(true)}
              onBlur={() => setSearchOpen(false)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && hits[0]) pickHit(hits[0].key);
                if (event.key === 'Escape') { setSearch(''); setSearchOpen(false); }
              }}
            />
            {searchOpen && search.trim().length >= 2 ? (
              <ul
                role="listbox"
                style={{ position: 'absolute', zIndex: 10, top: '100%', left: 0, right: 0, margin: '4px 0 0', padding: 4, listStyle: 'none', background: '#fff', border: '1px solid #c1d0e2', borderRadius: 6, boxShadow: '0 6px 18px rgba(30,60,100,.15)', maxHeight: 320, overflow: 'auto' }}
              >
                {hits.length ? hits.map((hit) => (
                  <li
                    key={hit.id}
                    role="option"
                    aria-selected={false}
                    style={{ padding: '5px 8px', cursor: 'pointer', borderRadius: 4 }}
                    onMouseDown={(event) => { event.preventDefault(); pickHit(hit.key); }}
                  >
                    <div style={{ fontSize: 13, fontWeight: 600 }}>{hit.title}</div>
                    <div style={{ fontSize: 11, color: '#53677d' }}>{hit.hint}</div>
                  </li>
                )) : <li style={{ padding: '5px 8px', fontSize: 12, color: '#53677d' }}>Ничего не найдено</li>}
              </ul>
            ) : null}
          </div>
          {hasSources ? (
            <Segmented<OverviewView>
              value={view}
              onChange={switchView}
              options={[
                { value: 'storage', label: 'От хранения' },
                { value: 'sources', label: 'От загрузки' },
              ]}
              aria-label="С чего начинать обзор"
            />
          ) : null}
          <Link className="ds-button" to={lineagePaths.explorer()}>Проводник ↗</Link>
        </div>
      </div>
      <div className="ds-metrics">
        {model.metrics.map(([value, label]) => (
          <div className="ds-metric" key={label}>
            <b>{value}</b>
            <span>{label}</span>
          </div>
        ))}
      </div>
      <div className="ds-map-wrap" style={model.height > 570 ? { flex: '0 0 auto', overflow: 'visible' } : undefined}>
        <div className="ds-map" ref={mapRef}>
          <div className="ds-map-title">
            {intro.direction}{' '}
            <span className="ds-census-legend"><i />Таблицы <i />Представления <i />Материализованные представления</span>
          </div>
          <div style={{ position: 'absolute', right: 12, top: 44, zIndex: 2, display: 'flex', gap: 4 }}>
            {([
              ['+', 'Увеличить', () => setMapView((current) => zoomAt(current, 1.3, OVERVIEW_WIDTH / 2, model.height / 2))],
              ['−', 'Уменьшить', () => setMapView((current) => zoomAt(current, 1 / 1.3, OVERVIEW_WIDTH / 2, model.height / 2))],
              ['Вписать', 'Вернуть масштаб', () => setMapView(HOME)],
            ] as Array<[string, string, () => void]>).map(([label, title, action]) => (
              <button type="button" key={label} title={title} aria-label={title} onClick={action}
                style={{ border: '1px solid #c1d0e2', background: '#fff', borderRadius: 4, padding: '0 8px', minWidth: 24, height: 22, cursor: 'pointer', font: 'inherit', color: '#2b4a6b' }}>
                {label}
              </button>
            ))}
          </div>
          <OverviewMap model={model} view={mapView} onView={setMapView} selected={selected} onSelect={setSelected} onOpen={openBox} />
        </div>
        <aside className="ds-detail">
          {detail && selected ? (
            <>
              <div className="ds-eyebrow">{detail.eyebrow}</div>
              <h2>{detail.title}</h2>
              <p>{detail.blurb}</p>
              <dl>
                {detail.rows.map(([label, value]) => (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>{value}</dd>
                  </div>
                ))}
              </dl>
              <div className="ds-flow-summary">
                {detail.groups.map((group) => (
                  <Fragment key={group.title}>
                    <h3>{group.title}</h3>
                    {group.items.length ? (
                      group.items.map((item) => (
                        <button type="button" key={item.key} onClick={() => setSelected(item.key)}>
                          <span>{labels.get(item.key) ?? item.key}</span>
                          <b>{item.count}</b>
                        </button>
                      ))
                    ) : (
                      <p>{group.empty}</p>
                    )}
                  </Fragment>
                ))}
              </div>
              <Link className="ds-button" to={lineagePaths.panorama(model.schemas.find((schema) => schema.name === selected)?.openId ?? selected)}>
                {detail.openLabel}
              </Link>
              <p>{detail.hint}</p>
            </>
          ) : null}
        </aside>
      </div>
      <div className="ds-footnote">
        <span>
          {intro.note}
          {view === 'sources' && (model.idleSources > 0 || showIdle) ? (
            <>
              {' '}
              <button type="button" onClick={() => setShowIdle((value) => !value)}
                style={{ border: 0, background: 'none', padding: 0, color: '#2b5f9e', cursor: 'pointer', font: 'inherit', textDecoration: 'underline' }}>
                {showIdle ? 'Скрыть источники без загрузок' : `Показать источники без загрузок (${model.idleSources})`}
              </button>
            </>
          ) : null}
        </span>
        <span>{overviewFreshnessText(data.collector_freshness)}</span>
      </div>
    </main>
  );
};

export default LineageOverview;
