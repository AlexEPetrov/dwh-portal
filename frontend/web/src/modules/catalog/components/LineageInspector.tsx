import { ExperimentOutlined, ExportOutlined } from '@ant-design/icons';
import type { LineageEdge, LineageNode } from '@shared/api/generated';
import { Button, Space, Typography } from 'antd';
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ASSET_TYPE_LABELS } from '../assetTypes';
import { lineagePaths } from '../lineagePaths';
import { inspectorConnections } from './lineageInspector';

type Props = {
  nodes: LineageNode[];
  edges: LineageEdge[];
  assetId?: string;
  focused: boolean;
  description?: string | null;
  /** Portal object card. The HTML explorer is already that view. */
  showCard?: boolean;
  showAtlas?: boolean;
  showConnections?: boolean;
  onFocusNode: (assetId: string) => void;
};

const LineageInspector = ({ nodes, edges, assetId, focused, description, showCard = true, showAtlas = true, showConnections = true, onFocusNode }: Props) => {
  const navigate = useNavigate();
  const [pages, setPages] = useState({ incoming: 0, outgoing: 0 });
  useEffect(() => setPages({ incoming: 0, outgoing: 0 }), [assetId]);
  const node = nodes.find((item) => item.id === assetId);
  const connections = useMemo(
    () => inspectorConnections(
      assetId ?? '',
      nodes,
      edges.filter((edge) => edge.relationship_type !== 'CONTAINS'),
    ),
    [assetId, nodes, edges]
  );

  return (
    <aside className="lineage-inspector" aria-label="Об объекте">
      <Typography.Title level={5} style={{ margin: 0 }}>Об объекте</Typography.Title>
      {node ? (
        <>
          <Typography.Text type="secondary">{focused ? 'Выбранный объект' : 'Объект открытой цепочки'}</Typography.Text>
          <Typography.Title level={5} className="lineage-inspector__name">{node.display_name}</Typography.Title>
          <dl className="lineage-inspector__properties">
            <dt>Тип</dt>
            <dd>{ASSET_TYPE_LABELS[node.asset_type] ?? node.asset_type}</dd>
            <dt>Описание</dt>
            <dd>{description?.trim() || '—'}</dd>
            <dt>Полное имя</dt>
            <dd>{node.qualified_name}</dd>
            {node.kind ? <><dt>Вид</dt><dd>{node.kind}</dd></> : null}
          </dl>
          {node.unresolved ? (
            <Typography.Text type="danger">Объект не найден в каталоге</Typography.Text>
          ) : (
            <Space wrap size={4}>
              {showCard ? (
                <Button size="small" icon={<ExportOutlined />} onClick={() => navigate(`/objects/${node.id}`)}>Карточка</Button>
              ) : null}
              {showAtlas && <Button size="small" icon={<ExperimentOutlined />} onClick={() => navigate(lineagePaths.panorama(node.id))}>Атлас</Button>}
            </Space>
          )}
          {showConnections && (['incoming', 'outgoing'] as const).map((direction) => {
            const items = connections[direction];
            const size = 50;
            const count = Math.max(1, Math.ceil(items.length / size));
            const page = Math.min(pages[direction], count - 1);
            return (
            <section key={direction} className="lineage-inspector__connections">
              <Typography.Text strong>
                {direction === 'incoming' ? 'Данные поступают от' : 'Данные передаются в'} · {connections[direction].length}
              </Typography.Text>
              {connections[direction].length ? (
                <ul>
                  {items.slice(page * size, (page + 1) * size).map(({ edge, node: neighbour }) => (
                    <li key={edge.id}>
                      <Button
                        type="link"
                        disabled={neighbour.unresolved}
                        onClick={() => onFocusNode(neighbour.id)}
                        className="lineage-inspector__neighbour"
                      >
                        {neighbour.display_name}
                      </Button>
                      <Typography.Text type="secondary" className="lineage-inspector__relation">
                        {edge.label}
                        {neighbour.unresolved ? ' · объект не найден' : ''}
                      </Typography.Text>
                    </li>
                  ))}
                </ul>
              ) : <Typography.Paragraph type="secondary">Нет связей в текущем графе</Typography.Paragraph>}
              {count > 1 && <Space size={4}>
                <Button aria-label={direction === 'incoming' ? 'Предыдущие входящие связи' : 'Предыдущие исходящие связи'} size="small" disabled={page === 0} onClick={() => setPages(old => ({ ...old, [direction]: page - 1 }))}>←</Button>
                <Typography.Text type="secondary">{page + 1} / {count}</Typography.Text>
                <Button aria-label={direction === 'incoming' ? 'Следующие входящие связи' : 'Следующие исходящие связи'} size="small" disabled={page + 1 >= count} onClick={() => setPages(old => ({ ...old, [direction]: page + 1 }))}>→</Button>
              </Space>}
            </section>
          ); })}
          {showConnections && <Typography.Paragraph type="secondary" className="lineage-inspector__note">
            Показаны известные прямые связи, а не история загрузок.
          </Typography.Paragraph>}
        </>
      ) : (
        <Typography.Paragraph type="secondary">
          Выберите объект на схеме или в списке, чтобы увидеть его описание и связи.
        </Typography.Paragraph>
      )}
    </aside>
  );
};

export default LineageInspector;
