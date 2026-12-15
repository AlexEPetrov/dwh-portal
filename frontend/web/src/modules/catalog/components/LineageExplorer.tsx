import { DownloadOutlined } from '@ant-design/icons';
import { getAssetLineage } from '@shared/api/generated';
import { Alert, Button, Empty, Spin } from 'antd';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { assetContext, catalogWithSchemas, resolveAtlasAsset } from '../lineageAtlasModel';
import {
  businessLineageExport,
  downloadLineageExport,
  mergeLineageGraphs,
  nodeDescription,
} from '../lineageExport';
import { LineageSnapshotContext, type LineageExportPayload } from '../lineageSnapshot';
import { useCatalogPanorama, useCatalogSchemaPanorama } from '../queries';
import LineageInspector from './LineageInspector';
import LineageSchemaTree, { type LineageSchemaTreeHandle } from './LineageSchemaTree';
import LineageViewSwitch, { atlasHref } from './LineageViewSwitch';
import SteelLineageGraph, { type SteelLineageGraphHandle } from './SteelLineageGraph';
import UnresolvedTargetsAlert from './UnresolvedTargetsAlert';
import './lineageExplorer.css';

const RELATION_TYPES = new Set(['TABLE', 'VIEW', 'MATERIALIZED_VIEW']);

/**
 * Explorer: the tree of data sources and of schemas with their tables, the description
 * of the chosen object and the dependency graph around it.
 */
