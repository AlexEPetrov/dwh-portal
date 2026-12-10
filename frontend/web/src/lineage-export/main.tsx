import { ThemeModeProvider } from '@asset-management/app-shell/theme';
import type { LineageExportPayload } from '@modules/catalog/lineageSnapshot';
import { LineageSnapshotContext } from '@modules/catalog/lineageSnapshot';
import { ASSET_TYPE_LABELS } from '@modules/catalog/assetTypes';
import LineageGraph from '@modules/catalog/components/LineageGraph';
import { inspectorConnections } from '@modules/catalog/components/lineageInspector';
import UnresolvedTargetsAlert from '@modules/catalog/components/UnresolvedTargetsAlert';
import LineageUniversePage from '@modules/catalog/pages/LineageUniversePage';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ArrowLeftOutlined, ExperimentOutlined } from '@ant-design/icons';
import { Button, ConfigProvider, Typography } from 'antd';
import ruRU from 'antd/locale/ru_RU';
import { useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useNavigate, useParams } from 'react-router-dom';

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

const ExportLineageScreen = () => {
  const snapshot = useMemo(() => window.__LINEAGE_EXPORT__, []);
  const { assetId } = useParams<{ assetId?: string }>();
  const navigate = useNavigate();
  if (!isPayload(snapshot)) {
    return null;
  }
  const selectedId = assetId ?? snapshot.asset_id ?? undefined;
  return (
    <div className="lineage-page" style={{ height: '100%' }}>
      <header className="lineage-page__header">
        <Typography.Title level={2} style={{ margin: 0 }}>{snapshot.title}</Typography.Title>
        <Typography.Text type="secondary">
          Фрагмент lineage без процессов и мест хранения. Переходы остаются внутри этого файла.
        </Typography.Text>
      </header>
      <div className="lineage-page__toolbar">
        <Button
          type="text"
          icon={<ExperimentOutlined />}
          onClick={() => navigate(selectedId ? `/lineage/universe/${selectedId}` : '/lineage/universe')}
        >
          Открыть в Universe
        </Button>
      </div>
      {selectedId && snapshot.unresolved_targets.length ? (
        <UnresolvedTargetsAlert key={selectedId} targets={snapshot.unresolved_targets} />
      ) : null}
      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        <LineageGraph
          key={selectedId ?? 'roots'}
          nodes={snapshot.nodes}
          edges={snapshot.edges}
          selectedAssetId={selectedId}
          fillHeight
          syncViewInUrl
          rootsOverview={!selectedId}
        />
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
      <Button type="text" icon={<ArrowLeftOutlined />} onClick={() => navigate(`/lineage/${assetId}?view=map`)}>
        К графу
      </Button>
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
                  <li key={neighbour.id}>
                    <Button
                      type="link"
                      disabled={neighbour.unresolved}
                      onClick={() => navigate(`/lineage/${neighbour.id}?view=map`)}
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

const payload = window.__LINEAGE_EXPORT__;

if (!isPayload(payload)) {
  showMessage('В этом файле нет данных lineage.');
} else {
  document.title = payload.title || 'Lineage';
  const initial = payload.asset_id
    ? `/lineage/${payload.asset_id}?view=map`
    : '/lineage?view=map';
  createRoot(document.getElementById('root')!).render(
    <QueryClientProvider client={queryClient}>
      <LineageSnapshotContext.Provider value={payload}>
        <ThemeModeProvider>
          <ConfigProvider locale={ruRU}>
            <MemoryRouter initialEntries={[initial]}>
              <Routes>
                <Route path="/lineage" element={<ExportLineageScreen />} />
                <Route path="/lineage/universe" element={<div className="lineage-export-universe"><LineageUniversePage /></div>} />
                <Route path="/lineage/universe/:assetId" element={<div className="lineage-export-universe"><LineageUniversePage /></div>} />
                <Route path="/lineage/:assetId" element={<ExportLineageScreen />} />
                <Route path="/objects/:assetId" element={<ExportObjectPage />} />
              </Routes>
            </MemoryRouter>
          </ConfigProvider>
        </ThemeModeProvider>
      </LineageSnapshotContext.Provider>
    </QueryClientProvider>,
  );
}
