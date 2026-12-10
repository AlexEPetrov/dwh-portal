import type { LineageEdge, LineageNode } from '@shared/api/generated';
import { Button, Popover, Space, Tabs, Typography } from 'antd';
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { nodeDescription } from '../lineageExport';
import { LineageSnapshotContext } from '../lineageSnapshot';
import { useCatalogAsset } from '../queries';
import LineageInspector from './LineageInspector';
import LineageListView from './LineageListView';
import LineageMapView from './LineageMapView';
import './lineageViews.css';

type ViewKey = 'list' | 'map';

type Props = {
  nodes: LineageNode[];
  edges: LineageEdge[];
  /** Currently focused lineage asset (page route id). */
  selectedAssetId?: string;
  /** Fill parent height (Lineage page). Embedded tabs can pass false. */
  fillHeight?: boolean;
  /**
   * Persist list/map in `?view=list|map` so browser Back from an object card
   * restores the same Lineage tab.
   */
  syncViewInUrl?: boolean;
  /** HTML export keeps the list. The panorama replaces the map. */
  showMap?: boolean;
  /** Isolated DATA_SOURCE / orphan EXTRACTION_SOURCE overview (no edges). */
  rootsOverview?: boolean;
  exportSourceIds?: readonly string[];
  onToggleExportSource?: (assetId: string) => void;
  /** Ask the graph to focus this asset. A new `seq` refocuses the same id. */
  requestedFocus?: { id: string; seq: number } | null;
  onFocusChange?: (assetId: string | null) => void;
};

const parseView = (raw: string | null): ViewKey => (raw === 'map' ? 'map' : 'list');

