import { ReloadOutlined, RightOutlined } from '@ant-design/icons';
import type {
    DbtModelPerformance, DbtNodeResult, DbtRunDetail, DbtRunSummary, DbtScopeSummary,
} from '@shared/api/generated';
import {
    getDbtMonitoringOverview, getDbtMonitoringRun, listDbtMonitoringRuns,
} from '@shared/api/generated';
import type { CancelablePromise } from '@shared/api/generated/core/CancelablePromise';
import { useQuery } from '@tanstack/react-query';
import type { TableColumnsType } from 'antd';
import {
    Alert, Button, Card, Col, Drawer, Empty, Flex, Pagination, Row,
    Select, Space, Spin, Statistic, Table, Tag, Typography, theme,
} from 'antd';
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';

const PAGE_SIZE = 50;
const keyOf = (scope: { project: string; environment: string }) =>
    JSON.stringify([scope.project, scope.environment]);
const number = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });
const date = (value?: string | null) => value ? new Date(value).toLocaleString('ru-RU') : '—';
const seconds = (value?: number | null) => value == null ? '—' : value < 60
    ? number.format(value) + ' с'
    : number.format(value / 60) + ' мин';
const percent = (a: number, b: number) => b ? number.format(100 * a / b) + '%' : '—';

async function request<T>(signal: AbortSignal, pending: CancelablePromise<T>): Promise<T> {
    const cancel = () => pending.cancel();
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    try { return await pending; }
    finally { signal.removeEventListener('abort', cancel); }
}
const queryPolicy = { staleTime: 30_000, placeholderData: () => undefined } as const;

function RunStatus({ run }: { run: DbtRunSummary }) {
    const p = run.publication;
    return <Space size={4} wrap>
        <Tag color={p.exit_code == null ? 'default' : p.exit_code === 0 ? 'success' : 'error'}>
            {p.exit_code == null ? 'Код завершения неизвестен' : p.exit_code === 0 ? 'Успешно' : 'Ошибка (' + p.exit_code + ')'}
        </Tag>
        {p.artifact_error && <Tag color="warning">
            {p.artifact_error === 'mismatched' ? 'Артефакты не совпадают' : 'Нет полного отчёта'}
        </Tag>}
    </Space>;
}

function NodeStatus({ status }: { status: string }) {
    const map: Record<string, [string, string]> = {
        success: ['success', 'Успешно'], pass: ['success', 'Пройден'],
        fail: ['error', 'Не пройден'], error: ['error', 'Ошибка'],
        warn: ['warning', 'Предупреждение'], skipped: ['default', 'Пропущен'],
    };
    const [color, label] = map[status] ?? ['default', status];
    return <Tag color={color}>{label}</Tag>;
}

function hasObservedResults(run: DbtRunSummary) {
    return (run.counts.results ?? 0) > 0
        || (!!run.invocation_id && !run.publication.artifact_error);
}

function TestCounts({ run }: { run: DbtRunSummary }) {
    if (!hasObservedResults(run)) return <>—</>;
    const c = run.counts;
    return <Space size={4} wrap>
        <span>{c.tests ?? 0}</span>
        {!!c.test_failed && <Tag color="error">{c.test_failed} fail</Tag>}
        {!!c.test_errors && <Tag color="error">{c.test_errors} error</Tag>}
        {!!c.test_warned && <Tag color="warning">{c.test_warned} warn</Tag>}
    </Space>;
}

