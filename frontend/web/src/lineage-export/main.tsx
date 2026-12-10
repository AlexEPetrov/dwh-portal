import { ThemeModeProvider } from '@asset-management/app-shell/theme';
import type { LineageExportPayload } from '@modules/catalog/lineageSnapshot';
import { LineageSnapshotContext } from '@modules/catalog/lineageSnapshot';
import { ASSET_TYPE_LABELS } from '@modules/catalog/assetTypes';
import { schemaCatalog, type SchemaCatalogGroup } from '@modules/catalog/lineageExport';
import LineageGraph from '@modules/catalog/components/LineageGraph';
import { inspectorConnections } from '@modules/catalog/components/lineageInspector';
import UnresolvedTargetsAlert from '@modules/catalog/components/UnresolvedTargetsAlert';
import LineageUniversePage from '@modules/catalog/pages/LineageUniversePage';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ArrowLeftOutlined, ExperimentOutlined } from '@ant-design/icons';
import { Button, ConfigProvider, Typography } from 'antd';
import ruRU from 'antd/locale/ru_RU';
import { useEffect, useMemo, useState } from 'react';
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

const CatalogSection = ({
  title,
  nodes,
  activeId,
  onOpen,
}: {
  title: string;
  nodes: SchemaCatalogGroup['tables'];
  activeId?: string;
  onOpen: (assetId: string, view?: ExportView) => void;
}) => {
  if (!nodes.length) return null;
  return (
    <section>
      <Typography.Text type="secondary">{title} · {nodes.length}</Typography.Text>
      <ul className="lineage-export-catalog__list">
        {nodes.map((node) => {
          const current = node.id === activeId;
          return (
            <li
              key={node.id}
              data-export-asset={node.id}
              className={current ? 'lineage-export-catalog__row is-current' : 'lineage-export-catalog__row'}
            >
              <button type="button" className="lineage-export-catalog__name" onClick={() => onOpen(node.id)}>
                {node.display_name}
              </button>
              <div className="lineage-export-catalog__actions">
                <button type="button" className="lineage-export-catalog__jump" onClick={() => onOpen(node.id, 'list')}>
                  Связи
                </button>
                <button type="button" className="lineage-export-catalog__jump" onClick={() => onOpen(node.id, 'map')}>
                  Граф
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
};

const ExportSchemaCatalog = ({
  activeId,
  onOpen,
  onOpenSchema,
}: {
  activeId?: string;
  onOpen: (assetId: string, view?: ExportView) => void;
  onOpenSchema: (schemaId: string) => void;
}) => {
  const snapshot = useMemo(() => window.__LINEAGE_EXPORT__, []);
  useEffect(() => {
    if (!activeId) return;
    const row = document.querySelector<HTMLElement>(`[data-export-asset="${CSS.escape(activeId)}"]`);
    const catalog = row?.closest<HTMLElement>('.lineage-export-catalog');
    if (!row || !catalog) return;
    const rowRect = row.getBoundingClientRect();
    const box = catalog.getBoundingClientRect();
    if (rowRect.top < box.top) catalog.scrollTop -= box.top - rowRect.top;
    else if (rowRect.bottom > box.bottom) catalog.scrollTop += rowRect.bottom - box.bottom;
  }, [activeId]);
  if (!isPayload(snapshot)) return null;
  const groups = schemaCatalog(snapshot.nodes);
  const named = groups.filter((group) => group.key).length;
  return (
    <aside className="lineage-export-catalog" aria-label="Схемы, таблицы и представления">
      <Typography.Title level={5} style={{ marginTop: 0 }}>Схемы · {named}</Typography.Title>
      <Typography.Paragraph type="secondary" style={{ marginTop: 0 }}>
        Имя открывает объект в текущем виде. «Связи» и «Граф» переключают вид и оставляют его выбранным.
      </Typography.Paragraph>
      {groups.length ? groups.map((group) => (
        <div key={group.key || 'unspecified'} className="lineage-export-catalog__schema">
          <button
            type="button"
            className="lineage-export-catalog__schema-open"
            onClick={() => onOpenSchema(group.key ? `schema:${group.key}` : 'schema:unspecified')}
          >
            {group.label}
          </button>
          <CatalogSection title="Таблицы" nodes={group.tables} activeId={activeId} onOpen={onOpen} />
          <CatalogSection title="Представления" nodes={group.views} activeId={activeId} onOpen={onOpen} />
          <CatalogSection title="Материализованные представления" nodes={group.materializedViews} activeId={activeId} onOpen={onOpen} />
        </div>
      )) : (
        <Typography.Paragraph type="secondary">В этом фрагменте нет таблиц и представлений.</Typography.Paragraph>
      )}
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
  const selectedId = assetId ?? snapshot.asset_id ?? undefined;
  const view: ExportView = searchParams.get('view') === 'list' ? 'list' : 'map';
  const activeId = activeFocusId ?? selectedId;
  const openIn = (id: string, nextView: ExportView = view) => {
    setActiveFocusId(id);
    setFocusRequest((current) => ({ id, seq: (current?.seq ?? 0) + 1 }));
    navigate(`/lineage/${id}?view=${nextView}`);
  };
  return (
    <div className="lineage-page" style={{ height: '100%' }}>
      <header className="lineage-page__header">
        <Typography.Title level={2} style={{ margin: 0 }}>{snapshot.title}</Typography.Title>
        <Typography.Text type="secondary">
          Схемы, таблицы и представления. Переходы остаются внутри этого файла.
        </Typography.Text>
      </header>
      <div className="lineage-page__toolbar">
        <Button
          type="text"
          icon={<ExperimentOutlined />}
          onClick={() => navigate(activeId ? `/lineage/universe/${activeId}` : '/lineage/universe')}
        >
          Открыть в Universe
        </Button>
      </div>
      {selectedId && snapshot.unresolved_targets.length ? (
        <UnresolvedTargetsAlert key={selectedId} targets={snapshot.unresolved_targets} />
      ) : null}
      <div className="lineage-export-body">
      <ExportSchemaCatalog
        activeId={activeId}
        onOpen={openIn}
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
          syncViewInUrl
          rootsOverview={!selectedId}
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
        <Button type="text" icon={<ArrowLeftOutlined />} onClick={() => navigate(`/lineage/${assetId}?view=list`)}>
          К связям
        </Button>
        <Button type="text" onClick={() => navigate(`/lineage/${assetId}?view=map`)}>
          К графу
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
                      onClick={() => navigate(`/lineage/${neighbour.id}?view=map`)}
                    >
                      {neighbour.display_name}
                    </Button>
                    <button
                      type="button"
                      className="lineage-export-catalog__jump"
                      disabled={neighbour.unresolved}
                      onClick={() => navigate(`/lineage/${neighbour.id}?view=list`)}
                    >
                      Связи
                    </button>
                    <button
                      type="button"
                      className="lineage-export-catalog__jump"
                      disabled={neighbour.unresolved}
                      onClick={() => navigate(`/lineage/${neighbour.id}?view=map`)}
                    >
                      Граф
                    </button>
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

const ExportUniverseFrame = () => {
  const { assetId } = useParams<{ assetId?: string }>();
  const navigate = useNavigate();
  return (
    <div className="lineage-export-universe">
      {assetId ? (
        <div className="lineage-export-universe__jumps">
          <button type="button" onClick={() => navigate(`/lineage/${assetId}?view=list`)}>К связям</button>
          <button type="button" onClick={() => navigate(`/lineage/${assetId}?view=map`)}>К графу</button>
        </div>
      ) : (
        <div className="lineage-export-universe__jumps">
          <button type="button" onClick={() => navigate('/lineage?view=list')}>К списку схем</button>
        </div>
      )}
      <LineageUniversePage />
    </div>
  );
};

const payload = window.__LINEAGE_EXPORT__;

if (!isPayload(payload)) {
  showMessage('В этом файле нет данных lineage.');
} else {
  document.title = payload.title || 'Lineage';
  const initial = '/lineage/universe';
  createRoot(document.getElementById('root')!).render(
    <QueryClientProvider client={queryClient}>
      <LineageSnapshotContext.Provider value={payload}>
        <ThemeModeProvider>
          <ConfigProvider locale={ruRU}>
            <MemoryRouter initialEntries={[initial]}>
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
      </LineageSnapshotContext.Provider>
    </QueryClientProvider>,
  );
}
