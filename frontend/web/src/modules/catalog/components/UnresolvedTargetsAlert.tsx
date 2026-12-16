import { ExclamationCircleFilled } from '@ant-design/icons';
import type { LineageResponse } from '@shared/api/generated';
import { Popover, theme } from 'antd';
import { useRef, useState, type CSSProperties } from 'react';
import './lineageStatus.css';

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
  // The popup is portaled to document.body. Carry the active theme with it,
  // rather than relying on CSS variables inherited from the Atlas/Explorer.
  const popupTheme = {
    '--lu-bg': token.colorBgElevated,
    '--lu-ink': token.colorText,
    '--lu-muted': token.colorTextSecondary,
    '--lu-border': token.colorBorderSecondary,
    '--lu-hover': token.colorFillSecondary,
  } as CSSProperties;
  const list = (
    <div
      className="lineage-unresolved-content"
      role="region"
      aria-label="Нерешённые цели в графе"
      onKeyDown={event => { if (event.key === 'Escape') close(); }}
    >
      <div className="lineage-unresolved-heading">
        <strong>Цели, не найденные в каталоге: {targets.length}</strong>
        <button type="button" onClick={close}>Свернуть</button>
      </div>
      <p>Связи обнаружены, но соответствующие объекты отсутствуют в текущем снимке каталога.</p>
      <ul>
        {targets.map(target => <li key={target.asset_id}>{target.qualified_name}</li>)}
      </ul>
    </div>
  );
  const label = `Нерешённые цели в графе: ${targets.length}`;

  return (
    <Popover trigger="click" placement="bottomLeft" arrow={false}
      open={expanded} onOpenChange={setExpanded} content={list}
      color={token.colorBgElevated} overlayClassName="lineage-unresolved-popover" overlayStyle={popupTheme}>
      <button
        ref={trigger}
        type="button"
        className="lineage-unresolved-trigger"
        aria-expanded={expanded}
        aria-label={`${expanded ? 'Свернуть' : 'Показать'} список: ${label}`}
        title={label}
        onKeyDown={event => { if (event.key === 'Escape') close(); }}
        style={{
          color: token.colorWarningText,
          borderColor: token.colorWarningBorder,
          background: token.colorWarningBg,
        }}
      >
        <ExclamationCircleFilled aria-hidden="true" />
        <b>{targets.length}</b>
      </button>
    </Popover>
  );
};

export default UnresolvedTargetsAlert;
