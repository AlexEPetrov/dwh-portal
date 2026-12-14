import type { FreshnessItem } from '@shared/api/generated';
import { Space, Tag, Typography } from 'antd';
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
      {items.map((item) => (
        <Tag key={item.collector_name} color={STATUS_COLOR[item.status] || 'default'}>
          {formatCollector ? formatCollector(item.collector_name) : item.collector_name}: {formatStatus ? formatStatus(item.status) : item.status} · {formatDateTime(item.finished_at)}
        </Tag>
      ))}
    </Space>
  );
};

export default FreshnessBar;
