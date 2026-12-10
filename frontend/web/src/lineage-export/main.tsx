import { ThemeModeProvider } from '@asset-management/app-shell/theme';
import type { LineageExportPayload } from '@modules/catalog/lineageSnapshot';
import { ExportPanoramaContext, LineageSnapshotContext } from '@modules/catalog/lineageSnapshot';
import { ASSET_TYPE_LABELS } from '@modules/catalog/assetTypes';
import { exportOpenPlan, schemaCatalog, type SchemaCatalogGroup } from '@modules/catalog/lineageExport';
import LineageGraph from '@modules/catalog/components/LineageGraph';
import { inspectorConnections } from '@modules/catalog/components/lineageInspector';
import UnresolvedTargetsAlert from '@modules/catalog/components/UnresolvedTargetsAlert';
import LineageUniversePage from '@modules/catalog/pages/LineageUniversePage';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ArrowLeftOutlined } from '@ant-design/icons';
import { Button, ConfigProvider, Input, Tree, Typography } from 'antd';
import type { DataNode } from 'antd/es/tree';
import ruRU from 'antd/locale/ru_RU';
import { useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useNavigate, useParams, useSearchParams } from 'react-router-dom';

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

type ExportView = 'list' | 'map';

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
          Схема раскрывается. «Панорама» открывает её поток. Таблица или представление открывает связи.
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

const ExportLineageScreen = () => {
  const snapshot = useMemo(() => window.__LINEAGE_EXPORT__, []);
  const { assetId } = useParams<{ assetId?: string }>();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [activeFocusId, setActiveFocusId] = useState<string | null>(assetId ?? null);
  const [focusRequest, setFocusRequest] = useState<{ id: string; seq: number } | null>(
    assetId ? { id: assetId, seq: 0 } : null,
  );
  if (!isPayload(snapshot)) {
    return null;
  }
  const selectedId = assetId ?? undefined;
  const view: ExportView = searchParams.get('view') === 'map' ? 'map' : 'list';
  const activeId = activeFocusId ?? selectedId;
  const openAsset = (id: string) => {
    setActiveFocusId(id);
    setFocusRequest((current) => ({ id, seq: (current?.seq ?? 0) + 1 }));
    navigate(`/lineage/${id}?view=${view}`);
  };
  if (!selectedId) {
    return (
      <ExportSchemaTree
        onOpenAsset={openAsset}
        onOpenSchema={(id) => navigate(`/lineage/universe/${id}`)}
      />
    );
  }
  return (
    <div className="lineage-page" style={{ height: '100%' }}>
      {snapshot.unresolved_targets.length ? (
        <UnresolvedTargetsAlert key={selectedId} targets={snapshot.unresolved_targets} />
      ) : null}
      <div className="lineage-export-body">
        <ExportSchemaTree
          embedded
          selectedId={activeId}
          onOpenAsset={openAsset}
          onOpenSchema={(id) => navigate(`/lineage/universe/${id}`)}
        />
        <div className="lineage-export-graph">
          <LineageGraph
            nodes={snapshot.nodes}
            edges={snapshot.edges}
            selectedAssetId={selectedId}
            requestedFocus={focusRequest}
            onFocusChange={(id) => {
              if (id) setActiveFocusId(id);
            }}
            fillHeight
            showMap={false}
          />
        </div>
      </div>
    </div>
  );
};

const ExportObjectPage = () => {
  const snapshot = useMemo(() => window.__LINEAGE_EXPORT__, []);
  const { assetId = '' } = useParams<{ assetId: string }>();
  const navigate = useNavigate();
  if (!isPayload(snapshot)) {
    return null;
  }
  const node = snapshot.nodes.find((item) => item.id === assetId);
  const connections = inspectorConnections(assetId, snapshot.nodes, snapshot.edges);
  return (
    <div className="lineage-export-object">
      <div className="lineage-export-object__nav">
        <Button type="text" icon={<ArrowLeftOutlined />} onClick={() => navigate('/lineage')}>
          К дереву схем
        </Button>
      </div>
      {node ? (
        <>
          <Typography.Title level={2}>{node.display_name}</Typography.Title>
          <Typography.Paragraph type="secondary">
            {ASSET_TYPE_LABELS[node.asset_type] ?? node.asset_type}
          </Typography.Paragraph>
          <Typography.Paragraph copyable>{node.qualified_name}</Typography.Paragraph>
          {node.database || node.schema_name ? (
            <Typography.Paragraph>
              {[node.database, node.schema_name].filter(Boolean).join('.')}
            </Typography.Paragraph>
          ) : null}
          {node.unresolved ? (
            <Typography.Text type="danger">Объект не найден в каталоге</Typography.Text>
          ) : null}
          {(['incoming', 'outgoing'] as const).map((direction) => (
            <section key={direction}>
              <Typography.Title level={5}>
                {direction === 'incoming' ? 'Данные поступают от' : 'Данные передаются в'}
                {' · '}
                {connections[direction].length}
              </Typography.Title>
              <ul>
                {connections[direction].map(({ node: neighbour }) => (
                  <li key={neighbour.id} className="lineage-export-catalog__row">
                    <Button
                      type="link"
                      disabled={neighbour.unresolved}
                      style={{ padding: 0, height: 'auto' }}
                      onClick={() => navigate(`/lineage/${neighbour.id}`)}
                    >
                      {neighbour.display_name}
                    </Button>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </>
      ) : (
        <Typography.Paragraph>Этого объекта нет в скачанном фрагменте.</Typography.Paragraph>
      )}
    </div>
  );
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
                <Route path="/lineage" element={<ExportLineageScreen />} />
                <Route path="/lineage/universe" element={<ExportUniverseFrame />} />
                <Route path="/lineage/universe/:assetId" element={<ExportUniverseFrame />} />
                <Route path="/lineage/:assetId" element={<ExportLineageScreen />} />
                <Route path="/objects/:assetId" element={<ExportObjectPage />} />
              </Routes>
            </MemoryRouter>
          </ConfigProvider>
        </ThemeModeProvider>
        </ExportPanoramaContext.Provider>
      </LineageSnapshotContext.Provider>
    </QueryClientProvider>,
  );
}
