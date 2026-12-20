import {
  changeGlyph,
  formatBytes,
  formatDateTime,
  formatRows,
  FreshnessBar,
} from '@shared/ui/portal';
import { Alert, Button, Card, Descriptions, Empty, Space, Spin, Table, Tabs, Tag, Typography } from 'antd';
import { lazy, Suspense } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import DbtAssetTab from '../components/DbtAssetTab';
import ExtractionLoadsPanel from '../components/ExtractionLoadsPanel';
import { lineagePaths } from '../lineagePaths';
import { useCatalogAsset, useCatalogChanges, useCatalogColumns, useCatalogDbtBindings } from '../queries';

const LineageObjectTab = lazy(() => import('../components/LineageObjectTab'));

const nextStepHint = (assetType: string): string => {
  switch (assetType) {
    case 'DBT_PROJECT':
      return 'Выберите модель проекта, чтобы открыть её связи данных.';
    case 'DBT_MODEL':
      return 'В графе показаны входы модели и её физический результат, если он найден.';
    case 'DATA_SOURCE':
      return 'Дальше: откройте Lineage — увидите extraction sources и путь до таблиц.';
    case 'EXTRACTION_SOURCE':
      return 'Дальше: Lineage покажет место хранения и PROCESS; в списке объектов можно открыть связанный loader.';
    case 'PROCESS':
      return 'Дальше: Lineage — READS_FROM места хранения и WRITES_TO таблицы (если get_metadata отработал).';
    case 'TABLE':
    case 'VIEW':
    case 'MATERIALIZED_VIEW':
      return 'Дальше: Lineage вверх по цепочке — откуда пришли данные.';
    default:
      return 'Дальше: карточка соседних объектов или Lineage, если есть data-flow рёбра.';
  }
};

