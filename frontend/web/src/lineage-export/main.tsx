import { ThemeModeProvider } from '@asset-management/app-shell/theme';
import type { LineageExportPayload } from '@modules/catalog/lineageSnapshot';
import { ExportPanoramaContext, LineageSnapshotContext } from '@modules/catalog/lineageSnapshot';
import { connectedLineage, exportOpenPlan, nodeDescription, schemaCatalog, schemaUniverseFocus, type SchemaCatalogGroup } from '@modules/catalog/lineageExport';
import LineageInspector from '@modules/catalog/components/LineageInspector';
import LineageMapView from '@modules/catalog/components/LineageMapView';
import UnresolvedTargetsAlert from '@modules/catalog/components/UnresolvedTargetsAlert';
import LineageUniversePage from '@modules/catalog/pages/LineageUniversePage';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Button, ConfigProvider, Empty, Input, Tree, Typography } from 'antd';
import type { DataNode } from 'antd/es/tree';
import ruRU from 'antd/locale/ru_RU';
import { useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Navigate, Route, Routes, useNavigate, useParams } from 'react-router-dom';

declare global {
  interface Window {
    __LINEAGE_EXPORT__?: LineageExportPayload | string;
  }
}

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});

const isPayload = (value: Window['__LINEAGE_EXPORT__']): value is LineageExportPayload =>
  Boolean(value) && typeof value === 'object' && Array.isArray(value.nodes) && Array.isArray(value.edges);

const showMessage = (text: string) => {
  const root = document.getElementById('root');
  if (!root) return;
  const message = document.createElement('p');
  message.setAttribute('role', 'alert');
  message.textContent = text;
  root.replaceChildren(message);
};

const schemaNodeId = (group: SchemaCatalogGroup) =>
  group.key ? `schema:${group.key}` : 'schema:unspecified';

const treeSection = (
  key: string,
  title: string,
  nodes: SchemaCatalogGroup['tables'],
): DataNode | null => {
  if (!nodes.length) return null;
  return {
    key,
    selectable: false,
    title: `${title} · ${nodes.length}`,
    children: nodes.map((node) => ({
      key: node.id,
      isLeaf: true,
      title: node.display_name,
    })),
  };
};

const ExportSchemaTree = ({
  selectedId,
  embedded,
  onOpenAsset,
  onOpenSchema,
}: {
  selectedId?: string;
  embedded?: boolean;
  onOpenAsset: (assetId: string) => void;
  onOpenSchema: (schemaId: string) => void;
}) => {
  const snapshot = useMemo(() => window.__LINEAGE_EXPORT__, []);
  const [query, setQuery] = useState('');
  if (!isPayload(snapshot)) return null;
  const needle = query.trim().toLocaleLowerCase('ru-RU');
  const groups = schemaCatalog(snapshot.nodes);
  const treeData: DataNode[] = groups.flatMap((group) => {
    const schemaHit = !needle || group.label.toLocaleLowerCase('ru-RU').includes(needle);
    const keep = (nodes: SchemaCatalogGroup['tables']) =>
      nodes.filter((node) => schemaHit || node.display_name.toLocaleLowerCase('ru-RU').includes(needle));
    const tables = keep(group.tables);
    const views = keep(group.views);
    const materialized = keep(group.materializedViews);
    if (!tables.length && !views.length && !materialized.length) return [];
    const schemaId = schemaNodeId(group);
    const children = [
      treeSection(`${schemaId}:tables`, 'Таблицы', tables),
      treeSection(`${schemaId}:views`, 'Представления', views),
      treeSection(`${schemaId}:materialized`, 'Материализованные представления', materialized),
    ].filter((node): node is DataNode => Boolean(node));
    return [{
      key: schemaId,
      selectable: false,
      title: (
        <span className="lineage-export-tree__row">
          <span>{group.label}</span>
          <button
            type="button"
            className="lineage-export-tree__open"
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onOpenSchema(schemaId);
            }}
          >
            Панорама
          </button>
        </span>
      ),
      children,
    }];
  });
  return (
    <aside className={embedded ? 'lineage-export-tree lineage-export-tree--embedded' : 'lineage-export-tree-page'} aria-label="Дерево схем и таблиц">
      <div className="lineage-export-tree-page__head">
        <Typography.Title level={embedded ? 5 : 3} style={{ marginTop: 0, marginBottom: 4 }}>
          Схемы и таблицы
        </Typography.Title>
        <Typography.Paragraph type="secondary" style={{ marginTop: 0 }}>
          «Панорама» открывает поток схемы. Таблица или представление открывает инспектор и граф его связей.
        </Typography.Paragraph>
        <Input
          allowClear
          placeholder="Поиск схемы, таблицы или представления"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      <div className="lineage-export-tree-scroll">
        {treeData.length ? (
          <Tree
            key={needle}
            showLine
            defaultExpandAll
            selectedKeys={selectedId ? [selectedId] : []}
            treeData={treeData}
            onSelect={(keys) => {
              const id = String(keys[0] ?? '');
              if (id && !id.startsWith('schema:')) onOpenAsset(id);
            }}
          />
        ) : (
          <Typography.Paragraph type="secondary">Ничего не найдено.</Typography.Paragraph>
        )}
      </div>
    </aside>
  );
};

