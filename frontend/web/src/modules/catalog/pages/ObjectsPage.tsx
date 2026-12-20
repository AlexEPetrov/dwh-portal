import { DownloadOutlined } from '@ant-design/icons';
import type { AssetListItem, FreshnessItem } from '@shared/api/generated';
import {
  FilterChipGroup,
  FilterClear,
  FilterSep,
  FilterToolbar,
  FreshnessBar,
  formatBytes,
  formatDateTime,
  formatRows,
} from '@shared/ui/portal';
import { Alert, Button, Input, Pagination, Select, Space, Table, Tag, Tooltip, Typography, theme } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { isSourceContextNode } from '../catalogExportScope';
import { exportCatalogGraph } from '../catalogGraphExport';
import { atlasHref, catalogContextFor, explorerHref, registryFocus, rememberRegistryFilters } from '../catalogViewNavigation';
import CatalogViewSwitch, { CatalogViewTitle } from '../components/CatalogViewSwitch';
import { readCatalogFilters, updateCatalogFilters, type CatalogFilters } from '../navigation';
import { useCatalogAsset, useCatalogAssets } from '../queries';
import { loadSchemaExportGraph, type SelectedRelation, type SelectedSchema } from '../schemaHtmlExport';

const TYPE_TOGGLES = [
  { key: 'DATA_SOURCE', label: 'Data source' },
  { key: 'EXTRACTION_SOURCE', label: 'Extraction source' },
  { key: 'PROCESS', label: 'Loader' },
  { key: 'DBT_PROJECT', label: 'Проекты dbt' },
  { key: 'DBT_MODEL', label: 'Модели dbt' },
  { key: 'STORAGE_LOCATION', label: 'Storage location' },
  { key: 'TABLE', label: 'Table' },
  { key: 'VIEW', label: 'View' },
  { key: 'MATERIALIZED_VIEW', label: 'Materialized view' },
  { key: 'DATABASE', label: 'Database' },
  { key: 'SCHEMA', label: 'Schema' },
] as const;

const PAGE_SIZE_OPTIONS = ['10', '25', '50', '100'] as const;

type HtmlPick =
  | ({ kind: 'schema' } & SelectedSchema)
  | ({ kind: 'relation' } & SelectedRelation)
  | { kind: 'source'; node: import('@shared/api/generated').LineageNode };

const htmlPick = (row: AssetListItem): HtmlPick | undefined => {
  if (row.qualified_name.startsWith('unresolved:')) return undefined;
  const database = row.database?.trim() ?? '';
  const schema = row.schema_name?.trim() ?? '';
  const display_name = row.display_name || row.name || row.id;
  if (row.asset_type === 'SCHEMA') {
    return { kind: 'schema', database, schema, display_name };
  }
  if (row.asset_type === 'TABLE' || row.asset_type === 'VIEW' || row.asset_type === 'MATERIALIZED_VIEW') {
    return {
      kind: 'relation',
      id: row.id,
      asset_type: row.asset_type,
      database,
      schema,
      display_name,
      name: row.name,
      qualified_name: row.qualified_name,
      description: row.description,
    };
  }
  if (isSourceContextNode(row)) return { kind: 'source', node: {
    id: row.id, asset_type: row.asset_type, qualified_name: row.qualified_name,
    name: row.name, display_name, database: row.database, schema_name: row.schema_name,
  } };
  return undefined;
};

const htmlPickLabel = (row: AssetListItem) => {
  if (row.asset_type === 'SCHEMA') return `Включить схему в HTML: ${row.display_name}`;
  if (row.asset_type === 'TABLE') return `Включить таблицу в HTML: ${row.display_name}`;
  if (row.asset_type === 'VIEW' || row.asset_type === 'MATERIALIZED_VIEW') {
    return `Включить представление в HTML: ${row.display_name}`;
  }
  return htmlPick(row) ? `Включить объект в HTML: ${row.display_name}` : undefined;
};

type ObjectsGridProps = {
  filters: CatalogFilters;
  exactItem?: AssetListItem;
  exactFreshness?: FreshnessItem[];
  onFreshness: (items: FreshnessItem[]) => void;
};