const ObjectDetailPage = () => {
  const { assetId } = useParams<{ assetId: string }>();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const assetQuery = useCatalogAsset(assetId);
  const columnsQuery = useCatalogColumns(assetId);
  const changesQuery = useCatalogChanges({ assetId, pageSize: 20 }, Boolean(assetId));
  const asset = assetQuery.data;
  const canHaveDbt = asset?.status === 'active' && asset.source_provider === 'postgres'
    && !asset.attributes?.unresolved && ['TABLE', 'VIEW', 'MATERIALIZED_VIEW'].includes(asset.asset_type);
  const bindingsQuery = useCatalogDbtBindings(canHaveDbt ? asset?.id : undefined);
  const bindings = bindingsQuery.data ?? [];
  const requestedTab = params.get('tab') ?? 'overview';

  if (!assetId) return <Empty description="Объект не выбран" />;
  if (!asset) {
    if (assetQuery.isError) {
      const missing = 'status' in assetQuery.error && assetQuery.error.status === 404;
      return missing ? <Empty description="Объект не найден" />
        : <Alert type="error" showIcon message="Не удалось загрузить объект" description={assetQuery.error.message} />;
    }
    return <Spin tip="Загрузка объекта…"><div style={{ minHeight: 160 }} /></Spin>;
  }

  const showLoads =
    asset.asset_type === 'EXTRACTION_SOURCE' && asset.source_provider === 'extraction_registry';

  const isProject = asset.asset_type === 'DBT_PROJECT';
  const isModel = asset.asset_type === 'DBT_MODEL';
  const members = Array.isArray(asset.attributes.models) ? asset.attributes.models : [];
  const tabItems = [
    {
      key: 'overview',
      label: 'Обзор',
      children: isProject ? (
        <Table size="small" rowKey="id" dataSource={members} pagination={{ pageSize: 20 }}
          locale={{ emptyText: 'Нет актуальных моделей' }}
          columns={[{ title: `Модели dbt · ${members.length}`, render: (_, model) => (
            <Link to={`/objects/${model.id}?tab=lineage`}>{model.unique_id}</Link>
          ) }]} />
      ) : isModel ? (
        <Descriptions bordered column={1} size="small">
          <Descriptions.Item label="Модель">{String(asset.attributes.unique_id)}</Descriptions.Item>
          <Descriptions.Item label="Материализация">{String(asset.attributes.materialized ?? '—')}</Descriptions.Item>
          <Descriptions.Item label="Результат PostgreSQL">
            {asset.status === 'active' && typeof asset.attributes.output_id === 'string'
              ? <Link to={`/objects/${asset.attributes.output_id}?tab=dbt`}>Открыть объект БД</Link>
              : 'Нет актуальной привязки'}
          </Descriptions.Item>
        </Descriptions>
      ) : (
        <Descriptions bordered column={2} size="small">
          <Descriptions.Item label="Описание" span={2}>
            {asset.description || '—'}
          </Descriptions.Item>
          <Descriptions.Item label="База данных">{asset.database || '—'}</Descriptions.Item>
          <Descriptions.Item label="Схема">{asset.schema_name || '—'}</Descriptions.Item>
          <Descriptions.Item label="Размер">{formatBytes(asset.metrics.total_bytes)}</Descriptions.Item>
          <Descriptions.Item label="Индексы">{formatBytes(asset.metrics.index_bytes)}</Descriptions.Item>
          <Descriptions.Item label="Строки">{formatRows(asset.metrics.row_estimate)}</Descriptions.Item>
          <Descriptions.Item label="Последнее сканирование">{formatDateTime(asset.last_seen_at)}</Descriptions.Item>
          <Descriptions.Item label="Источник">{asset.source_provider}</Descriptions.Item>
          <Descriptions.Item label="Полное имя">{asset.qualified_name}</Descriptions.Item>
          <Descriptions.Item label="Исходные файлы" span={2}>
            {asset.source_files && asset.source_files.length > 0
              ? asset.source_files.join(', ')
              : '—'}
          </Descriptions.Item>
        </Descriptions>
      ),
    },
    {
      key: 'columns',
      label: 'Колонки',
      children: (
        <Space direction="vertical" style={{ width: '100%' }}>
        {columnsQuery.isError ? <Alert type="error" showIcon message="Не удалось загрузить колонки" description={columnsQuery.error.message} /> : null}
        <Table
          rowKey="name"
          loading={columnsQuery.isPending || columnsQuery.isFetching}
          locale={{ emptyText: columnsQuery.isError ? 'Колонки недоступны' : columnsQuery.isPending ? 'Загрузка…' : 'Нет колонок' }}
          size="small"
          pagination={false}
          dataSource={columnsQuery.data?.items ?? []}
          columns={[
            { title: '#', dataIndex: 'ordinal', width: 60 },
            { title: 'Имя', dataIndex: 'name' },
            { title: 'Тип', dataIndex: 'data_type', width: 180 },
            {
              title: 'Nullable',
              dataIndex: 'nullable',
              width: 100,
              render: (value: boolean | null | undefined) => (value == null ? '—' : value ? 'да' : 'нет'),
            },
            {
              title: 'Описание',
              dataIndex: 'description',
              ellipsis: true,
              render: (value) => value || '—',
            },
          ]}
        />
        </Space>
      ),
    },
    {
      key: 'lineage',
      label: 'Lineage',
      children: (
        <Suspense fallback={<Spin style={{ display: 'block', margin: '48px auto' }} />}>
          <LineageObjectTab key={asset.id} assetId={asset.id} title={asset.display_name || asset.qualified_name} />
        </Suspense>
      ),
    },
    ...(showLoads
      ? [
          {
            key: 'loads',
            label: 'Загрузки',
            children: <ExtractionLoadsPanel key={asset.id} assetId={asset.id} />,
          },
        ]
      : []),
    {
      key: 'storage',
      label: 'Хранение',
      children: (
        <Card>
          <Typography.Text>
            Данные: {formatBytes(asset.metrics.table_bytes)} · Индексы: {formatBytes(asset.metrics.index_bytes)} ·
            Снимок: {formatDateTime(asset.metrics.snapshot_at)}
          </Typography.Text>
        </Card>
      ),
    },
    {
      key: 'changes',
      label: 'Изменения',
      children: (
        <Space direction="vertical" style={{ width: '100%' }}>
        {changesQuery.isError ? <Alert type="error" showIcon message="Не удалось загрузить изменения" description={changesQuery.error.message} /> : null}
        {changesQuery.data ? <FreshnessBar items={changesQuery.data.collector_freshness} /> : null}
        <Table
          rowKey="id"
          loading={changesQuery.isPending || changesQuery.isFetching}
          locale={{ emptyText: changesQuery.isError ? 'Изменения недоступны' : changesQuery.isPending ? 'Загрузка…' : 'Нет изменений' }}
          size="small"
          pagination={false}
          dataSource={changesQuery.data?.items ?? []}
          onRow={(row) => ({
            onClick: () => navigate(`/objects/${row.asset_id}`),
            style: { cursor: 'pointer' },
          })}
          columns={[
            {
              title: 'Тип',
              dataIndex: 'change_type',
              render: (value) => (
                <Space>
                  <Tag>{changeGlyph(value)}</Tag>
                  {value}
                </Space>
              ),
            },
            { title: 'Обнаружено', dataIndex: 'detected_at', render: (value) => formatDateTime(value) },
          ]}
        />
        </Space>
      ),
    },
    ...(bindings.length ? [{
      key: 'dbt',
      label: 'dbt',
      children: <DbtAssetTab key={asset.id} assetId={asset.id} bindings={bindings} active={requestedTab === 'dbt'} />,
    }] : []),
  ].filter(tab => isProject ? tab.key === 'overview' : !isModel || ['overview', 'lineage'].includes(tab.key));
  const activeTab = tabItems.some(tab => tab.key === requestedTab) ? requestedTab : 'overview';
  const changeTab = (key: string) => {
    const next = new URLSearchParams(params);
    if (key === 'overview') next.delete('tab');
    else next.set('tab', key);
    setParams(next, { replace: true });
  };

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <div>
        <Space align="center" wrap>
          <Typography.Title level={2} style={{ margin: 0 }}>
            {asset.display_name}
          </Typography.Title>
          <Tag>{asset.asset_type}</Tag>
          {(isProject || isModel) && <Tag color="orange">{String(asset.attributes.environment)}</Tag>}
          {isModel && typeof asset.attributes.project_id === 'string' && (
            <Link to={`/objects/${asset.attributes.project_id}`}>Проект: {String(asset.attributes.project)}</Link>
          )}
          <Tag color={asset.status === 'deleted' ? 'red' : 'green'}>{asset.status}</Tag>
          <Button type="primary" onClick={() => navigate(lineagePaths.panorama(asset.id))}>
            Открыть в Атласе
          </Button>
          <Button onClick={() => navigate('/objects')}>К списку</Button>
        </Space>
        <Typography.Paragraph type="secondary" style={{ marginTop: 8, marginBottom: 4 }}>
          {asset.description || 'Описание отсутствует'}
        </Typography.Paragraph>
        <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
          {nextStepHint(asset.asset_type)}
        </Typography.Paragraph>
        <FreshnessBar items={asset.collector_freshness} />
      </div>
      {assetQuery.isError ? <Alert type="error" showIcon message="Не удалось обновить объект" description={assetQuery.error.message} /> : null}
      {assetQuery.isFetching ? <Spin size="small" /> : null}
      {requestedTab === 'dbt' && canHaveDbt && bindingsQuery.isPending
        ? <Spin tip="Поиск привязок dbt…"><div style={{ minHeight: 100 }} /></Spin>
        : <>
          {requestedTab === 'dbt' && !bindings.length && <Alert
            type={bindingsQuery.isError ? 'error' : 'info'} showIcon
            message={bindingsQuery.isError ? 'Не удалось проверить привязки dbt' : 'У объекта нет актуальной привязки dbt'} />}
          <Tabs key={asset.id} activeKey={activeTab} onChange={changeTab} items={tabItems} />
        </>}
    </Space>
  );
};

export default ObjectDetailPage;
