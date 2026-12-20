import { ExportOutlined } from '@ant-design/icons';
import type { DbtAssetBinding, DbtAssetExecution, DbtNodeResult } from '@shared/api/generated';
import { formatDateTime } from '@shared/ui/portal';
import { Alert, Button, Card, Col, Descriptions, Empty, Flex, Row, Select, Space, Spin, Table, Tag, Typography, theme } from 'antd';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useCatalogDbtTelemetry } from '../queries';

const bindingKey = (binding: DbtAssetBinding) =>
    JSON.stringify([binding.project, binding.environment, binding.unique_id]);
const number = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
const seconds = (value?: number | null) => value == null ? '—' : number.format(value) + ' с';

const statuses: Record<string, [string, string]> = {
    success: ['success', 'Успешно'], pass: ['success', 'Пройден'],
    fail: ['error', 'Не пройден'], error: ['error', 'Ошибка'],
    warn: ['warning', 'Предупреждение'], skipped: ['default', 'Пропущен'],
};

function Status({ value, count }: { value: string; count?: number }) {
    const [color, label] = statuses[value] ?? ['default', value];
    return <Tag color={color}>{label}{count == null ? '' : ': ' + count}</Tag>;
}

function monitoringHref(binding: DbtAssetBinding, runId?: string) {
    const params = new URLSearchParams({ project: binding.project, environment: binding.environment });
    if (runId) params.set('run', runId);
    return '/monitoring/dbt?' + params.toString();
}