function ResultTimeline({ detail }: { detail: DbtRunDetail }) {
    const { token } = theme.useToken();
    const start = Date.parse(detail.run.publication.started_at);
    const finish = Date.parse(detail.run.publication.finished_at);
    const width = finish - start;
    const rows = detail.results.map(row => ({
        row,
        intervals: (row.timing ?? []).flatMap(t => {
            if (!t.started_at || !t.completed_at) return [];
            const a = Date.parse(t.started_at), b = Date.parse(t.completed_at);
            if (!Number.isFinite(a) || !Number.isFinite(b) || b < a || b < start || a > finish) return [];
            return [{ name: t.name, a: Math.max(a, start), b: Math.min(b, finish) }];
        }),
    })).filter(r => r.intervals.length);
    if (!rows.length || !(width > 0)) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
        description="Нет временных интервалов на этой странице" />;
    const color = (phase: string) => phase === 'compile' ? token.colorTextTertiary
        : phase === 'execute' ? token.colorPrimary : token.colorWarning;
    return <div>
        <Flex justify="space-between" wrap="wrap" gap={8} style={{ marginBottom: 12 }}>
            <Typography.Text type="secondary">Интервалы текущей страницы, относительно начала запуска</Typography.Text>
            <Space size={12}>{['compile', 'execute'].map(phase => <Space size={4} key={phase}>
                <span style={{ width: 10, height: 10, background: color(phase), display: 'inline-block' }} />
                {phase}
            </Space>)}</Space>
        </Flex>
        <div style={{ maxHeight: 360, overflow: 'auto' }}>
            <div style={{ minWidth: 560 }}>
                <div style={{ display: 'grid', gridTemplateColumns: '220px 1fr', gap: 12, fontSize: 12 }}>
                    <span />
                    <Flex justify="space-between">
                        {[0, .25, .5, .75, 1].map(t => <Typography.Text key={t} type="secondary">
                            {seconds(width * t / 1000)}
                        </Typography.Text>)}
                    </Flex>
                </div>
                {rows.map(({ row, intervals }) => <div key={row.unique_id}
                    style={{ display: 'grid', gridTemplateColumns: '220px 1fr', gap: 12, alignItems: 'center', minHeight: 28 }}>
                    <Typography.Text ellipsis={{ tooltip: row.unique_id }} style={{ fontFamily: 'monospace', fontSize: 11 }}>
                        {row.unique_id}
                    </Typography.Text>
                    <div style={{ position: 'relative', height: 16, background: token.colorFillAlter,
                        borderRadius: 2, overflow: 'hidden' }}>
                        {intervals.map((t, i) => <div key={i} title={t.name + ': ' + seconds((t.b - t.a) / 1000)}
                            style={{ position: 'absolute', left: (t.a - start) / width * 100 + '%',
                                width: (t.b - t.a) / width * 100 + '%', minWidth: 1,
                                height: 10, top: 3, borderRadius: 2, background: color(t.name) }} />)}
                    </div>
                </div>)}
            </div>
        </div>
    </div>;
}