const LineageExplorer = () => {
  const { assetId } = useParams<{ assetId?: string }>();
  const navigate = useNavigate();
  const exportSnapshot = useContext(LineageSnapshotContext);
  const query = useCatalogPanorama();
  const schema = useCatalogSchemaPanorama();
  const [params, setParams] = useSearchParams();
  const requestedId = params.get('focus') ?? assetId;
  const rawNodes = query.data?.nodes, rawEdges = query.data?.edges, schemaNodes = schema.data?.nodes;
  const graph = useMemo(() => rawNodes && rawEdges ? catalogWithSchemas(rawNodes, rawEdges, schemaNodes ?? []) : undefined, [rawNodes, rawEdges, schemaNodes]);
  const data = query.data && graph ? { ...query.data, ...graph } : undefined;
  const inspected = useMemo(() => resolveAtlasAsset(graph?.nodes??[],requestedId,resolveAtlasAsset(schemaNodes??[],requestedId)),[graph,requestedId,schemaNodes]);
  const context = params.get('from')==='sources'||assetContext(inspected)==='sources'?'sources':'schema';
  const body = useRef<HTMLDivElement>(null);
  const treeRef = useRef<LineageSchemaTreeHandle>(null);
  const graphRef = useRef<SteelLineageGraphHandle>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  const selectedId = inspected?.id;
  // Keep the same pathname and mounted tree during selection. Legacy deep links
  // still work; focus overrides the original route id without remounting it.
  const openAsset = useCallback((id: string) => {
    if (id === selectedId) return;
    setParams(previous => {
      const next = new URLSearchParams(previous);
      next.set('focus', id);
      if (context === 'sources') next.set('from', 'sources');
      else next.delete('from');
      return next;
    }, { preventScrollReset: true });
  }, [setParams, selectedId, context]);
  const openSchema = useCallback((id: string) => navigate(atlasHref(id,context)), [navigate,context]);
  const setWide = useCallback((wide: boolean) => body.current?.classList.toggle('sg-wide', wide), []);
  const showInTree = useCallback(() => {
    graphRef.current?.collapse();
    body.current?.classList.remove('sg-wide');
    treeRef.current?.showSelection();
  }, []);
  useEffect(() => () => body.current?.classList.remove('sg-wide'), []);

  if (query.isPending || schema.isPending) {
    return (
      <div className="lineage-export-explorer">
        <div className="lineage-universe-state"><Spin size="large" /></div>
      </div>
    );
  }
  if (query.isError || !data) {
    return (
      <div className="lineage-export-explorer">
        <Alert type="error" showIcon message="Не удалось загрузить связи данных" description={query.error?.message} />
      </div>
    );
  }

  const download = async () => {
    setExporting(true);
    setExportError(null);
    try {
      const loaded = selectedId && inspected?.asset_type !== 'SCHEMA' ? [await getAssetLineage({ assetId: selectedId })] : [data];
      const merged = mergeLineageGraphs(loaded);
      // Keep source/process/storage evidence when exporting the whole graph or a
      // non-relation root. A relation-only export keeps its existing business view.
      const graph = inspected && RELATION_TYPES.has(inspected.asset_type)
        ? businessLineageExport(merged.nodes, merged.edges, merged.unresolved_targets)
        : merged;
      const payload: LineageExportPayload = {
        title: inspected?.display_name || inspected?.qualified_name || 'Происхождение данных',
        asset_id: selectedId ?? null,
        nodes: graph.nodes,
        edges: graph.edges,
        unresolved_targets: graph.unresolved_targets,
        collector_freshness: data.collector_freshness,
      };
      await downloadLineageExport(payload);
    } catch (error: unknown) {
      setExportError(error instanceof Error ? error.message : 'Не удалось скачать HTML-граф');
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="lineage-export-explorer">
      <header className="lineage-export-explorer__bar lineage-screen-header">
        <div className="lineage-screen-brand">
          <strong>Происхождение данных</strong>
          <span aria-hidden="true">/</span>
          <h1>Проводник</h1>
        </div>
        <div className="sg-route-actions">
          {!exportSnapshot ? (
            <Button size="middle" icon={<DownloadOutlined />} loading={exporting} onClick={() => void download()}>
              Скачать HTML-граф
            </Button>
          ) : null}
          <LineageViewSwitch view="explorer" assetId={selectedId} context={context} />
        </div>
      </header>
      {exportError ? <Alert type="error" showIcon message="Не удалось скачать HTML-граф" description={exportError} /> : null}
      {data.unresolved_targets.length ? (
        <UnresolvedTargetsAlert targets={data.unresolved_targets} />
      ) : null}
      <div className="lineage-export-body" ref={body}>
        <LineageSchemaTree
          ref={treeRef}
          embedded
          nodes={data.nodes}
          edges={data.edges}
          selectedId={selectedId}
          onOpenAsset={openAsset}
          onOpenSchema={openSchema}
        />
        <div className="lineage-export-inspector">
          {selectedId && <Link className="la-explorer-link" to={atlasHref(selectedId,context)}>Показать на Атласе ↗</Link>}
          <LineageInspector
            nodes={data.nodes}
            edges={data.edges}
            assetId={selectedId}
            focused={Boolean(selectedId)}
            description={nodeDescription(inspected)}
            showCard={false}
            showAtlas={false}
            showConnections={inspected?.asset_type !== 'SCHEMA'}
            onFocusNode={openAsset}
          />
        </div>
        <div className="lineage-export-graph">
          <div className="modern-graph-head">
            <div>
              <div className="modern-eyebrow">Связи данных</div>
              <strong>{selectedId ? inspected?.display_name ?? 'Граф связей' : 'Граф связей'}</strong>
            </div>
            {selectedId ? (
              <div className="modern-graph-actions">
                <button type="button" className="modern-show-in-tree" onClick={showInTree}>Показать в дереве</button>
                <span className="modern-count">Известные зависимости</span>
              </div>
            ) : null}
          </div>
          {inspected?.asset_type === 'SCHEMA' ? (
            <div className="modern-empty"><Empty description="Выберите объект схемы в дереве для просмотра его зависимостей." /><Link to={atlasHref(selectedId,context)}>Показать потоки схемы на Атласе ↗</Link></div>
          ) : selectedId ? (
            <div className="lineage-map-pane is-fill">
              <SteelLineageGraph
                ref={graphRef}
                nodes={data.nodes}
                edges={data.edges}
                selectedAssetId={selectedId}
                onFocusNode={openAsset}
                onWideChange={setWide}
              />
            </div>
          ) : (
            <div className="modern-empty">
              <Empty description="Выберите источник, таблицу или представление в каталоге слева." />
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default LineageExplorer;