// Query notifications and pagination only render this subtree, never the search controls.
const ObjectsGrid = memo(({ filters, exactItem, exactFreshness, onFreshness }: ObjectsGridProps) => {
  const navigate = useNavigate();
  const filterKey = JSON.stringify(filters);
  const [pagination, setPagination] = useState({ filterKey, page: 1, pageSize: 25 });
  // A new filter starts at page one immediately, without an obsolete-page request.
  if (pagination.filterKey !== filterKey) {
    setPagination({ ...pagination, filterKey, page: 1 });
  }
  const page = pagination.filterKey === filterKey ? pagination.page : 1;
  const pageSize = pagination.pageSize;
  const tableContainerRef = useRef<HTMLDivElement>(null);
  const [tableBodyHeight, setTableBodyHeight] = useState(1);
  const assetsQuery = useCatalogAssets({
    ...filters,
    status: filters.status ?? 'active',
    page,
    pageSize,
    q: filters.q || undefined,
  }, !exactItem);

  const items = exactItem ? [exactItem] : assetsQuery.data?.items ?? [];
  const total = exactItem ? 1 : assetsQuery.data?.total ?? 0;
  const freshness = exactItem ? exactFreshness : assetsQuery.data?.collector_freshness;
  const loading = !exactItem && (assetsQuery.isPending || assetsQuery.isFetching);
  const failed = !exactItem && assetsQuery.isError;
  const [selected, setSelected] = useState<Map<string, HtmlPick>>(new Map());
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  useEffect(() => {
    // Keep the last confirmed snapshot metadata while a new result is pending.
    if (freshness) onFreshness(freshness);
  }, [freshness, onFreshness]);

  useLayoutEffect(() => {
    const container = tableContainerRef.current;
    if (!container) return;
    const header = container.querySelector<HTMLElement>('.ant-table-header');
    const updateHeight = () => {
      // Reserve the actual header height, including wrapped column titles.
      setTableBodyHeight(Math.max(1, container.clientHeight - (header?.offsetHeight ?? 0) - 1));
    };
    const observer = new ResizeObserver(updateHeight);
    observer.observe(container);
    if (header) observer.observe(header);
    updateHeight();
    return () => observer.disconnect();
  }, []);

  const columns: ColumnsType<AssetListItem> = useMemo(
    () => [
      {
        title: 'Объект',
        dataIndex: 'display_name',
        render: (value, row) => value || row.name || row.qualified_name,
      },
      {
        title: 'Описание',
        dataIndex: 'description',
        ellipsis: true,
        render: (value) => value || '—',
      },
      {
        title: 'Тип',
        dataIndex: 'asset_type',
        width: 170,
        render: (value) => <Tag>{value}</Tag>,
      },
      {
        title: 'Исходный файл',
        dataIndex: 'source_files',
        ellipsis: true,
        render: (value: string[] | undefined) => (value && value.length > 0 ? value.join(', ') : '—'),
      },
      {
        title: 'Размер',
        dataIndex: ['metrics', 'total_bytes'],
        render: (value) => formatBytes(value),
        width: 120,
      },
      {
        title: 'Строки',
        dataIndex: ['metrics', 'row_estimate'],
        render: (value) => formatRows(value),
        width: 120,
      },
      {
        title: 'Изменён',
        dataIndex: 'last_changed_at',
        render: (value) => formatDateTime(value),
        width: 180,
      },
      {
        title: 'Действия',
        key: 'actions',
        width: 220,
        render: (_, row) => (
          <Space size={4} onClick={(event) => event.stopPropagation()}>
            <Button size="small" type="link" onClick={() => navigate(explorerHref(row.id, catalogContextFor(row.asset_type)))}>
              Проводник
            </Button>
            <Button size="small" type="link" onClick={() => navigate(atlasHref(row.id, catalogContextFor(row.asset_type)))}>
              Атлас
            </Button>
          </Space>
        ),
      },
    ],
    [navigate]
  );

  const downloadSchemas = () => {
    const picks = [...selected.values()];
    const schemas = picks.filter((pick): pick is { kind: 'schema' } & SelectedSchema => pick.kind === 'schema');
    const relations = picks.filter((pick): pick is { kind: 'relation' } & SelectedRelation => pick.kind === 'relation');
    const sources = picks.flatMap(pick => pick.kind === 'source' ? [pick.node] : []);
    if (!schemas.length && !relations.length && !sources.length) return;
    setExporting(true);
    setExportError(null);
    void loadSchemaExportGraph(schemas, relations, sources)
      .then((graph) => exportCatalogGraph(graph.title, graph))
      .catch((error: unknown) => {
        setExportError(error instanceof Error ? error.message : 'Не удалось скачать HTML-граф');
      })
      .finally(() => setExporting(false));
  };

  return (
    <div
      aria-busy={loading}
      style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, gap: 12 }}
    >
      <Space align="center" style={{ flexShrink: 0 }}>
        <Tooltip title={selected.size === 0 ? 'Отметьте объекты каталога, включая источники данных.' : undefined}>
          <span>
            <Button
              icon={<DownloadOutlined />}
              disabled={selected.size === 0}
              loading={exporting}
              onClick={downloadSchemas}
            >
              Скачать HTML-граф
            </Button>
          </span>
        </Tooltip>
        <Typography.Text type="secondary">
          Схемы и отмеченные объекты экспортируются вместе с их источниками и обработкой.
        </Typography.Text>
      </Space>
      {exportError ? <Alert type="error" showIcon message="Не удалось скачать HTML-граф" description={exportError} /> : null}
      {failed ? (
        <Alert
          type="error"
          showIcon
          style={{ flexShrink: 0 }}
          message="Не удалось загрузить список объектов"
          description={assetsQuery.error instanceof Error ? assetsQuery.error.message : undefined}
        />
      ) : null}
      <div ref={tableContainerRef} style={{ flex: 1, minHeight: 0, overflow: 'hidden' }}>
        <Table
          rowKey="id"
          loading={loading}
          locale={{ emptyText: failed ? 'Список недоступен' : loading ? 'Загрузка…' : 'Нет объектов' }}
          columns={columns}
          dataSource={items}
          pagination={false}
          scroll={{ y: tableBodyHeight }}
          rowSelection={{
            selectedRowKeys: [...selected.keys()],
            preserveSelectedRowKeys: true,
            onChange: (keys) => {
              const keySet = new Set(keys.map(String));
              setSelected((current) => {
                const next = new Map<string, HtmlPick>();
                for (const id of keySet) {
                  const row = items.find((item) => item.id === id);
                  const pick = row ? htmlPick(row) : undefined;
                  if (pick) {
                    next.set(id, pick);
                    continue;
                  }
                  const kept = current.get(id);
                  if (kept) next.set(id, kept);
                }
                return next;
              });
            },
            getCheckboxProps: (row) => ({
              disabled: !htmlPick(row),
              'aria-label': htmlPickLabel(row),
            }),
          }}
          onRow={(row) => ({
            onClick: () => navigate(`/objects/${row.id}`),
            style: { cursor: 'pointer' },
          })}
        />
      </div>
      {!exactItem && <Pagination
        style={{ flexShrink: 0, alignSelf: 'flex-end' }}
        current={page}
        pageSize={pageSize}
        total={total}
        showSizeChanger
        pageSizeOptions={[...PAGE_SIZE_OPTIONS]}
        onChange={(nextPage, nextSize) => {
          setPagination({ filterKey, page: nextPage, pageSize: nextSize });
        }}
      />}
    </div>
  );
});