function RunDrawer({ runId, close }: { runId: string | null; close: () => void }) {
    const [page, setPage] = useState(1);
    const query = useQuery({
        ...queryPolicy, queryKey: ['portal', 'dbt', 'run', runId, page], enabled: !!runId,
        queryFn: ({ signal }) => request(signal, getDbtMonitoringRun({
            runId: runId!, offset: (page - 1) * PAGE_SIZE, limit: PAGE_SIZE,
        })),
    });
    const detail = query.data;
    const columns: TableColumnsType<DbtNodeResult> = [
        { title: 'Ресурс / объект DWH', dataIndex: 'unique_id', key: 'resource', width: 320,
            render: (_, r) => {
                const resource = detail?.resources[r.unique_id];
                const relation = resource?.relation;
                const name = relation && [relation.database, relation.schema, relation.name].filter(Boolean).join('.');
                return <div style={{ overflowWrap: 'anywhere' }}>
                    <Typography.Text code style={{ fontSize: 12 }}>{r.unique_id}</Typography.Text>
                    {name && <div><Typography.Text type="secondary">{name}</Typography.Text></div>}
                    {resource?.materialization && <Typography.Text type="secondary" style={{ fontSize: 11 }}>{resource.materialization}</Typography.Text>}
                </div>;
            } },
        { title: 'Тип', dataIndex: 'resource_type', width: 90 },
        { title: 'Статус', dataIndex: 'status', width: 130, render: status => <NodeStatus status={status} /> },
        { title: 'Время', dataIndex: 'execution_time', width: 90, render: seconds },
        { title: 'Нарушений', dataIndex: 'failures', width: 90, render: v => v ?? '—' },
        { title: 'Поток', dataIndex: 'thread_id', width: 100, render: v => v ?? '—' },
    ];
    return <Drawer width="min(1080px, 100vw)" title="Запуск dbt" open={!!runId} onClose={close}>
        {query.isPending && runId && <Spin />}
        {query.isError && <Alert type="error" message="Не удалось загрузить запуск" showIcon
            action={<Button size="small" onClick={() => void query.refetch()}>Повторить</Button>} />}
        {detail && <Space direction="vertical" size={16} style={{ width: '100%' }}>
            <div>
                <Typography.Title level={4} style={{ margin: '0 0 8px' }}>
                    {detail.run.publication.project} / {detail.run.publication.environment}
                </Typography.Title>
                <RunStatus run={detail.run} />
                <Typography.Paragraph type="secondary" style={{ margin: '8px 0 0', overflowWrap: 'anywhere' }}>
                    {date(detail.run.publication.started_at)} — {date(detail.run.publication.finished_at)}
                    {' · '}{detail.run.publication.command} · dbt {detail.run.dbt_version ?? '—'}
                    {detail.run.publication.git_commit && <> · Git <code>{detail.run.publication.git_commit}</code></>}
                    {detail.run.graph_hash && <> · Граф <code title={detail.run.graph_hash}>{detail.run.graph_hash.slice(0, 12)}</code></>}
                    {detail.run.graph_complete === false && <> · Частичная версия графа</>}
                </Typography.Paragraph>
                <Typography.Text type="secondary" copyable={{ text: detail.run.publication.run_id }}>
                    {detail.run.publication.run_id}
                </Typography.Text>
            </div>
            {detail.run.publication.artifact_error && <Alert type="warning" showIcon
                message={detail.total > 0 ? "Сохранены доступные результаты, отчёт неполный." : "Нет достоверных результатов по ресурсам. Известен только итог CLI."} />}
            <Row gutter={[12, 12]}>
                <Col span={6}><Statistic title="Время dbt" value={seconds(detail.run.elapsed_time)} /></Col>
                <Col span={6}><Statistic title="Результаты" value={hasObservedResults(detail.run) ? detail.total : '—'} /></Col>
                <Col span={6}><Statistic title="Ошибки моделей" value={hasObservedResults(detail.run) ? detail.run.counts.model_errors ?? 0 : '—'} /></Col>
                <Col span={6}><Statistic title="Тесты" value={hasObservedResults(detail.run) ? detail.run.counts.tests ?? 0 : '—'} /></Col>
            </Row>
            <Card size="small" title="Хронология выполнения"><ResultTimeline detail={detail} /></Card>
            <Table size="small" columns={columns} rowKey="unique_id" dataSource={detail.results}
                pagination={false} scroll={{ x: 820 }} />
            <Pagination current={page} pageSize={PAGE_SIZE} total={detail.total} showSizeChanger={false}
                onChange={setPage} showTotal={total => total + ' результатов'} />
        </Space>}
    </Drawer>;
}

