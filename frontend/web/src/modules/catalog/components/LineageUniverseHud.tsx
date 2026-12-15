import { forwardRef, useImperativeHandle, useState } from 'react';

type HudContent = {
  title: string;
  summary: string;
  detail: string;
  stats?: string;
  action: string;
};

export type LineageUniverseHudHandle = {
  show: (content: HudContent | null) => void;
};

const LineageUniverseHud = forwardRef<LineageUniverseHudHandle>(function LineageUniverseHud(_, ref) {
  const [{ content, visible }, setCard] = useState<{ content: HudContent | null; visible: boolean }>({
    content: null,
    visible: false,
  });
  useImperativeHandle(ref, () => ({
    show(next) {
      setCard((card) => next
        ? { content: next, visible: true }
        : { content: card.content, visible: false });
    },
  }), []);

  return (
    <div className="lineage-universe-hud-card" data-visible={visible ? '1' : '0'} aria-hidden={!visible}>
      <strong>{content?.title}</strong>
      <span>{content?.summary}</span>
      {content?.stats && <em className="lineage-universe-hud-stats">{content.stats}</em>}
      <em>{content?.detail}</em>
      <small>{content?.action}</small>
    </div>
  );
});

export default LineageUniverseHud;