/** Parallel lineage presentations: hop list and React Flow dependency map. */
const LineageGraph = ({
  nodes,
  edges,
  selectedAssetId,
  fillHeight = true,
  syncViewInUrl = false,
  showMap = true,
  rootsOverview = false,
  exportSourceIds,
  onToggleExportSource,
  requestedFocus = null,
  onFocusChange,
}: Props) => {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [localView, setLocalView] = useState<ViewKey>('list');
  const activeKey: ViewKey = showMap
    ? (syncViewInUrl ? parseView(searchParams.get('view')) : localView)
    : 'list';

  useEffect(() => {
    if (!showMap || !syncViewInUrl) {
      return;
    }
    const raw = searchParams.get('view');
    if (raw === 'list' || raw === 'map') {
      return;
    }
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set('view', 'list');
        return next;
      },
      { replace: true }
    );
  }, [showMap, syncViewInUrl, searchParams, setSearchParams]);

  const setView = (key: ViewKey) => {
    if (!syncViewInUrl) {
      setLocalView(key);
      return;
    }
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set('view', key);
        return next;
      },
      { replace: false }
    );
  };

  const [focus, setFocus] = useState<{ id: string; anchorKey?: string } | null>(null);
  const snapshot = useContext(LineageSnapshotContext);
  const inspectedId = focus?.id ?? selectedAssetId;
  const assetQuery = useCatalogAsset(!snapshot && inspectedId ? inspectedId : undefined);
  const description = nodeDescription(nodes.find((node) => node.id === inspectedId))
    ?? assetQuery.data?.description
    ?? null;
  const focusChangeRef = useRef(onFocusChange);
  focusChangeRef.current = onFocusChange;

  useEffect(() => {
    setFocus(null);
  }, [nodes, edges]);

  useEffect(() => {
    focusChangeRef.current?.(focus?.id ?? null);
  }, [focus]);

  useEffect(() => {
    if (!requestedFocus) return;
    setFocus({ id: requestedFocus.id });
  }, [requestedFocus]);

  const onFocusNode = useCallback(
    (assetId: string, anchorKey?: string) => {
      if (rootsOverview) {
        navigate(`/lineage/${assetId}?view=${activeKey}`);
        return;
      }
      setFocus((current) => {
        const sameNode = current?.id === assetId;
        if (sameNode && (anchorKey === undefined || current.anchorKey === anchorKey)) {
          return null;
        }
        return {
          id: assetId,
          anchorKey: anchorKey ?? (sameNode ? current?.anchorKey : undefined),
        };
      });
    },
    [activeKey, navigate, rootsOverview]
  );

  const onClearFocus = useCallback(() => {
    setFocus(null);
  }, []);

  return (
    <div className={fillHeight ? 'lineage-workspace is-fill' : 'lineage-workspace'}>
    <Tabs
      activeKey={activeKey}
      onChange={(key) => setView(key === 'map' ? 'map' : 'list')}
      // Keep both panes mounted — rebuilding G6 on every tab switch is what feels slow.
      destroyInactiveTabPane={false}
      tabBarExtraContent={
        <Space size={4}>
          {focus ? <Button size="small" onClick={onClearFocus}>Сбросить фокус</Button> : null}
          <Popover
            title="Как пользоваться Lineage"
            trigger="click"
            content={
              <div style={{ maxWidth: 300 }}>
                <Typography.Paragraph>
                  Выберите объект, чтобы выделить его связи. Повторный клик или «Сбросить фокус»
                  возвращает общий вид. В обзоре источников клик открывает цепочку.
                </Typography.Paragraph>
                <Typography.Paragraph>
                  Кнопки на объекте открывают карточку и панораму и становятся заметнее при
                  наведении или фокусе с клавиатуры. Инспектор показывает полное имя и соседние
                  объекты. Стрелки в списке показывают поток данных слева направо.
                </Typography.Paragraph>
                <Typography.Text type="secondary">
                  Это ограниченный граф метаданных каталога, а не история выполнения загрузок.
                  HTML по отмеченным источникам содержит схемы, таблицы и представления.
                </Typography.Text>
              </div>
            }
          >
            <Button type="text" size="small">Как пользоваться</Button>
          </Popover>
        </Space>
      }
      className={fillHeight ? 'lineage-views-tabs fill-height' : 'lineage-views-tabs'}
      style={
        fillHeight
          ? {
              flex: 1,
              minHeight: 0,
              display: 'flex',
              flexDirection: 'column',
              height: '100%',
            }
          : undefined
      }
      items={[
        {
          key: 'list',
          label: rootsOverview ? 'Источники' : 'Связи',
          children: (
            <div
              className={fillHeight ? 'lineage-list-scroll is-fill' : 'lineage-list-scroll'}
            >
              <LineageListView
                nodes={nodes}
                edges={edges}
                selectedAssetId={selectedAssetId}
                inspectorAssetId={fillHeight ? focus?.id ?? selectedAssetId : undefined}
                focusId={focus?.id ?? null}
                focusAnchorKey={focus?.anchorKey}
                onFocusNode={onFocusNode}
                rootsOverview={rootsOverview}
                active={activeKey === 'list'}
                exportSourceIds={exportSourceIds}
                onToggleExportSource={onToggleExportSource}
              />
            </div>
          ),
        },
        ...(showMap
          ? [{
              key: 'map' as const,
              label: 'Граф',
              children: (
                <div
                  className={fillHeight ? 'lineage-map-pane is-fill' : 'lineage-map-pane'}
                >
                  <LineageMapView
                    nodes={nodes}
                    edges={edges}
                    selectedAssetId={selectedAssetId}
                    inspectorAssetId={fillHeight ? focus?.id ?? selectedAssetId : undefined}
                    focusId={focus?.id ?? null}
                    onFocusNode={onFocusNode}
                    onClearFocus={onClearFocus}
                    rootsOverview={rootsOverview}
                  />
                </div>
              ),
            }]
          : []),
      ]}
    />
    {fillHeight ? (
      <LineageInspector
        nodes={nodes}
        edges={edges}
        assetId={focus?.id ?? selectedAssetId}
        focused={Boolean(focus)}
        description={description}
        onFocusNode={onFocusNode}
      />
    ) : null}
    </div>
  );
};

export default LineageGraph;