/** Read-only extension of the object card; selected execution and test results share a run ID. */
export default function DbtAssetTab({ assetId, bindings, active }: {
    assetId: string; bindings: DbtAssetBinding[]; active: boolean;
}) {
    const { token } = theme.useToken();
    const [selected, setSelected] = useState<string>();
    const [selection, setSelection] = useState<{ binding: string; runId: string }>();
    const binding = bindings.find(b => bindingKey(b) === selected) ?? bindings[0];
    const selectedRunId = binding && selection && selection.binding === bindingKey(binding) ? selection.runId : undefined;
    // The latest page stays mounted during selection. An explicit run has its own
    // query key, so no status/test payload from the previous row leaks into the details.
    const historyQuery = useCatalogDbtTelemetry(assetId, binding, active);
    const selectedQuery = useCatalogDbtTelemetry(assetId, binding, active && Boolean(selectedRunId), selectedRunId);
    const query = selectedRunId ? selectedQuery : historyQuery;
    if (!binding) return null;
    const telemetry = query.data;
    const history = historyQuery.data?.history ?? [];
    const current = telemetry?.selected;
    const currentRunId = selectedRunId ?? historyQuery.data?.selected?.run_id;
    const tests = telemetry?.tests ?? [];
    const counts = Object.entries(telemetry?.test_status_counts ?? {});
    const totalTests = counts.reduce((sum, [, count]) => sum + count, 0);
    const maxDuration = Math.max(0, ...history.filter(r => r.status && r.status !== 'skipped').map(r => r.execution_time ?? 0));
    const selectRun = (runId: string) => setSelection({ binding: bindingKey(binding), runId });
    const refresh = () => {
        void historyQuery.refetch();
        if (selectedRunId) void selectedQuery.refetch();
    };

    return <Space direction="vertical" size={12} style={{ width: '100%' }}>
        {bindings.length > 1 && <Select
            aria-label="Ресурс dbt"
            style={{ width: '100%', maxWidth: 680 }}
            value={bindingKey(binding)}
            onChange={value => { setSelected(value); setSelection(undefined); }}
            options={bindings.map(b => ({
                value: bindingKey(b),
                label: b.project + ' / ' + b.environment + ' · ' + b.unique_id,
            }))}
        />}
        <Descriptions bordered column={{ xs: 1, sm: 2 }} size="small">
            <Descriptions.Item label="Проект">{binding.project}</Descriptions.Item>
            <Descriptions.Item label="Окружение">{binding.environment}</Descriptions.Item>
            <Descriptions.Item label="Ресурс" span={{ xs: 1, sm: 2 }}>
                <Typography.Text code style={{ overflowWrap: 'anywhere' }}>{binding.unique_id}</Typography.Text>
            </Descriptions.Item>
            <Descriptions.Item label="Тип">{binding.resource_type}</Descriptions.Item>
            <Descriptions.Item label="Материализация">{binding.materialized ?? '—'}</Descriptions.Item>
        </Descriptions>
        <Flex align="center" justify="space-between" wrap="wrap" gap={8}>
            <Link to={monitoringHref(binding, currentRunId)}>
                <ExportOutlined aria-hidden="true" /> {currentRunId ? 'Открыть выбранный запуск в мониторинге dbt' : 'Открыть проект в мониторинге dbt'}
            </Link>
            <Button size="small" loading={historyQuery.isFetching || query.isFetching} disabled={!active}
                onClick={refresh}>Обновить</Button>
        </Flex>
        {historyQuery.isError && <Alert type="error" showIcon message="Не удалось загрузить историю dbt" />}
        {historyQuery.isPending && active && <Spin />}
        {historyQuery.data && !history.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
            description="Нет импортированных результатов для этого физического объекта" />}
        {!!history.length && <Card size="small" title="История запусков"
            extra={selectedRunId && <Button type="link" size="small" onClick={() => setSelection(undefined)}>
                К последнему запуску
            </Button>}>
            <Table<DbtAssetExecution> size="small" rowKey="run_id" dataSource={history}
                rowSelection={{
                    type: 'radio', selectedRowKeys: currentRunId ? [currentRunId] : [],
                    onChange: keys => { if (keys.length) selectRun(String(keys[0])); },
                }}
                onRow={row => ({ onClick: () => selectRun(row.run_id), style: { cursor: 'pointer' } })}
                pagination={{ pageSize: 5, hideOnSinglePage: true, showSizeChanger: false }}
                scroll={{ x: 640 }}
                columns={[
                    { title: 'Запуск', dataIndex: 'run_finished_at', width: 180,
                        render: (v: string) => formatDateTime(v) },
                    { title: 'Команда', dataIndex: 'command', width: 90 },
                    { title: 'Статус модели', dataIndex: 'status', width: 160, render: (v: string | null | undefined, row) =>
                        row.command === 'test' ? <Typography.Text type="secondary">Не выполнялась</Typography.Text>
                            : v ? <Status value={v} /> : '—' },
                    { title: 'Длительность модели', key: 'duration', render: (_, row) => {
                        if (row.command === 'test' || row.status === 'skipped' || row.execution_time == null) return '—';
                        const width = maxDuration > 0 ? 100 * row.execution_time / maxDuration : 0;
                        return <Flex gap={8} align="center">
                            <div style={{ height: 8, minWidth: 60, flex: 1, borderRadius: 2, background: token.colorFillAlter }}>
                                <div style={{ height: '100%', width: width + '%', borderRadius: 2,
                                    background: row.status === 'success' ? token.colorPrimary : token.colorTextSecondary }} />
                            </div>
                            <Typography.Text style={{ whiteSpace: 'nowrap' }}>{seconds(row.execution_time)}</Typography.Text>
                        </Flex>;
                    } },
                ]} />
        </Card>}
        {!!history.length && query.isPending && active && <Spin />}
        {!!selectedRunId && query.isError && <Alert type="error" showIcon message="Не удалось загрузить выбранный запуск" />}
        {current && <Row gutter={[12, 12]}>
            <Col xs={24} xl={8}>
                <Card size="small" title="Выбранный запуск">
                    <Descriptions column={1} size="small">
                        <Descriptions.Item label="Завершение">{formatDateTime(current.run_finished_at)}</Descriptions.Item>
                        <Descriptions.Item label="Команда">{current.command}</Descriptions.Item>
                        <Descriptions.Item label="Статус модели">
                            {current.status ? <Status value={current.status} /> : 'Не выполнялась'}
                        </Descriptions.Item>
                        <Descriptions.Item label="Длительность модели">
                            {current.command === 'test' || current.status === 'skipped' ? '—' : seconds(current.execution_time)}
                        </Descriptions.Item>
                    </Descriptions>
                    {current.artifact_error && <Alert type="warning" showIcon
                        message="Отчёт запуска неполный; отображаются доступные результаты." />}
                </Card>
            </Col>
            <Col xs={24} xl={16}>
                <Card size="small" title="Тесты выбранного запуска">
                    {totalTests === 0 ? <Typography.Text type="secondary">
                        Нет зарегистрированных результатов непосредственно связанных тестов.
                    </Typography.Text> : <Space direction="vertical" size={8} style={{ width: '100%' }}>
                        <Space wrap size={[4, 4]}>{counts.sort(([a], [b]) => a.localeCompare(b)).map(([status, count]) =>
                            <Status key={status} value={status} count={count} />)}</Space>
                        <Table<DbtNodeResult> size="small" rowKey="unique_id" dataSource={tests}
                            pagination={{ pageSize: 5, hideOnSinglePage: true, showSizeChanger: false }}
                            columns={[
                                { title: 'Тест', dataIndex: 'unique_id', render: (v: string) =>
                                    <Typography.Text style={{ overflowWrap: 'anywhere' }}>{v}</Typography.Text> },
                                { title: 'Статус', dataIndex: 'status', width: 135, render: (v: string) => <Status value={v} /> },
                                { title: 'Нарушений', dataIndex: 'failures', width: 100, render: v => v ?? '—' },
                            ]} scroll={{ x: 480 }} />
                        {totalTests > tests.length && <Typography.Text type="secondary">
                            Показано {tests.length} из {totalTests} (сначала ошибки и предупреждения).
                        </Typography.Text>}
                    </Space>}
                </Card>
            </Col>
        </Row>}
    </Space>;
}
