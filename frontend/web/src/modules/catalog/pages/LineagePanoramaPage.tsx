import { useOptionalThemeMode } from '@asset-management/app-shell/theme';
import { createAppTheme } from '@asset-management/ui-kit/theme';
import { Alert, Button, ConfigProvider, Spin } from 'antd';
import { useContext, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { atlasCatalogCounters } from '../atlasCatalogCounters';
import { hasSourceContext, includeExportSources, scopeSourceAtlas } from '../catalogExportScope';
import { exportCatalogGraph, scopeCatalogExport } from '../catalogGraphExport';
import CatalogViewSwitch, { CatalogViewTitle, atlasHref, explorerHref } from '../components/CatalogViewSwitch';
import LineageInspector from '../components/LineageInspector';
import LineagePanoramaCanvas, { type AtlasFocus, type AtlasOrientation } from '../components/LineagePanoramaCanvas';
import UnresolvedTargetsAlert from '../components/UnresolvedTargetsAlert';
import { assetContext, atlasObjectCount, atlasSearch, atlasSearchScope, buildAtlasModel, catalogWithSchemas, codeSchemaBreadcrumb, resolveAtlasAsset, type AtlasContext } from '../lineageAtlasModel';
import { nodeDescription } from '../lineageExport';
import { scopePanorama } from '../lineagePanoramaModel';
import { LineageSnapshotContext } from '../lineageSnapshot';
import { useCatalogPanorama, useCatalogSchemaPanorama } from '../queries';
import { ruCardType as ruAssetLabel } from '../ruLabels';
const DARK_THEME = createAppTheme('dark');
const russianPlural = new Intl.PluralRules('ru');
const metricLabel = (count: number, one: string, few: string, many: string) => {
    const form = russianPlural.select(count);
    return form === 'one' ? one : form === 'few' ? few : many;
};
/** Overview and old panorama routes are two entry points into the same world. */
const LineagePanoramaPage = () => {
    const dark = useOptionalThemeMode()?.resolvedMode === 'dark';
    const offline = useContext(LineageSnapshotContext);
    const [exporting, setExporting] = useState(false);
    const [exportError, setExportError] = useState<string | null>(null);
    const { assetId } = useParams<{
        assetId: string;
    }>();
    const [params, setParams] = useSearchParams();
    const navigate = useNavigate();
    const raw = useCatalogPanorama();
    const schema = useCatalogSchemaPanorama();
    const catalog = useMemo(() => raw.data && schema.data ? catalogWithSchemas(raw.data.nodes, raw.data.edges, schema.data.nodes) : null, [raw.data, schema.data]);
    const schemaGraph = useMemo(() => schema.data && raw.data ? catalogWithSchemas(schema.data.nodes, schema.data.edges, raw.data.nodes) : null, [schema.data, raw.data]);
    const sourceGraph = useMemo(() => catalog ? scopeSourceAtlas(catalog) : null, [catalog]);
    const requested = params.get('focus') ?? assetId;
    const original = useMemo(() => resolveAtlasAsset(catalog?.nodes ?? [], requested) ?? resolveAtlasAsset(schemaGraph?.nodes ?? [], requested), [catalog, schemaGraph, requested]);
    const hasSources = hasSourceContext(raw.data?.nodes ?? []);
    const hasSchemas = Boolean(schemaGraph?.nodes.length);
    const sourceOriginal = resolveAtlasAsset(sourceGraph?.nodes ?? [], requested, original);
    const wantsSources = params.get('from') === 'sources' || assetContext(original) === 'sources' || !hasSchemas;
    const context: AtlasContext = hasSources && wantsSources && (!original || sourceOriginal) ? 'sources' : 'schema';
    const payload = context === 'schema' ? schema.data : raw.data;
    const graph = context === 'schema' ? schemaGraph : sourceGraph;
    const fullModel = useMemo(() => graph ? buildAtlasModel(graph.nodes, graph.edges, context) : null, [graph, context]);
    const active = useMemo(() => resolveAtlasAsset(graph?.nodes ?? [], requested, original), [graph, requested, original]);
    const [focus, setFocus] = useState<AtlasFocus | null>(null);
    const [search, setSearch] = useState('');
    const [searchOpen, setSearchOpen] = useState(false);
    const [filter, setFilter] = useState('all');
    const [kind, setKind] = useState('all');
    const [letter, setLetter] = useState('all');
    const [compactIds, setCompactIds] = useState<ReadonlySet<string> | null>(null);
    const [subgraphRoot, setSubgraphRoot] = useState<string | null>(null);
    const atlasOrientation = useRef<AtlasOrientation>({ angle: 0, pitch: 0, mode: 'pan' });
    const [overviewRevision, setOverviewRevision] = useState(0);
    const [page, setPage] = useState(0);
    const [inspectorOpen, setInspectorOpen] = useState(false);
    const allNodes = catalog?.nodes ?? [];
    const categories = useMemo(() => {
        const counts = new Map<string, number>();
        for (const n of allNodes)
            counts.set(n.asset_type, (counts.get(n.asset_type) ?? 0) + 1);
        return [...counts].sort((a, b) => ruAssetLabel(a[0]).localeCompare(ruAssetLabel(b[0]), 'ru'));
    }, [allNodes]);
    const baseResults = useMemo(() => {
        const needle = search.trim().toLocaleLowerCase('ru');
        return allNodes.filter(n => (filter === 'all' || n.asset_type === filter) && (kind === 'all' || n.kind === kind) && (!needle || `${n.display_name} ${n.qualified_name} ${n.kind ?? ''} ${ruAssetLabel(n.asset_type)}`.toLocaleLowerCase('ru').includes(needle)))
            .sort((a, b) => Number(b.asset_type === 'SCHEMA' || b.asset_type === 'DATA_SOURCE') - Number(a.asset_type === 'SCHEMA' || a.asset_type === 'DATA_SOURCE') || a.display_name.localeCompare(b.display_name, 'ru') || a.id.localeCompare(b.id));
    }, [allNodes, search, filter, kind]);
    const initial = (name:string) => Array.from(name.trim().toLocaleUpperCase('ru'))[0] ?? '#';
    const letters = useMemo(()=>{const counts=new Map<string,number>();for(const n of baseResults){const key=initial(n.display_name);counts.set(key,(counts.get(key)??0)+1);}return [...counts].sort((a,b)=>a[0].localeCompare(b[0],'ru'));},[baseResults]);
    const results = useMemo(()=>letter==='all'?baseResults:baseResults.filter(n=>initial(n.display_name)===letter),[baseResults,letter]);
    const kinds=useMemo(()=>[...new Set(allNodes.map(n=>n.kind).filter((v):v is string=>Boolean(v)))].sort((a,b)=>a.localeCompare(b,'ru')),[allNodes]);
    const searching=Boolean(search.trim())||filter!=='all'||kind!=='all'||letter!=='all';
    const matchIds=useMemo(()=>new Set(results.map(n=>n.id)),[results]);
    const fullSearch=useMemo(()=>fullModel&&searching?atlasSearch(fullModel,matchIds):undefined,[fullModel,searching,matchIds]);
    const compactGraph=useMemo(()=>graph&&fullModel&&compactIds?atlasSearchScope(fullModel,atlasSearch(fullModel,compactIds),graph.nodes,graph.edges):null,[graph,fullModel,compactIds]);
    const subgraph = useMemo(() => {
        if (!graph || !subgraphRoot || !fullModel?.points.has(subgraphRoot)) return null;
        const schema = fullModel.points.get(subgraphRoot)?.node.asset_type === 'SCHEMA';
        const members = schema ? fullModel.territoryByNode.get(subgraphRoot)?.regions.flatMap(region => region.nodes.map(node => node.id)) : undefined;
        const scoped = scopePanorama(graph.nodes, graph.edges, subgraphRoot, 'both', false, members, false);
        if (scoped.nodes.length !== 1 || scoped.nodes[0].asset_type !== 'TABLE') return scoped;
        // Keep the isolated table's physical schema as a frame, not a traversal seed.
        const ownerId = fullModel.territoryByNode.get(subgraphRoot)?.assetId;
        const owner = ownerId && fullModel.points.get(ownerId)?.node;
        return owner && owner.asset_type === 'SCHEMA'
            ? { ...scoped, nodes: [owner, ...scoped.nodes] }
            : scoped;
    }, [graph, fullModel, subgraphRoot]);
    const projection = subgraph ?? compactGraph;
    const model=useMemo(()=>projection?buildAtlasModel(projection.nodes,projection.edges,context):fullModel,[projection,fullModel,context]);
    const catalogCounters = useMemo(() => atlasCatalogCounters(projection?.nodes ?? graph?.nodes ?? [], context), [projection, graph, context]);
    const objectCount = useMemo(() => model ? atlasObjectCount(model) : 0, [model]);
    const cameraKey = `${context}:${subgraph ? 'subgraph' : compactIds ? 'compact' : 'full'}`;
    const selectedId = active && model?.points.has(active.id) ? active.id : undefined;
    const chainMode = Boolean(selectedId && !compactIds && !subgraph);
    const mapSearch=useMemo(()=>model&&searching?atlasSearch(model,matchIds):undefined,[model,searching,matchIds]);
    const focusMatches=()=>{setSubgraphRoot(null);setCompactIds(new Set(fullSearch?.matches??[]));setSearchOpen(false);setFocus(null);};
    const clearSearch=()=>{setSearch('');setFilter('all');setKind('all');setLetter('all');setPage(0);setCompactIds(null);setSearchOpen(false);};
    const select = (id: string, reveal = false) => {
        const node = resolveAtlasAsset(allNodes, id) ?? resolveAtlasAsset(graph?.nodes ?? [], id);
        if (!node)
            return;
        if(compactIds&&!model?.points.has(id))setCompactIds(null);
        if (subgraphRoot && !model?.points.has(id)) setSubgraphRoot(null);
        const sourceNode = resolveAtlasAsset(sourceGraph?.nodes ?? [], id, node);
        const nextContext = sourceNode && (context === 'sources' || assetContext(node) === 'sources') ? 'sources' : 'schema';
        const nextGraph = nextContext === 'sources' ? sourceGraph : schemaGraph;
        const resolved = resolveAtlasAsset(nextGraph?.nodes ?? [], id, node);
        const updated = new URLSearchParams(params);
        if (nextContext === 'sources')
            updated.set('from', 'sources');
        else
            updated.delete('from');
        updated.set('focus', resolved?.id ?? id);
        if (updated.toString() !== params.toString())
            setParams(updated);
        if (updated.toString() !== params.toString()) setInspectorOpen(false);
        if (reveal || nextContext !== context)
            setFocus(old => ({ id: resolved?.id ?? id, revision: (old?.revision ?? 0) + 1 }));
        else
            setFocus(null);
        setSearchOpen(false);
    };
    const recenter = (id: string) => {
        setFocus(old => ({ id, revision: (old?.revision ?? 0) + 1, recenter: true }));
    };
    const reset = () => { setSubgraphRoot(null); setFocus(null); clearSearch(); navigate(atlasHref(undefined, context), { replace: true }); };
    const switchContext = (next: AtlasContext) => {
        if (next === context)
            return;
        if (next === 'sources' && active?.asset_type === 'SCHEMA') {
            setOverviewRevision(revision => revision + 1);
            setSubgraphRoot(null);
            setFocus(null);
            clearSearch();
            navigate(atlasHref(undefined, next));
            return;
        }
        const target = resolveAtlasAsset(next === 'schema' ? schemaGraph?.nodes ?? [] : sourceGraph?.nodes ?? [], active?.id, active);
        setFocus(null);
        setSubgraphRoot(null);setCompactIds(null);setSearchOpen(false);
        navigate(atlasHref(target?.id, next));
    };
    const selectedEdges = useMemo(() => fullModel && active ? (fullModel.incident.get(active.id) ?? []).map(f => f.edge) : [], [fullModel, active]);
    const territory = active && fullModel?.territoryByNode.get(active.id);
    const codeSchema = context === 'schema' ? codeSchemaBreadcrumb(active) : null;
    const highlightedEdges = useMemo(() => graph && active && ['DATA_SOURCE', 'EXTRACTION_SOURCE'].includes(active.asset_type) ? new Set(scopePanorama(graph.nodes, graph.edges, active.id, 'downstream', true).edges.map(e => e.id)) : undefined, [graph, active]);
    const territoryLinks = territory && active?.id === territory.assetId ? fullModel?.territoryFlows.filter(f => f.from === territory || f.to === territory) ?? [] : [];
    const targets = (payload?.unresolved_targets ?? []).filter(target => model?.points.has(target.asset_id));
    const showInspector=Boolean(active&&inspectorOpen&&model?.points.has(active.id));
    const visiblePage = Math.min(page, Math.max(0, Math.ceil(results.length / 40) - 1));
    const download = async () => {
        if (!catalog || !raw.data || offline) return;
        setExporting(true); setExportError(null);
        try {
            const data = { ...catalog, unresolved_targets: raw.data.unresolved_targets, collector_freshness: raw.data.collector_freshness };
            const scoped = projection ? includeExportSources(data, projection.nodes) : scopeCatalogExport(data, active);
            const rootId = resolveAtlasAsset(scoped.nodes, selectedId, active)?.id;
            await exportCatalogGraph(active?.display_name ?? 'Атлас данных', scoped, rootId);
        } catch (error: unknown) {
            setExportError(error instanceof Error ? error.message : 'Не удалось скачать HTML-граф');
        } finally { setExporting(false); }
    };
    const content = <main className="lm-page lp-page la-page" data-atlas-theme={dark ? 'dark' : undefined}>
    <header className="lineage-export-explorer__bar lineage-screen-header catalog-view-header">
      <CatalogViewTitle view="atlas" />
      <div className="sg-route-actions">
        {!offline && <Button size="middle" loading={exporting} disabled={!graph} onClick={() => void download()}>Скачать HTML-граф</Button>}
        <UnresolvedTargetsAlert targets={targets}/>
        <CatalogViewSwitch view="atlas" assetId={active?.id} context={context}/>
      </div>
    </header>
    {exportError && <Alert type="error" showIcon message="Не удалось скачать HTML-граф" description={exportError}/>}
    {raw.isPending || schema.isPending ? <div className="lm-state"><Spin /></div> : raw.isError || schema.isError ? <Alert type="error" showIcon message="Не удалось загрузить атлас" description={raw.error?.message ?? schema.error?.message}/> : !model || !graph ? <Alert type="info" showIcon message="Нет данных каталога"/> : <>
      <div className="lm-toolbar la-toolbar">
        {hasSources && <div className="lm-switch" role="group" aria-label="Контекст атласа"><button aria-pressed={context === 'schema'} disabled={!hasSchemas} onClick={() => switchContext('schema')}>От схем</button><button aria-pressed={context === 'sources'} onClick={() => switchContext('sources')}>От источников данных</button></div>}
        <div className="la-breadcrumb">
          <button onClick={reset}>Вся карта</button>
          {codeSchema ? <><span>/</span><span title="Схема не подтверждена в PostgreSQL">{codeSchema}</span></>
            : territory && <><span>/</span><button onClick={() => select(territory.assetId, true)}>{territory.label}</button></>}
          {active && (codeSchema || active.id !== territory?.assetId) && <><span>/</span><span title={active.qualified_name}>{active.display_name}</span></>}
        </div>
        <div className="la-search"><div className="la-search-top"><input aria-label="Поиск по каталогу" placeholder="Поиск по Атласу…" value={search} onFocus={()=>setSearchOpen(true)} onChange={e=>{setSearch(e.target.value);setLetter('all');setPage(0);setSearchOpen(true);}} onKeyDown={e=>{if(e.key==='Escape')setSearchOpen(false);if(e.key==='Enter'&&results[visiblePage*40])select(results[visiblePage*40].id,true);}}/><button aria-label="Очистить поиск" onClick={clearSearch}>×</button><button className="lm-button" aria-label="Результаты поиска" aria-expanded={searchOpen} onClick={()=>setSearchOpen(v=>!v)}>▾</button></div>
        {searchOpen&&<div className="la-search-popover"><div className="la-search-filters"><select aria-label="Тип объекта" value={filter} onChange={e=>{setFilter(e.target.value);setLetter('all');setPage(0);}}><option value="all">Все типы · {allNodes.length}</option>{categories.map(([type,count])=><option key={type} value={type}>{ruAssetLabel(type)} · {count}</option>)}</select><select aria-label="Категория" value={kind} onChange={e=>{setKind(e.target.value);setLetter('all');setPage(0);}}><option value="all">Все категории</option>{kinds.map(k=><option key={k} value={k}>{k}</option>)}</select>{(baseResults.length>40||letter!=='all')&&<select aria-label="Первая буква" value={letter} onChange={e=>{setLetter(e.target.value);setPage(0);}}><option value="all">Все буквы</option>{letters.map(([l,count])=><option key={l} value={l}>{l} · {count}</option>)}</select>}</div>
        <button className="lm-button" disabled={!fullSearch?.matches.size} onClick={focusMatches}>Показать найденное на отдельной карте</button><div className="lm-object-results">{results.slice(visiblePage*40,(visiblePage+1)*40).map(n=><button key={n.id} onClick={()=>select(n.id,true)}><b>{n.display_name}</b><small>{ruAssetLabel(n.asset_type)} · {n.qualified_name}</small></button>)}{!results.length&&<p>Ничего не найдено</p>}</div><div className="lm-pagination"><button disabled={!visiblePage} onClick={()=>setPage(visiblePage-1)}>←</button><span>{results.length} найдено · {visiblePage+1}/{Math.max(1,Math.ceil(results.length/40))}</span><button disabled={(visiblePage+1)*40>=results.length} onClick={()=>setPage(visiblePage+1)}>→</button></div></div>}</div>
      </div>
      <div className="la-status-strip">
        <div className="la-summary">
          <div className="lm-inline-metrics">
            {catalogCounters.map(({ type, count, forms }) => <span key={type}><b>{count}</b> {metricLabel(count, ...forms)}</span>)}
          </div>
          {requested && !active && <span className="la-missing-object" role="status" title="Выбранный объект отсутствует в текущем каталоге">⚠ Объект не найден</span>}
          {searching && <div className="la-search-status" role="status"><span className="la-search-caption">Найдено: <b>{results.length}</b> · на текущей карте: <b>{fullSearch?.matches.size??0}</b>{compactIds?' · компактная карта':''}</span>{compactIds&&<button className="lm-button" onClick={()=>setCompactIds(null)}>Вернуться к карте</button>}<button className="lm-button" disabled={!fullSearch?.matches.size} onClick={focusMatches}>Сосредоточиться на найденном</button><button className="lm-button" onClick={clearSearch}>Сбросить поиск</button></div>}
        </div>
        <div className="la-control-hints" aria-label="Управление картой">
          <span>Колесо — масштаб</span>
          <span>Shift + перетаскивание — поворот</span>
          <span>Правая или средняя кнопка — сдвиг</span>
          <span>Клик по объекту — связи</span>
          <span>Двойной клик — в центр выбранного объекта</span>
        </div>
      </div>
      <div className={`lm-workspace la-workspace${showInspector ? ' has-inspector' : ''}`}>
        <section className="lm-map-panel">
          <LineagePanoramaCanvas key={`${cameraKey}:${overviewRevision}:${subgraph ? subgraphRoot : ''}`} model={model} selected={selectedId} focus={focus} onSelect={select} onRecenter={recenter} onReset={reset} cameraKey={cameraKey} highlightedEdges={chainMode || subgraph ? undefined : highlightedEdges} search={mapSearch} chainMode={chainMode} dark={dark} fitOverview={Boolean(subgraph)} orientationRef={atlasOrientation} resetCameraOnMount={overviewRevision > 0 && context === 'sources' && !selectedId && !compactIds}/>
          {active && selectedId && (
            <aside className="la-chain-card" aria-label={chainMode ? 'Объект и связи' : 'Выбранный объект'}>
              <div className="la-chain-actions">
                <div className="lm-switch" role="group" aria-label="Режим карты">
                  <button type="button" className="lm-button" aria-pressed={chainMode} disabled={chainMode} onClick={() => { clearSearch(); setSubgraphRoot(null); recenter(selectedId); }}>Вся карта</button>
                  <button type="button" className="lm-button" aria-pressed={Boolean(subgraph)} disabled={subgraphRoot === selectedId} onClick={() => { clearSearch(); setFocus(null); setSubgraphRoot(selectedId); }}>Подграф</button>
                </div>
                <button type="button" className="lm-button" onClick={() => setInspectorOpen(open => !open)} aria-expanded={showInspector}>Свойства</button>
                <Link className="lm-button" to={explorerHref(selectedId, context)}>В Проводник</Link>
              </div>
              <strong title={active.qualified_name} onDoubleClick={() => recenter(selectedId)}>{active.display_name}</strong>
              {subgraph && <span>Подграф: {objectCount} об. · {model.flows.length} связей</span>}
              <span>{ruAssetLabel(active.asset_type)}{territory?.assetId === active.id ? ` · ${territory.count} ${metricLabel(territory.count, 'объект', 'объекта', 'объектов')}${active.asset_type === 'SCHEMA' ? ' внутри' : ''}` : ''}</span>
              {chainMode && active.asset_type === 'SCHEMA' && territory?.assetId === active.id && (
                <span>{territory.internal} внутри схемы · {territoryLinks.reduce((sum, flow) => sum + flow.count, 0)} между схемами</span>
              )}
            </aside>
          )}
        </section>
        {active && showInspector && (
          <aside className="lm-inspector la-inspector" aria-label="Свойства объекта">
            <div className="la-inspector-head">
              <div className="lm-kicker">СВОЙСТВА</div>
              <button type="button" aria-label="Закрыть свойства" onClick={() => setInspectorOpen(false)}>×</button>
            </div>
            <LineageInspector
              nodes={graph.nodes} edges={selectedEdges} assetId={active.id} focused embedded
              description={nodeDescription(active)} showCard={false} showAtlas={false}
              catalogNodes={raw.data?.nodes}
              showConnections={active.asset_type !== 'SCHEMA'} onFocusNode={id => select(id, true)}
            />
            {territory && active.id === territory.assetId && <p>{territory.count} объектов · {territory.internal} внутренних зависимостей</p>}
            {territoryLinks.length > 0 && (
              <section className="lm-link-list">
                <h3>Потоки территории</h3>
                {territoryLinks.slice(0, 20).map(f => (
                  <button key={JSON.stringify([f.from.id, f.to.id])} onClick={() => select((f.from === territory ? f.to : f.from).assetId, true)}>
                    <span>{f.from === territory ? '→' : '←'} {(f.from === territory ? f.to : f.from).label}</span><b>{f.count}</b>
                  </button>
                ))}
                {territoryLinks.length > 20 && <p>Показано 20 из {territoryLinks.length}; остальные доступны на карте.</p>}
              </section>
            )}
          </aside>
        )}
      </div>
      <footer className="lm-footer"><span>Территории — принадлежность объектов. Стрелки — зависимости данных. При увеличении раскрываются области, объекты и точные связи.</span></footer>
    </>}
  </main>;
    return <ConfigProvider theme={dark ? DARK_THEME : undefined}>{content}</ConfigProvider>;
};
export default LineagePanoramaPage;
