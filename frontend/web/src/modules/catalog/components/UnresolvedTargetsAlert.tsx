import { DownOutlined, ExclamationCircleFilled, UpOutlined } from '@ant-design/icons';
import type { LineageResponse } from '@shared/api/generated';
import { Button, Popover, theme } from 'antd';
import { useRef, useState } from 'react';

type Props = {
  targets: LineageResponse['unresolved_targets'];
};

const UnresolvedTargetsAlert = ({ targets }: Props) => {
  const [expanded, setExpanded] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const { token } = theme.useToken();
  if (!targets.length) return null;

  const close = () => {
    setExpanded(false);
    trigger.current?.focus();
  };
  const list = (
    <div
      role="region"
      aria-label="Нерешённые цели в графе"
      style={{ width: 'min(460px, calc(100vw - 64px))' }}
      onKeyDown={event => { if (event.key === 'Escape') close(); }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <strong>Цели, не найденные в каталоге: {targets.length}</strong>
        <Button size="small" type="text" onClick={close}>Свернуть</Button>
      </div>
      <p style={{ margin: '6px 0', color: token.colorTextSecondary, fontSize: 12 }}>
        Связи обнаружены, но соответствующие объекты отсутствуют в текущем снимке каталога.
      </p>
      <ul style={{ maxHeight: 'min(240px, 40vh)', overflow: 'auto', overflowWrap: 'anywhere', margin: 0, paddingLeft: 20 }}>
        {targets.map(target => <li key={target.asset_id}>{target.qualified_name}</li>)}
      </ul>
    </div>
  );

  return (
    <div style={{ flex: '0 0 auto', alignSelf: 'flex-start', maxWidth: '100%' }}>
      <Popover trigger="click" placement="bottomLeft" open={expanded} onOpenChange={setExpanded} content={list}>
        <button
          ref={trigger}
          type="button"
          aria-expanded={expanded}
          onKeyDown={event => { if (event.key === 'Escape') close(); }}
          style={{
            display: 'inline-flex', alignItems: 'center', flexWrap: 'wrap', gap: 8,
            minHeight: 28, maxWidth: '100%', padding: '3px 9px', borderRadius: 5,
            border: `1px solid ${token.colorWarningBorder}`, background: token.colorWarningBg,
            color: token.colorWarningText, font: 'inherit', fontSize: 12, cursor: 'pointer',
          }}
        >
          <ExclamationCircleFilled aria-hidden="true" />
          <span>Нерешённые цели в графе: <b>{targets.length}</b></span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            {expanded ? 'Свернуть список' : 'Показать список'}
            {expanded ? <UpOutlined aria-hidden="true" /> : <DownOutlined aria-hidden="true" />}
          </span>
        </button>
      </Popover>
    </div>
  );
};

export default UnresolvedTargetsAlert;