const ObjectsHeader = memo(({ freshness, focus, context }: { freshness: FreshnessItem[]; focus: string | null; context: 'schema' | 'sources' }) => {
  const { token } = theme.useToken();
  return <div style={{ flexShrink: 0 }}>
    <header className="catalog-view-header catalog-view-header--registry" style={{
      margin: `-${token.paddingLG}px -${token.paddingLG}px 8px`,
      background: token.colorBgContainer, borderColor: token.colorBorderSecondary,
    }}>
      <CatalogViewTitle view="registry" />
      <CatalogViewSwitch view="registry" assetId={focus} context={context} />
    </header>
    <FreshnessBar items={freshness} />
  </div>;
});

const ObjectsPage = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  const filters = useMemo(() => readCatalogFilters(searchParams), [searchParams]);
  const focusId = searchParams.get('focus');
  const focus = registryFocus(focusId);
  const detail = useCatalogAsset(focus?.kind === 'asset' ? focus.id : undefined);
  const focusedAsset = focus?.kind === 'asset' && detail.data?.id === focus.id ? detail.data : undefined;
  const schemaScope = focus?.kind === 'schema' ? focus
    : focusedAsset?.asset_type === 'SCHEMA' && focusedAsset.database && focusedAsset.schema_name
      ? { database: focusedAsset.database, schema: focusedAsset.schema_name } : undefined;
  const scopedFilters: CatalogFilters = schemaScope
    ? { database: schemaScope.database, schema: schemaScope.schema, type: 'TABLE,VIEW,MATERIALIZED_VIEW', status: 'active', sort: 'qualified_name' }
    : filters;
  const exactItem = schemaScope ? undefined : focusedAsset;
  const context = searchParams.get('from') === 'sources' ? 'sources' : catalogContextFor(focusedAsset?.asset_type);
  const clearFocus = () => setSearchParams(previous => {
    const next = new URLSearchParams(previous);
    next.delete('focus'); next.delete('from');
    return next;
  }, { replace: true });
  useEffect(() => rememberRegistryFilters(searchParams), [searchParams]);
  const selectedTypes = useMemo(() => filters.type?.split(',').filter(Boolean) ?? [], [filters.type]);
  const q = filters.q ?? '';
  const [searchDraft, setSearchDraft] = useState(q);
  const status = filters.status ?? 'active';
  const [freshness, setFreshness] = useState<FreshnessItem[]>([]);
  const onFreshness = useCallback((items: FreshnessItem[]) => {
    setFreshness((current) => JSON.stringify(current) === JSON.stringify(items) ? current : items);
  }, []);

  const updateFilters = (updates: Partial<CatalogFilters>) => {
    if ('q' in updates) setSearchDraft(updates.q ?? '');
    setSearchParams((current) => updateCatalogFilters(current, { q: searchDraft, ...updates }), { replace: true });
  };

  useEffect(() => {
    setSearchDraft(q);
  }, [q]);

  useEffect(() => {
    if (searchDraft === q) return;
    const timer = setTimeout(() => {
      setSearchParams((current) => updateCatalogFilters(current, { q: searchDraft }), { replace: true });
    }, 300);
    return () => clearTimeout(timer);
  }, [searchDraft, q, setSearchParams]);

  const toggleType = (type: string) => {
    updateFilters({ type: (selectedTypes.includes(type)
      ? selectedTypes.filter((item) => item !== type) : [...selectedTypes, type]).join(',') });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, width: '100%', gap: 12, overflow: 'visible' }}>
      <ObjectsHeader freshness={freshness} focus={focusId} context={context} />
      <Space direction="vertical" size={12} style={{ width: '100%', flexShrink: 0 }}>
      {focus && <div className="catalog-registry-focus">
        <Tag color="blue">{schemaScope ? 'Состав схемы' : 'Выбранный объект'}</Tag>
        <strong>{schemaScope ? `${schemaScope.database}.${schemaScope.schema}` : focusedAsset?.display_name ?? (focus.kind === 'unavailable' ? 'Нет физического объекта' : 'Загрузка объекта…')}</strong>
        {focusedAsset?.attributes.unresolved === true && <Tag color="orange">Не найден в каталоге</Tag>}
        <Button size="small" onClick={clearFocus}>Весь реестр</Button>
      </div>}
      {!focus && <><FilterToolbar>
        <FilterChipGroup
          options={TYPE_TOGGLES}
          selected={selectedTypes}
          onToggle={toggleType}
        />
        <FilterSep />
        <Input
          allowClear
          size="small"
          placeholder="Поиск…"
          style={{ width: 220 }}
          value={searchDraft}
          onChange={(event) => setSearchDraft(event.target.value)}
        />
        <Select
          size="small"
          style={{ width: 130 }}
          value={status}
          options={[
            { value: 'active', label: 'Активные' },
            { value: 'deleted', label: 'Удалённые' },
          ]}
          onChange={(value) => updateFilters({ status: value })}
        />
        <FilterClear
          visible={selectedTypes.length > 0 || Boolean(searchDraft) || Boolean(filters.database)
            || Boolean(filters.schema) || Boolean(filters.source) || Boolean(filters.changedSince)}
          onClick={() => {
            updateFilters({ type: undefined, q: undefined, database: undefined,
              schema: undefined, source: undefined, changedSince: undefined });
          }}
        />
      </FilterToolbar>
      <Space size={4} wrap>
        {([
          ['database', 'База данных'], ['schema', 'Схема'], ['source', 'Источник'],
          ['changedSince', 'Изменены с'],
        ] as const).map(([key, label]) => filters[key] ? (
          <Tag key={key} closable onClose={() => updateFilters({ [key]: undefined })}>
            {label}: {filters[key]}
          </Tag>
        ) : null)}
      </Space></>}
      </Space>
      {focus?.kind === 'unavailable' ? <Alert type="info" showIcon message="Для этой области нет физической схемы или объекта в реестре."/>
        : focus?.kind === 'asset' && detail.isError ? <Alert type="warning" showIcon message="Не удалось открыть выбранный объект в реестре" description={detail.error?.message}/>
        : focus?.kind === 'asset' && !focusedAsset ? <Typography.Text type="secondary">Загрузка объекта…</Typography.Text>
        : <ObjectsGrid key={focusId ?? 'registry'} filters={scopedFilters} exactItem={exactItem}
            exactFreshness={focusedAsset?.collector_freshness} onFreshness={onFreshness} />}
    </div>
  );
};

export default ObjectsPage;
