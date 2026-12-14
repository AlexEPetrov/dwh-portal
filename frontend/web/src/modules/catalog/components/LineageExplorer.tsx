import { DownloadOutlined } from '@ant-design/icons';
import { getAssetLineage } from '@shared/api/generated';
import { Alert, Button, Empty, Spin } from 'antd';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  businessLineageExport,
  downloadLineageExport,
  mergeLineageGraphs,
  nodeDescription,
  relationSchemaId,
} from '../lineageExport';
import { lineagePaths } from '../lineagePaths';
import { LineageSnapshotContext, type LineageExportPayload } from '../lineageSnapshot';
import { useCatalogPanorama } from '../queries';
import LineageInspector from './LineageInspector';
import LineageSchemaTree from './LineageSchemaTree';
import SteelLineageGraph from './SteelLineageGraph';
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
  const data = query.data;
  const body = useRef<HTMLDivElement>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  const selectedId = data && assetId && data.nodes.some((node) => node.id === assetId) ? assetId : undefined;
  const openAsset = useCallback((id: string) => navigate(lineagePaths.explorer(id)), [navigate]);
  const openSchema = useCallback((id: string) => navigate(lineagePaths.panorama(id)), [navigate]);
  const setWide = useCallback((wide: boolean) => body.current?.classList.toggle('sg-wide', wide), []);
  useEffect(() => () => body.current?.classList.remove('sg-wide'), []);

  const inspected = useMemo(() => data?.nodes.find((node) => node.id === selectedId), [data, selectedId]);

  if (query.isPending) {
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

  const openPanorama = () => {
    if (!inspected) return navigate(lineagePaths.overview);
    // A table or view opens its schema; any other object opens its own chain.
    return navigate(lineagePaths.panorama(RELATION_TYPES.has(inspected.asset_type) ? relationSchemaId(inspected) : inspected.id));
  };

  const download = async () => {
    setExporting(true);
    setExportError(null);
    try {
      const loaded = selectedId ? [await getAssetLineage({ assetId: selectedId })] : [data];
      const merged = mergeLineageGraphs(loaded);
      const business = businessLineageExport(merged.nodes, merged.edges, merged.unresolved_targets);
      const payload: LineageExportPayload = {
        title: inspected?.display_name || inspected?.qualified_name || 'Происхождение данных',
        asset_id: selectedId ?? null,
        nodes: business.nodes,
        edges: business.edges,
        unresolved_targets: business.unresolved_targets,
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
      <header className="lineage-export-explorer__bar">
        <div className="modern-brand">
          <span className="modern-mark" aria-hidden />
          <strong>Происхождение данных</strong>
          <span className="modern-separator">/</span>
          <span>Связи объектов</span>
        </div>
        <div className="sg-route-actions">
          <Link className="ds-button" to={lineagePaths.overview}>Общая схема данных</Link>
          {!exportSnapshot ? (
            <Button size="middle" icon={<DownloadOutlined />} loading={exporting} onClick={() => void download()}>
              Скачать HTML-граф
            </Button>
          ) : null}
          <Button size="middle" onClick={openPanorama}>Панорама</Button>
        </div>
      </header>
      {exportError ? <Alert type="error" showIcon message="Не удалось скачать HTML-граф" description={exportError} /> : null}
      {data.unresolved_targets.length ? (
        <UnresolvedTargetsAlert key={selectedId ?? 'explorer'} targets={data.unresolved_targets} />
      ) : null}
      <div className="lineage-export-body" ref={body}>
        <LineageSchemaTree
          embedded
          nodes={data.nodes}
          edges={data.edges}
          selectedId={selectedId}
          onOpenAsset={openAsset}
          onOpenSchema={openSchema}
        />
        <div className="lineage-export-inspector">
          <LineageInspector
            nodes={data.nodes}
            edges={data.edges}
            assetId={selectedId}
            focused={Boolean(selectedId)}
            description={nodeDescription(inspected)}
            showCard={false}
            onFocusNode={openAsset}
          />
        </div>
        <div className="lineage-export-graph">
          <div className="modern-graph-head">
            <div>
              <div className="modern-eyebrow">Связи данных</div>
              <strong>{selectedId ? inspected?.display_name ?? 'Граф связей' : 'Граф связей'}</strong>
            </div>
            {selectedId ? <span className="modern-count">Известные зависимости</span> : null}
          </div>
          {selectedId ? (
            <div className="lineage-map-pane is-fill">
              <SteelLineageGraph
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