const ExportExplorer = () => {
  const snapshot = useMemo(() => window.__LINEAGE_EXPORT__, []);
  const { assetId } = useParams<{ assetId?: string }>();
  const navigate = useNavigate();
  if (!isPayload(snapshot)) return null;
  const selectedId = assetId && snapshot.nodes.some((node) => node.id === assetId) ? assetId : undefined;
  const openAsset = (id: string) => navigate(`/lineage/${id}`);
  const openPanorama = () => {
    const schemaId = selectedId
      ? schemaUniverseFocus(snapshot.nodes, snapshot.edges, selectedId) ?? selectedId
      : null;
    navigate(schemaId ? `/lineage/universe/${schemaId}` : '/lineage/universe');
  };
  const graph = connectedLineage(snapshot.nodes, snapshot.edges, selectedId ?? null);
  const inspected = snapshot.nodes.find((node) => node.id === selectedId);
  return (
    <div className="lineage-export-explorer">
      <header className="lineage-export-explorer__bar">
        <Typography.Text strong>Проводник</Typography.Text>
        <Button size="small" onClick={openPanorama}>Панорама</Button>
      </header>
      {snapshot.unresolved_targets.length ? (
        <UnresolvedTargetsAlert key={selectedId ?? 'explorer'} targets={snapshot.unresolved_targets} />
      ) : null}
      <div className="lineage-export-body">
        <ExportSchemaTree
          embedded
          selectedId={selectedId}
          onOpenAsset={openAsset}
          onOpenSchema={(id) => navigate(`/lineage/universe/${id}`)}
        />
        <div className="lineage-export-inspector">
          <LineageInspector
            nodes={snapshot.nodes}
            edges={snapshot.edges}
            assetId={selectedId}
            focused={Boolean(selectedId)}
            description={nodeDescription(inspected)}
            showCard={false}
            onFocusNode={openAsset}
          />
        </div>
        <div className="lineage-export-graph">
          {selectedId ? (
            <div className="lineage-map-pane is-fill">
              <LineageMapView
                nodes={graph.nodes}
                edges={graph.edges}
                selectedAssetId={selectedId}
                inspectorAssetId={selectedId}
                focusId={selectedId}
                onFocusNode={openAsset}
              />
            </div>
          ) : (
            <Empty description="Выберите таблицу или представление. Граф покажет только связанные с ним объекты." />
          )}
        </div>
      </div>
    </div>
  );
};

const ExportObjectRedirect = () => {
  const { assetId = '' } = useParams<{ assetId: string }>();
  return <Navigate to={`/lineage/${assetId}`} replace />;
};

const ExportUniverseFrame = () => (
  <div className="lineage-export-universe">
    <LineageUniversePage />
  </div>
);

const payload = window.__LINEAGE_EXPORT__;

if (!isPayload(payload)) {
  showMessage('В этом файле нет данных lineage.');
} else {
  document.title = payload.title || 'Lineage';
  const opened = exportOpenPlan(payload.nodes, payload.edges, window.location.search, window.location.hash);
  const panoramaMembers = opened.panoramaMemberIds ? new Set(opened.panoramaMemberIds) : null;
  createRoot(document.getElementById('root')!).render(
    <QueryClientProvider client={queryClient}>
      <LineageSnapshotContext.Provider value={payload}>
        <ExportPanoramaContext.Provider value={panoramaMembers}>
        <ThemeModeProvider>
          <ConfigProvider locale={ruRU}>
            <MemoryRouter initialEntries={[opened.path]}>
              {opened.missing.length ? (
                <p className="lineage-export-miss" role="alert">
                  В файле нет {opened.missing.length === 1 ? 'объекта' : 'объектов'} «{opened.missing.join('», «')}».
                </p>
              ) : null}
              <Routes>
                <Route path="/lineage" element={<ExportExplorer />} />
                <Route path="/lineage/universe" element={<ExportUniverseFrame />} />
                <Route path="/lineage/universe/:assetId" element={<ExportUniverseFrame />} />
                <Route path="/lineage/:assetId" element={<ExportExplorer />} />
                <Route path="/objects/:assetId" element={<ExportObjectRedirect />} />
              </Routes>
            </MemoryRouter>
          </ConfigProvider>
        </ThemeModeProvider>
        </ExportPanoramaContext.Provider>
      </LineageSnapshotContext.Provider>
    </QueryClientProvider>,
  );
}
