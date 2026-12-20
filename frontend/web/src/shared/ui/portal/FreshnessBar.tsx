import type { FreshnessItem } from '@shared/api/generated';
import { Popover, Space, Tag, Typography } from 'antd';
import { formatDateTime } from './format';

const STATUS_COLOR: Record<string, string> = {
  SUCCESS: 'success',
  PARTIAL: 'warning',
  FAILED: 'error',
  STALE: 'warning',
};

type Props = {
  items?: FreshnessItem[] | null;
  /** Optional display names; the raw collector/status codes stay the default. */
  formatCollector?: (collector: string) => string;
  formatStatus?: (status: string) => string;
};

const FreshnessBar = ({ items, formatCollector, formatStatus }: Props) => {
  if (!items?.length) {
    return <Typography.Text type="secondary">Снимки ещё не публиковались</Typography.Text>;
  }
  return (
    <Space wrap size={[8, 8]}>
      {items.map((item) => {
        const collector = formatCollector ? formatCollector(item.collector_name) : item.collector_name;
        const status = formatStatus ? formatStatus(item.status) : item.status;
        const label = `${collector}: ${status} · ${formatDateTime(item.finished_at)}`;
        const color = STATUS_COLOR[item.status] || 'default';
        if (item.status !== 'FAILED' && item.status !== 'PARTIAL') {
          return <Tag key={item.collector_name} color={color}>{label}</Tag>;
        }

        const message = item.message?.trim();
        return (
          <Popover
            key={item.collector_name}
            trigger="click"
            title="Подробности сбора"
            content={
              <div style={{ maxWidth: 'min(480px, 80vw)', maxHeight: '50vh', overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                {message ? <Typography.Text copyable>{message}</Typography.Text> : 'Коллектор не передал описание ошибки.'}
              </div>
            }
          >
            <button type="button" style={{ background: 'none', border: 0, padding: 0, cursor: 'pointer' }}>
              <Tag color={color} style={{ cursor: 'inherit' }}>{label} · <u>Подробнее</u></Tag>
            </button>
          </Popover>
        );
      })}
    </Space>
  );
};

export default FreshnessBar;
