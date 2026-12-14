import { AimOutlined, ArrowLeftOutlined, SearchOutlined } from '@ant-design/icons';
import type { LineageEdge, LineageNode } from '@shared/api/generated';
import { Alert, Button, Empty, Input, Spin, Typography } from 'antd';
import {
  useCallback,
  useContext,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import LineageUniverseScene, {
  type UniverseOrigin,
  type UniverseSceneControls,
} from '../components/LineageUniverseScene';
import UnresolvedTargetsAlert from '../components/UnresolvedTargetsAlert';
import '../components/lineageUniverse.css';
import { schemaUniverseFocus, schemaUniverseSlice } from '../lineageExport';
import { ExportPanoramaContext } from '../lineageSnapshot';
import { lineagePaths } from '../lineagePaths';
import { useCatalogLineage, useCatalogSchemaPanorama } from '../queries';
import { ruAssetLabel } from '../ruLabels';

type LocationState = {
  fromRing?: UniverseOrigin;
};

/** Scheme tokens such as `extraction:airflow:` are not part of the visible name. */
const IDENTITY_PREFIXES = [
  'process:airflow:',
  'extraction:airflow:',
  'datasource:url:',
  'process:',
  'extraction:',
  'datasource:',
  'storage:',
  'unresolved:',
];

const identityTail = (qualifiedName: string): string => {
  const lower = qualifiedName.toLowerCase();
  const prefix = IDENTITY_PREFIXES.find((item) => lower.startsWith(item));
  return prefix ? qualifiedName.slice(prefix.length) : qualifiedName;
};

const matchesQuery = (node: LineageNode, query: string) => {
  if (!query) {
    return true;
  }
  const hay = [
    node.display_name,
    node.name,
    node.kind,
    node.asset_type,
    identityTail(node.qualified_name),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return hay.includes(query);
};

const letterBucket = (name: string): string => {
  const ch = (name || '?').trim().charAt(0).toLocaleUpperCase('en-US');
  if (ch >= 'A' && ch <= 'Z') {
    return ch;
  }
  return '#';
};

const startsWithChar = (name: string, ch: string) =>
  (name || '').trim().charAt(0).toLocaleLowerCase() === ch.toLocaleLowerCase();

const byDisplayName = (a: LineageNode, b: LineageNode) =>
  a.display_name.localeCompare(b.display_name) || a.id.localeCompare(b.id);

const EMPTY_NODES: LineageNode[] = [];
const EMPTY_EDGES: LineageEdge[] = [];

const LineageUniversePage = () => {
  const { assetId } = useParams<{ assetId?: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  // A schema, table or view opens the schema panorama; a source opens its own chain.
  const panorama = useCatalogSchemaPanorama();
  const inPanorama = Boolean(assetId) && Boolean(panorama.data?.nodes.some((node) => node.id === assetId));
  const ownLineage = useCatalogLineage(assetId, Boolean(assetId) && !panorama.isPending && !inPanorama);
  const lineageQuery = inPanorama ? panorama : ownLineage;
  const payload = lineageQuery.isError ? undefined : lineageQuery.data;
  const nodes = payload?.nodes ?? EMPTY_NODES;
  const edges = payload?.edges ?? EMPTY_EDGES;
  // Schemas only: the panorama of one schema, or an exported file's ring of schemas.
  const schemaCatalogMode = inPanorama;
  const panoramaMembers = useContext(ExportPanoramaContext);
  const openedSchemaId = useMemo(
    () => (schemaCatalogMode ? schemaUniverseFocus(nodes, edges, assetId ?? null) : null),
    [schemaCatalogMode, nodes, edges, assetId],
  );
  // Schema export opens as a ring of schemas. Tables appear after one is expanded.
  const mode = schemaCatalogMode ? (openedSchemaId ? 'chain' : 'roots') : (assetId ? 'chain' : 'roots');
  const title = schemaCatalogMode
    ? (openedSchemaId
      ? nodes.find((node) => node.id === openedSchemaId)?.display_name || 'Схема'
      : 'Каталог схем')
    : nodes.find((node) => node.id === assetId)?.display_name || 'Панорама';
  const loading = lineageQuery.isPending;
  const error = lineageQuery.isError ? 'Не удалось загрузить панораму' : null;
  const [query, setQuery] = useState('');
  const deferredRaw = useDeferredValue(query.trim());
  /** 1 char → alphabet jump (no filter). 2+ → substring search. */
  const isLetterJump = deferredRaw.length === 1;
  const filterQuery = deferredRaw.length > 1 ? deferredRaw.toLowerCase() : '';
  const [focusAssetId, setFocusAssetId] = useState<string | null>(null);
  const [kindFilter, setKindFilter] = useState<string | null>(null);
  /** Pointer/keyboard inside the results list (kept for hover bookkeeping). */
  const [, setListEngaged] = useState(false);
  const sceneApiRef = useRef<UniverseSceneControls | null>(null);
  const resultsListRef = useRef<HTMLUListElement>(null);
  const [enterOrigin, setEnterOrigin] = useState<UniverseOrigin | null>(() => {
    const state = location.state as LocationState | null;
    return state?.fromRing ?? null;
  });

  useEffect(() => {
    const state = location.state as LocationState | null;
    if (state?.fromRing) {
      setEnterOrigin(state.fromRing);
      navigate(location.pathname, { replace: true, state: null });
    }
  }, [location.pathname, location.state, navigate]);

  useEffect(() => {
    if (!assetId) {
      setEnterOrigin(null);
    }
  }, [assetId]);

  useEffect(() => {
    setFocusAssetId(null);
  }, [assetId]);

  const hasKinds = useMemo(
    () => nodes.some((node) => Boolean(node.kind?.trim())),
    [nodes]
  );

  const universeBase = useMemo(() => {
    if (!schemaCatalogMode) return { nodes, edges };
    if (!openedSchemaId) {
      return { nodes: nodes.filter((node) => node.asset_type === 'SCHEMA'), edges: EMPTY_EDGES };
    }
    return schemaUniverseSlice(nodes, edges, openedSchemaId, panoramaMembers);
  }, [schemaCatalogMode, openedSchemaId, nodes, edges, panoramaMembers]);

  const filteredNodes = useMemo(() => {
    let list = [...universeBase.nodes].sort(byDisplayName);
    if (kindFilter) {
      const key = kindFilter.toLocaleLowerCase('ru-RU');
      list = list.filter((node) => {
        const kind = node.kind?.trim();
        if (key === 'прочее') {
          return !kind;
        }
        return (kind || '').toLocaleLowerCase('ru-RU') === key;
      });
    }
    if (filterQuery) {
      list = list.filter((node) => matchesQuery(node, filterQuery));
    }
    return list;
  }, [universeBase.nodes, filterQuery, kindFilter]);

  const filteredEdges = useMemo(() => {
    const source = universeBase.edges;
    if (!filterQuery && !kindFilter) {
      return source;
    }
    const ids = new Set(filteredNodes.map((node) => node.id));
    return source.filter(
      (edge) => ids.has(edge.from_asset_id) && ids.has(edge.to_asset_id)
    );
  }, [universeBase.edges, filteredNodes, filterQuery, kindFilter]);

  /** Search results while typing, otherwise the whole catalogue. */
  const listMode: 'search' | 'catalog' = filterQuery ? 'search' : 'catalog';

  const displayNodes = filteredNodes;

  useEffect(() => {
    if (!focusAssetId) {
      return;
    }
    if (!filteredNodes.some((node) => node.id === focusAssetId)) {
      setFocusAssetId(filteredNodes[0]?.id ?? null);
    }
  }, [filteredNodes, focusAssetId]);

  // 2+ chars: focus first search hit.
  useEffect(() => {
    if (!filterQuery) {
      return;
    }
    const first = filteredNodes[0];
    if (first) {
      setFocusAssetId(first.id);
    }
  }, [filterQuery, filteredNodes]);

  // 1 char: scroll list + camera to that alphabet bucket (no filtering).
  useEffect(() => {
    if (!isLetterJump) {
      return;
    }
    const ch = deferredRaw;
    const target =
      filteredNodes.find((node) => startsWithChar(node.display_name || node.name, ch)) ??
      null;
    if (!target) {
      return;
    }
    setFocusAssetId(target.id);
    const bucket = letterBucket(target.display_name || target.name);
    sceneApiRef.current?.flyToLetter(bucket);
    const frame = requestAnimationFrame(() => {
      const row = resultsListRef.current?.querySelector<HTMLElement>(
        `[data-asset-id="${target.id}"]`
      );
      row?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    });
    return () => cancelAnimationFrame(frame);
  }, [isLetterJump, deferredRaw, filteredNodes]);

  const onSelect = useCallback(
    (id: string, origin?: UniverseOrigin) => {
      if (mode === 'roots') {
        navigate(lineagePaths.panorama(id), {
          state: origin ? { fromRing: origin } : null,
        });
        return;
      }
      navigate(lineagePaths.explorer(id));
    },
    [mode, navigate]
  );

  const openFocused = useCallback(() => {
    const id = focusAssetId ?? displayNodes[0]?.id ?? filteredNodes[0]?.id;
    if (id) {
      onSelect(id);
    }
  }, [focusAssetId, displayNodes, filteredNodes, onSelect]);

  const flyToFocused = useCallback(
    (id?: string) => {
      const target = id ?? focusAssetId ?? displayNodes[0]?.id ?? filteredNodes[0]?.id;
      if (!target) {
        return;
      }
      setFocusAssetId(target);
      sceneApiRef.current?.flyTo(target);
    },
    [focusAssetId, displayNodes, filteredNodes]
  );

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) {
        return;
      }
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (event.key === 'f' || event.key === 'F' || event.key === 'а' || event.key === 'А') {
        event.preventDefault();
        flyToFocused();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [flyToFocused]);

  const onSceneReset = useCallback(() => {
    setQuery('');
    setFocusAssetId(null);
    setKindFilter(null);
    setListEngaged(false);
  }, []);

  const onFilterKind = useCallback((kind: string) => {
    if (!hasKinds) {
      return;
    }
    setKindFilter((prev) => (prev === kind ? null : kind));
    setFocusAssetId(null);
  }, [hasKinds]);

  useEffect(() => {
    if (!hasKinds && kindFilter) {
      setKindFilter(null);
    }
  }, [hasKinds, kindFilter]);

  return (
    <div className="lineage-universe-page">
      <header className="lineage-universe-top">
        <div className="lineage-universe-top__left">
          <Button
            type="text"
            icon={<ArrowLeftOutlined />}
            className="lineage-universe-back"
            onClick={() => navigate(lineagePaths.overview)}
          >
            К обзору
          </Button>
          {assetId || schemaCatalogMode ? (
            <Button
              type="text"
              className="lineage-universe-back"
              onClick={() => navigate(lineagePaths.explorer(
                assetId && nodes.find((node) => node.id === assetId)?.asset_type !== 'SCHEMA' ? assetId : undefined,
              ))}
            >
              Проводник
            </Button>
          ) : null}
          <div>
            <Typography.Text className="lineage-universe-kicker">ПАНОРАМА</Typography.Text>
            <Typography.Title level={3} className="lineage-universe-title">
              {title}
            </Typography.Title>
          </div>
        </div>
        <div className="lineage-universe-top__right">
          {!loading && !error && nodes.length > 0 ? (
            <div
              className="lineage-universe-combobox"
              role="combobox"
              aria-expanded="true"
              aria-haspopup="listbox"
              aria-controls="lineage-universe-results"
            >
              <Input
                allowClear
                size="middle"
                prefix={<SearchOutlined />}
                className="lineage-universe-search"
                placeholder={
                  mode === 'roots'
                    ? (schemaCatalogMode ? 'Поиск схемы…' : 'Поиск источника или схемы…')
                    : 'Фильтр объектов в потоке…'
                }
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onPressEnter={openFocused}
                autoFocus={mode === 'roots'}
                aria-autocomplete="list"
                aria-controls="lineage-universe-results"
              />
              <div
                className="lineage-universe-dropdown"
                onMouseEnter={() => setListEngaged(true)}
                onMouseLeave={() => {
                  setListEngaged(false);
                  if (!filterQuery) {
                    setFocusAssetId(null);
                  }
                }}
              >
                <div className="lineage-universe-dropdown__meta">
                  <Typography.Text className="lineage-universe-search-count">
                    {isLetterJump
                      ? `К букве «${deferredRaw.toLocaleUpperCase()}» · ${nodes.length} объектов`
                      : filterQuery || kindFilter
                        ? `${filteredNodes.length} из ${nodes.length}`
                        : `${filteredNodes.length} объектов`}
                    {listMode === 'search' ? ' · поиск' : ' · каталог'}
                  </Typography.Text>
                  {kindFilter ? (
                    <button
                      type="button"
                      className="lineage-universe-kind-chip"
                      onClick={() => setKindFilter(null)}
                    >
                      Тип · {kindFilter}
                      <span aria-hidden>×</span>
                    </button>
                  ) : null}
                </div>
                {displayNodes.length ? (
                  <ul
                    ref={resultsListRef}
                    id="lineage-universe-results"
                    className="lineage-universe-results"
                    role="listbox"
                    aria-label={mode === 'roots' ? 'Источники' : 'Объекты потока'}
                  >
                    {displayNodes.map((node) => {
                      const active = node.id === focusAssetId;
                      return (
                        <li
                          key={node.id}
                          role="option"
                          aria-selected={active}
                          data-asset-id={node.id}
                          className={
                            active
                              ? 'lineage-universe-result-row is-active'
                              : 'lineage-universe-result-row'
                          }
                        >
                          <button
                            type="button"
                            className="lineage-universe-result"
                            onMouseEnter={() => setFocusAssetId(node.id)}
                            onFocus={() => {
                              setListEngaged(true);
                              setFocusAssetId(node.id);
                            }}
                            onClick={() => onSelect(node.id)}
                          >
                            <span className="lineage-universe-result__name">
                              {node.display_name}
                            </span>
                            <span className="lineage-universe-result__meta">
                              {node.kind ? `${node.kind} · ` : ''}
                              {ruAssetLabel(node.asset_type)}
                              {node.extraction_source_count != null
                                ? ` · ${node.extraction_source_count} источников`
                                : ''}
                              {node.table_count != null && node.table_count > 0
                                ? ` · ${node.table_count} таблиц`
                                : ''}
                            </span>
                          </button>
                          <button
                            type="button"
                            className="lineage-universe-result__fly"
                            title="Приблизить выбранный объект"
                            aria-label={`Приблизить ${node.display_name}`}
                            onMouseEnter={() => setFocusAssetId(node.id)}
                            onFocus={() => {
                              setListEngaged(true);
                              setFocusAssetId(node.id);
                            }}
                            onClick={(event) => {
                              event.preventDefault();
                              event.stopPropagation();
                              flyToFocused(node.id);
                            }}
                          >
                            <AimOutlined />
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <div className="lineage-universe-dropdown__empty">
                    Ничего не найдено
                  </div>
                )}
              </div>
            </div>
          ) : null}
          <Typography.Paragraph className="lineage-universe-hint">
            {mode === 'roots'
              ? (schemaCatalogMode
                ? 'Выберите схему, чтобы увидеть таблицы, представления и связи.'
                : 'Выберите источник или схему из списка или найдите через поиск.')
              : schemaCatalogMode
                ? (panoramaMembers
                  ? 'Только объекты из ссылки и то, из чего они собраны. Остальные таблицы схемы скрыты.'
                  : 'Таблицы и представления схемы. Если представление собрано из другой схемы, обе схемы слева.')
                : 'Наведите курсор на объект, чтобы выделить его связи. Нажмите, чтобы открыть подробности.'}
          </Typography.Paragraph>
        </div>
      </header>
      {lineageQuery.isFetching && !loading ? <Spin size="small" /> : null}
        {payload?.unresolved_targets.length ? <UnresolvedTargetsAlert key={assetId ?? 'roots'} targets={payload.unresolved_targets} /> : null}
      <main className="lineage-universe-stage">
        {loading ? (
          <div className="lineage-universe-state">
            <Spin size="large" />
          </div>
        ) : error ? (
          <div className="lineage-universe-state">
            <Alert type="error" showIcon message={error} description={lineageQuery.error?.message} />
          </div>
        ) : !nodes.length ? (
          <div className="lineage-universe-state">
            <Empty description="Нет объектов для панорамы" />
          </div>
        ) : !filteredNodes.length ? (
          <div className="lineage-universe-state">
            <Empty
              description={
                filterQuery
                  ? `Ничего не найдено по «${query.trim()}»`
                  : 'Нет объектов для панорамы'
              }
            />
          </div>
        ) : (
          <LineageUniverseScene
            key={assetId ?? 'roots'}
            nodes={filteredNodes}
            edges={filteredEdges}
            selectedAssetId={assetId}
            mode={mode}
            enterOrigin={mode === 'chain' ? enterOrigin : null}
            focusAssetId={focusAssetId}
            sceneApiRef={sceneApiRef}
            onSelect={onSelect}
            onReset={onSceneReset}
            kindFilter={hasKinds ? kindFilter : null}
            onFilterKind={mode === 'roots' && hasKinds ? onFilterKind : undefined}
          />
        )}
      </main>
    </div>
  );
};

export default LineageUniversePage;