export default function DbtMonitoringPage() {
    const { token } = theme.useToken();
    const [days, setDays] = useState(7);
    const [search, setSearch] = useSearchParams();
    const project = search.get('project'), environment = search.get('environment');
    const scope = project && environment ? [project, environment] as const : undefined;
    const selectedScope = scope ? JSON.stringify(scope) : undefined;
    const [pagination, setPagination] = useState<{ scope?: string; page: number }>({ page: 1 });
    const page = pagination.scope === selectedScope ? pagination.page : 1;
    const setPage = (value: number) => setPagination({ scope: selectedScope, page: value });
    const runId = search.get('run');
    const setRunId = (id: string | null) => {
        const next = new URLSearchParams(search);
        if (id) next.set('run', id);
        else next.delete('run');
        setSearch(next, { replace: true });
    };
    const params = { days, project: scope?.[0], environment: scope?.[1] };
    const overview = useQuery({
        ...queryPolicy, queryKey: ['portal', 'dbt', 'overview', days, selectedScope],
        queryFn: ({ signal }) => request(signal, getDbtMonitoringOverview(params)),
    });
    const runs = useQuery({
        ...queryPolicy, queryKey: ['portal', 'dbt', 'runs', days, selectedScope, page],
        queryFn: ({ signal }) => request(signal, listDbtMonitoringRuns({
            ...params, offset: (page - 1) * PAGE_SIZE, limit: PAGE_SIZE,
        })),
    });
    const scopes = overview.data?.scopes ?? [];
    const visible = scopes.filter(s => !selectedScope || keyOf(s) === selectedScope);
    const sum = (field: 'runs' | 'successful_runs' | 'unknown_runs' | 'incomplete_runs' | 'model_errors' | 'test_failed' | 'test_errors' | 'test_warned') =>
        visible.reduce((value, s) => value + (s[field] ?? 0), 0);
    const filter = (value?: string) => {
        const next = new URLSearchParams(search);
        next.delete('run');
        if (value) {
            const [p, e] = JSON.parse(value) as [string, string];
            next.set('project', p);
            next.set('environment', e);
        } else {
            next.delete('project');
            next.delete('environment');
        }
        setPagination({ scope: value, page: 1 });
        setSearch(next, { replace: true });
    };
    const scopeColumns: TableColumnsType<DbtScopeSummary> = [
        { title: 'Проект', dataIndex: 'project', render: (v, s) => <Button type="link"
            style={{ paddingInline: 0 }} onClick={() => filter(keyOf(s))}>{v}</Button> },
        { title: 'Target', dataIndex: 'environment' },
        { title: 'Последний запуск', key: 'last', render: (_, s) => date(s.latest.publication.finished_at) },
        { title: 'Последний статус', key: 'status', render: (_, s) => <RunStatus run={s.latest} /> },
        { title: 'Время dbt', key: 'duration', render: (_, s) => seconds(s.latest.elapsed_time) },
        { title: 'Запуски', dataIndex: 'runs' },
        { title: 'Успешность CLI (известные)', key: 'ratio', render: (_, s) => percent(s.successful_runs ?? 0, (s.runs ?? 0) - (s.unknown_runs ?? 0)) },
        { title: 'Код неизвестен', dataIndex: 'unknown_runs' },
        { title: 'Нет отчёта', dataIndex: 'incomplete_runs' },
        { title: '', key: 'open', width: 50, render: (_, s) => <Button type="text" icon={<RightOutlined />}
            aria-label="Открыть последний запуск" onClick={() => setRunId(s.latest.publication.run_id)} /> },
    ];
    const runColumns: TableColumnsType<DbtRunSummary> = [
        { title: 'Завершение', key: 'time', render: (_, r) => date(r.publication.finished_at) },
        { title: 'Проект / target', key: 'project', render: (_, r) => <Space direction="vertical" size={0}>
            <Typography.Text>{r.publication.project}</Typography.Text>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>{r.publication.environment}</Typography.Text>
        </Space> },
        { title: 'Команда', key: 'command', render: (_, r) => r.publication.command },
        { title: 'Статус', key: 'status', render: (_, r) => <RunStatus run={r} /> },
        { title: 'Время dbt', dataIndex: 'elapsed_time', render: seconds },
        { title: 'Модели', key: 'models', render: (_, r) => hasObservedResults(r) ? (r.counts.models ?? 0) : '—' },
        { title: 'Тесты', key: 'tests', render: (_, r) => <TestCounts run={r} /> },
        { title: 'Git', key: 'git', render: (_, r) => <code title={r.publication.git_commit ?? ''}>{r.publication.git_commit?.slice(0, 8) ?? '—'}</code> },
        { title: '', key: 'open', width: 50, render: (_, r) => <Button type="text" icon={<RightOutlined />}
            aria-label="Детали запуска" onClick={() => setRunId(r.publication.run_id)} /> },
    ];
    const performanceColumns: TableColumnsType<DbtModelPerformance> = [
        { title: 'Модель', dataIndex: 'unique_id', render: v => <Typography.Text code style={{ overflowWrap: 'anywhere' }}>{v}</Typography.Text> },
        { title: 'Выполнений', dataIndex: 'executions' },
        { title: 'Среднее', dataIndex: 'mean_seconds', render: seconds },
        { title: 'P95', dataIndex: 'p95_seconds', render: seconds },
        { title: 'Максимум', dataIndex: 'max_seconds', render: seconds },
        { title: 'Последнее', dataIndex: 'latest_seconds', render: seconds },
        { title: 'Когда', dataIndex: 'latest_at', render: date },
    ];
    return <div style={{ padding: '20px 24px', color: token.colorText }}>
        <Flex justify="space-between" align="center" wrap="wrap" gap={16} style={{ marginBottom: 20 }}>
            <Typography.Title level={3} style={{ margin: 0, fontWeight: 500 }}>Мониторинг dbt</Typography.Title>
            <Space wrap>
                <Select allowClear placeholder="Все проекты и targets" value={selectedScope}
                    style={{ minWidth: 240 }} onChange={filter}
                    options={[
                        ...scopes.map(s => ({ value: keyOf(s), label: s.project + ' / ' + s.environment })),
                        ...(selectedScope && scope && !scopes.some(s => keyOf(s) === selectedScope)
                            ? [{ value: selectedScope, label: scope.join(' / ') }] : []),
                    ]} />
                <Select value={days} onChange={v => { setDays(v); setPage(1); }}
                    options={[1, 7, 30, 90].map(v => ({ value: v, label: v + ' дн.' }))} />
                <Button icon={<ReloadOutlined />} loading={overview.isFetching || runs.isFetching}
                    onClick={() => { void overview.refetch(); void runs.refetch(); }}>Обновить</Button>
            </Space>
        </Flex>
        <Space direction="vertical" size={16} style={{ width: '100%' }}>
            {overview.isError && <Alert type="error" showIcon message="Не удалось получить обзор dbt" />}
            {overview.isPending && <Spin />}
            {overview.data && <>
                {overview.data.last_import ? <Flex justify="space-between" align="center" wrap="wrap">
                    <Space wrap>
                        <Typography.Text type="secondary">Последний импорт: {date(overview.data.last_import.finished_at)}</Typography.Text>
                        <Tag color={overview.data.last_import.status === 'SUCCESS' ? 'success' : 'warning'}>
                            {overview.data.last_import.status}
                        </Tag>
                        {!!overview.data.last_import.rejected && <Tag color="error">
                            Отклонено: {overview.data.last_import.rejected}
                        </Tag>}
                    </Space>
                </Flex> : <Alert type="info" showIcon message="Нет зарегистрированных сборов истории dbt" />}
                <Row gutter={[12, 12]}>
                    {[
                        ['Запуски', sum('runs')],
                        ['Успешность CLI (известные)', percent(sum('successful_runs'), sum('runs') - sum('unknown_runs'))],
                        ['Код неизвестен', sum('unknown_runs')],
                        ['Без полного отчёта', sum('incomplete_runs')],
                        ['Ошибки моделей', sum('model_errors')],
                        ['Не пройдены / ошибки тестов', sum('test_failed') + sum('test_errors')],
                        ['Предупреждения тестов', sum('test_warned')],
                    ].map(([title, value]) => <Col key={title} xs={12} lg={8} xl={4}>
                        <Card size="small"><Statistic title={title} value={value} /></Card>
                    </Col>)}
                </Row>
                {sum('incomplete_runs') > 0 && <Alert type="warning" showIcon
                    message="Метрики моделей и тестов учитывают только импортированные результаты; часть запусков без полного отчёта." />}
                <Card size="small" title="Проекты"
                    extra={<Typography.Text type="secondary">Состояние на {date(overview.data.as_of)}</Typography.Text>}>
                    <Table size="small" columns={scopeColumns} dataSource={visible} rowKey={keyOf}
                        pagination={{ pageSize: 10, hideOnSinglePage: true }} scroll={{ x: 1000 }}
                        locale={{ emptyText: 'Нет импортированных проектов' }} />
                </Card>
            </>}
            <Card size="small" title="История запусков">
                {runs.isError && <Alert type="error" showIcon message="Не удалось загрузить историю" />}
                <Table size="small" columns={runColumns} dataSource={runs.data?.items ?? []}
                    loading={runs.isPending} rowKey={r => r.publication.run_id} pagination={false}
                    scroll={{ x: 1100 }} locale={{ emptyText: 'Нет запусков за выбранный период' }}
                    onRow={r => ({ onDoubleClick: () => setRunId(r.publication.run_id) })} />
                <Flex justify="end" style={{ marginTop: 12 }}>
                    <Pagination current={page} total={runs.data?.total ?? 0} pageSize={PAGE_SIZE}
                        showSizeChanger={false} onChange={setPage} showTotal={total => total + ' запусков'} />
                </Flex>
            </Card>
            <Card size="small" title="Производительность моделей (P95)"
                extra={selectedScope ? <Typography.Text type="secondary">До 100 моделей · успешные выполнения</Typography.Text> : null}>
                {!selectedScope ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
                    description="Выберите проект и target для анализа времени моделей" />
                    : <Table size="small" columns={performanceColumns} dataSource={overview.data?.performance ?? []}
                        loading={overview.isPending} rowKey="unique_id" scroll={{ x: 820 }}
                        pagination={{ pageSize: 10, hideOnSinglePage: true }}
                        locale={{ emptyText: 'Нет измерений за период' }} />}
            </Card>
        </Space>
        {runId && <RunDrawer key={runId} runId={runId} close={() => setRunId(null)} />}
    </div>;
}
