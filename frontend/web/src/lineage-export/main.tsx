import { exportEntryPlan } from '@modules/catalog/lineageExport';
import { lineagePaths } from '@modules/catalog/lineagePaths';
import { ExportPanoramaContext, LineageSnapshotContext, type LineageExportPayload } from '@modules/catalog/lineageSnapshot';
import {
  LineageExplorerScreen,
  LineageOverviewScreen,
  LineageUniverseScreen,
} from '@modules/catalog/pages/LineageScreens';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ConfigProvider } from 'antd';
import ruRU from 'antd/locale/ru_RU';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Navigate, Route, Routes, useParams } from 'react-router-dom';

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

const ExportObjectRedirect = () => {
  const { assetId = '' } = useParams<{ assetId: string }>();
  return <Navigate to={`/lineage/${assetId}`} replace />;
};

const LegacyPanoramaRedirect = () => {
  const { assetId } = useParams<{ assetId: string }>();
  return <Navigate to={assetId ? lineagePaths.panorama(assetId) : lineagePaths.overview} replace />;
};

const payload = window.__LINEAGE_EXPORT__;

if (!isPayload(payload)) {
  showMessage('Нет данных о связях объектов.');
} else {
  document.title = 'Происхождение данных';
  const opened = exportEntryPlan(payload.nodes, payload.edges, window.location.search, window.location.hash);
  const panoramaMembers = opened.panoramaMemberIds ? new Set(opened.panoramaMemberIds) : null;
  createRoot(document.getElementById('root')!).render(
    <QueryClientProvider client={queryClient}>
      <LineageSnapshotContext.Provider value={payload}>
        <ExportPanoramaContext.Provider value={panoramaMembers}>
          <ConfigProvider locale={ruRU}>
            <MemoryRouter initialEntries={[opened.path]}>
              {opened.missing.length ? (
                <p className="lineage-export-miss" role="alert">
                  В файле нет {opened.missing.length === 1 ? 'объекта' : 'объектов'} «{opened.missing.join('», «')}».
                </p>
              ) : null}
              <Routes>
                <Route path="/lineage" element={<LineageOverviewScreen />} />
                <Route path="/lineage/explorer" element={<LineageExplorerScreen />} />
                <Route path="/lineage/panorama/:assetId" element={<LineageUniverseScreen />} />
                <Route path="/lineage/universe" element={<Navigate to="/lineage" replace />} />
                <Route path="/lineage/universe/:assetId" element={<LegacyPanoramaRedirect />} />
                <Route path="/lineage/:assetId" element={<LineageExplorerScreen />} />
                <Route path="/objects/:assetId" element={<ExportObjectRedirect />} />
              </Routes>
            </MemoryRouter>
          </ConfigProvider>
        </ExportPanoramaContext.Provider>
      </LineageSnapshotContext.Provider>
    </QueryClientProvider>,
  );
}
