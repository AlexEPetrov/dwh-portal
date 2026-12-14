import { Alert, Spin } from 'antd';
import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import LineagePanoramaCanvas from '../components/LineagePanoramaCanvas';
import LineageInspector from '../components/LineageInspector';
import LineageViewSwitch, { atlasHref, explorerHref } from '../components/LineageViewSwitch';
import UnresolvedTargetsAlert from '../components/UnresolvedTargetsAlert';
import { nodeDescription } from '../lineageExport';
import { assetContext, buildAtlasModel, catalogWithSchemas, resolveAtlasAsset, type AtlasContext } from '../lineageAtlasModel';
import { useCatalogPanorama, useCatalogSchemaPanorama } from '../queries';
import { scopePanorama } from '../lineagePanoramaModel';
import { ruCardType as ruAssetLabel } from '../ruLabels';
/** Overview and old panorama routes are two entry points into the same world. */
const LineagePanoramaPage = () => {
    const { assetId } = useParams<{
        assetId: string;
    }>();
    const [params, setParams] = useSearchParams();
    const navigate = useNavigate();
    const raw = useCatalogPanorama();
    const schema = useCatalogSchemaPanorama();
    const catalog = useMemo(() => raw.data && schema.data ? catalogWithSchemas(raw.data.nodes, raw.data.edges, schema.data.nodes) : null, [raw.data, schema.data]);
    const schemaGraph = useMemo(() => schema.data && raw.data ? catalogWithSchemas(schema.data.nodes, schema.data.edges, raw.data.nodes) : null, [schema.data, raw.data]);
    const requested = params.get('focus') ?? assetId;
    const original = useMemo(() => resolveAtlasAsset(catalog?.nodes ?? [], requested) ?? resolveAtlasAsset(schemaGraph?.nodes ?? [], requested), [catalog, schemaGraph, requested]);
    const context: AtlasContext = params.get('from') === 'sources' || assetContext(original) === 'sources' ? 'sources' : 'schema';
    const payload = context === 'schema' ? schema.data : raw.data;
    const graph = context === 'schema' ? schemaGraph : catalog;
    const model = useMemo(() => graph ? buildAtlasModel(graph.nodes, graph.edges) : null, [graph]);
    const active = useMemo(() => resolveAtlasAsset(graph?.nodes ?? [], requested, original), [graph, requested, original]);
    const [focus, setFocus] = useState<{
        id: string;
        revision: number;
    } | null>(null);
    const [search, setSearch] = useState('');
    const [searchOpen, setSearchOpen] = useState(false);
    const [filter, setFilter] = useState('all');
    const [page, setPage] = useState(0);
    const [inspectorOpen, setInspectorOpen] = useState(true);
    const allNodes = catalog?.nodes ?? [];
    const categories = useMemo(() => {
        const counts = new Map<string, number>();
        for (const n of allNodes)
            counts.set(n.asset_type, (counts.get(n.asset_type) ?? 0) + 1);
        return [...counts].sort((a, b) => ruAssetLabel(a[0]).localeCompare(ruAssetLabel(b[0]), 'ru'));
    }, [allNodes]);
    const results = useMemo(() => {
        const needle = search.trim().toLocaleLowerCase('ru');
        return allNodes.filter(n => (filter === 'all' || n.asset_type === filter) && (!needle || `${n.display_name} ${n.qualified_name} ${ruAssetLabel(n.asset_type)}`.toLocaleLowerCase('ru').includes(needle)))
            .sort((a, b) => Number(b.asset_type === 'SCHEMA' || b.asset_type === 'DATA_SOURCE') - Number(a.asset_type === 'SCHEMA' || a.asset_type === 'DATA_SOURCE') || a.display_name.localeCompare(b.display_name, 'ru') || a.id.localeCompare(b.id));
    }, [allNodes, search, filter]);
    const select = (id: string, reveal = false) => {
        const node = resolveAtlasAsset(allNodes, id) ?? resolveAtlasAsset(graph?.nodes ?? [], id);
        if (!node)
            return;
        const nextContext = context === 'sources' || assetContext(node) === 'sources' ? 'sources' : 'schema';
        const nextGraph = nextContext === 'sources' ? catalog : schemaGraph;
        const resolved = resolveAtlasAsset(nextGraph?.nodes ?? [], id, node);
        const updated = new URLSearchParams(params);
        if (nextContext === 'sources')
            updated.set('from', 'sources');
        else
            updated.delete('from');
        updated.set('focus', resolved?.id ?? id);
        if (updated.toString() !== params.toString())
            setParams(updated);
        setInspectorOpen(true);
        if (reveal || nextContext !== context)
            setFocus(old => ({ id: resolved?.id ?? id, revision: (old?.revision ?? 0) + 1 }));
        else
            setFocus(null);
        setSearchOpen(false);
    };
    const reset = () => { setFocus(null); setSearchOpen(false); navigate(atlasHref(undefined, context), { replace: true }); };
    const switchContext = (next: AtlasContext) => {
        if (next === context)
            return;
        const target = resolveAtlasAsset(next === 'schema' ? schemaGraph?.nodes ?? [] : allNodes, active?.id, active);
        setFocus(null);
        setSearchOpen(false);
        navigate(atlasHref(target?.id, next));
    };
    const selectedEdges = useMemo(() => model && active ? (model.incident.get(active.id) ?? []).map(f => f.edge) : [], [model, active]);
    const territory = active && model?.territoryByNode.get(active.id);
    const highlightedEdges = useMemo(() => graph && active && ['DATA_SOURCE', 'EXTRACTION_SOURCE'].includes(active.asset_type) ? new Set(scopePanorama(graph.nodes, graph.edges, active.id, 'downstream', true).edges.map(e => e.id)) : undefined, [graph, active]);
    const territoryLinks = territory && active?.id === territory.assetId ? model?.territoryFlows.filter(f => f.from === territory || f.to === territory) ?? [] : [];
    const targets = payload?.unresolved_targets ?? [];
    const visiblePage = Math.min(page, Math.max(0, Math.ceil(results.length / 40) - 1));
    return <main className="lm-page lp-page la-page">
    <header className="lm-header la-header"><div><div className="lm-kicker">ПРОИСХОЖДЕНИЕ ДАННЫХ</div><h1>Атлас данных</h1></div><LineageViewSwitch view="atlas" assetId={active?.id} context={context}/></header>
    {raw.isPending || schema.isPending ? <div className="lm-state"><Spin /></div> : raw.isError || schema.isError ? <Alert type="error" showIcon message="Не удалось загрузить атлас" description={raw.error?.message ?? schema.error?.message}/> : !model || !graph ? <Alert type="info" showIcon message="Нет данных каталога"/> : <>
      <div className="lm-toolbar la-toolbar">
        <div className="lm-switch" role="group" aria-label="Контекст атласа"><button aria-pressed={context === 'schema'} onClick={() => switchContext('schema')}>От схем</button><button aria-pressed={context === 'sources'} onClick={() => switchContext('sources')}>От источников данных</button></div>
        <div className="la-breadcrumb"><button onClick={reset}>Вся область</button>{territory && <><span>/</span><button onClick={() => select(territory.assetId, true)}>{territory.label}</button></>}{active && active.id !== territory?.assetId && <><span>/</span><span title={active.qualified_name}>{active.display_name}</span></>}</div>
        <div className="la-search"><button className="lm-button" aria-expanded={searchOpen} onClick={() => setSearchOpen(v => !v)}>Найти объект ▾</button>{searchOpen && <div className="la-search-popover"><div className="la-search-top"><input autoFocus aria-label="Поиск по каталогу" placeholder="Имя, схема, источник…" value={search} onChange={e => { setSearch(e.target.value); setPage(0); }} onKeyDown={e => { if (e.key === 'Escape')
            setSearchOpen(false); if (e.key === 'Enter' && results[visiblePage * 40])
            select(results[visiblePage * 40].id, true); }}/><button aria-label="Закрыть поиск" onClick={() => setSearchOpen(false)}>×</button></div><select aria-label="Тип объекта" value={filter} onChange={e => { setFilter(e.target.value); setPage(0); }}><option value="all">Все типы · {allNodes.length}</option>{categories.map(([type, count]) => <option key={type} value={type}>{ruAssetLabel(type)} · {count}</option>)}</select><div className="lm-object-results">{results.slice(visiblePage * 40, (visiblePage + 1) * 40).map(n => <button key={n.id} onClick={() => select(n.id, true)}><b>{n.display_name}</b><small>{ruAssetLabel(n.asset_type)} · {n.qualified_name}</small></button>)}{!results.length && <p>Ничего не найдено</p>}</div><div className="lm-pagination"><button disabled={!visiblePage} onClick={() => setPage(visiblePage - 1)}>←</button><span>{results.length} найдено · {visiblePage + 1}/{Math.max(1, Math.ceil(results.length / 40))}</span><button disabled={(visiblePage + 1) * 40 >= results.length} onClick={() => setPage(visiblePage + 1)}>→</button></div></div>}</div>
      </div>
      <div className="la-summary"><div className="lm-inline-metrics"><b>{model.territories.length}</b> территорий <b>{graph.nodes.length}</b> объектов <b>{model.flows.length}</b> зависимостей</div><span>Колесо — детализация · перетаскивание — сдвиг · двойной щелчок — приблизить</span></div>
      {targets.length > 0 && <UnresolvedTargetsAlert targets={targets}/>}
      {requested && !active && <Alert type="warning" showIcon message="Выбранный объект отсутствует в текущем каталоге"/>}
      <div className={`lm-workspace la-workspace${active && inspectorOpen ? ' has-inspector' : ''}`}>
        <section className="lm-map-panel"><LineagePanoramaCanvas key={context} model={model} selected={active?.id} focus={focus} onSelect={select} onReset={reset} cameraKey={context} highlightedEdges={highlightedEdges}/></section>
        {active && inspectorOpen && <aside className="lm-inspector la-inspector"><div className="la-inspector-head"><div className="lm-kicker">ВЫБРАННЫЙ ОБЪЕКТ</div><button aria-label="Закрыть инспектор" onClick={() => setInspectorOpen(false)}>×</button></div><h2>{active.display_name}</h2><p>{ruAssetLabel(active.asset_type)}</p>{territory && active.id === territory.assetId && <p>{territory.count} объектов · {territory.internal} внутренних зависимостей</p>}<div className="la-inspector-actions"><button className="lm-button" onClick={() => select(active.id, true)}>Приблизить</button><Link className="lm-button" to={explorerHref(active.id, context)}>Открыть в Проводнике ↗</Link></div>{territoryLinks.length > 0 && <section className="lm-link-list"><h3>Потоки территории</h3>{territoryLinks.slice(0, 20).map(f => <button key={JSON.stringify([f.from.id, f.to.id])} onClick={() => select((f.from === territory ? f.to : f.from).assetId, true)}><span>{f.from === territory ? '→' : '←'} {(f.from === territory ? f.to : f.from).label}</span><b>{f.count}</b></button>)}{territoryLinks.length > 20 && <p>Показано 20 из {territoryLinks.length}; остальные доступны на карте.</p>}</section>}<LineageInspector nodes={graph.nodes} edges={selectedEdges} assetId={active.id} focused description={nodeDescription(active)} showCard={false} showAtlas={false} showConnections={active.asset_type !== 'SCHEMA'} onFocusNode={id => select(id, true)}/></aside>}
        {active && !inspectorOpen && <button className="lm-button la-show-inspector" onClick={() => setInspectorOpen(true)}>Свойства объекта</button>}
      </div>
      <footer className="lm-footer"><span>Территории — принадлежность объектов. Стрелки — зависимости данных. При увеличении раскрываются области, объекты и точные связи.</span></footer>
    </>}
  </main>;
};
export default LineagePanoramaPage;
