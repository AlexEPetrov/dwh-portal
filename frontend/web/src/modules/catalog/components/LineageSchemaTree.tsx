import type { LineageEdge, LineageNode } from '@shared/api/generated';
import { Input, Tree, Typography } from 'antd';
import type { DataNode } from 'antd/es/tree';
import { forwardRef, useContext, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { LineageSnapshotContext } from '../lineageSnapshot';
import { relationSchemaId, schemaCatalog, type SchemaCatalogGroup } from '../lineageExport';
import { sourceRoots } from '../lineagePanoramaModel';
import { ruCardType as ruAssetLabel } from '../ruLabels';
import { mergeTreeExpansion, treeContainsKey, treeExpansionKeys, treeScrollTop } from '../lineageTreeSelection';

const normalize = (value: string) => value.toLocaleLowerCase('ru-RU');

/** Tree key of a schema row. It never collides with an asset id. */
const schemaTreeKey = (group: SchemaCatalogGroup) => (group.key ? `schema:${group.key}` : 'schema:unspecified');

/** Route id of the schema a tree group stands for. It is the id the schema panorama uses. */
export const schemaNodeIdForGroup = (nodes: readonly LineageNode[], group: SchemaCatalogGroup): string =>
  nodes.find(n=>n.asset_type==='SCHEMA' && relationSchemaId(n)===schemaTreeKey(group))?.id ?? schemaTreeKey(group);

const SOURCES_KEY = 'sources:all';

/** Data sources, plus extraction sources that no data source owns. */
const catalogSources = (nodes: readonly LineageNode[], edges: readonly LineageEdge[]): LineageNode[] =>
  sourceRoots(nodes, edges).sort((a, b) => a.display_name.localeCompare(b.display_name, 'ru') || a.id.localeCompare(b.id));

const section = (key: string, title: string, nodes: LineageNode[]): DataNode | null => {
  if (!nodes.length) return null;
  return {
    key,
    selectable: false,
    title: `${title} · ${nodes.length}`,
    children: nodes.map((node) => ({ key: node.id, isLeaf: true, title: <span data-tree-asset={node.id}>{node.display_name}</span> })),
  };
};

type Props = {
  nodes: LineageNode[];
  edges: LineageEdge[];
  selectedId?: string;
  embedded?: boolean;
  onOpenAsset: (assetId: string) => void;
  onOpenSchema: (schemaId: string) => void;
};

export type LineageSchemaTreeHandle = {
  /** Scroll the current selection into view. Does nothing until the user asks. */
  showSelection: () => void;
};

let portalTreeExpansion: React.Key[] = [];
const LineageSchemaTree = forwardRef<LineageSchemaTreeHandle, Props>(function LineageSchemaTree({ nodes, edges, selectedId, embedded, onOpenAsset, onOpenSchema }, ref) {
  const openSchemaRef = useRef(onOpenSchema);
  useLayoutEffect(() => { openSchemaRef.current = onOpenSchema; }, [onOpenSchema]);
  const offline = useContext(LineageSnapshotContext) !== null;
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<React.Key[]>(() => offline ? [] : [...portalTreeExpansion]);
  useLayoutEffect(() => { if (!offline && !query.trim()) portalTreeExpansion = [...expanded]; }, [offline, query, expanded]);
  const [revealNonce, setRevealNonce] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pendingReveal = useRef<string | null>(null);
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const needle = normalize(query.trim());
  const groups = useMemo(() => schemaCatalog(nodes), [nodes]);
  const sources = useMemo(() => catalogSources(nodes, edges), [nodes, edges]);

  const treeData = useMemo<DataNode[]>(() => {
    const listedSources = sources.filter((node) => !needle || normalize(node.display_name).includes(needle));
    const sourceGroup: DataNode[] = listedSources.length ? [{
      key: SOURCES_KEY,
      selectable: false,
      title: `Источники данных · ${listedSources.length}`,
      children: listedSources.map((node) => ({ key: node.id, isLeaf: true, title: <span data-tree-asset={node.id}>{node.display_name}</span> })),
    }] : [];
    const schemaGroups = groups.flatMap((group) => {
        const schemaHit = !needle || normalize(group.label).includes(needle);
        const keep = (items: LineageNode[]) => items.filter((node) => schemaHit || normalize(node.display_name).includes(needle));
        const tables = keep(group.tables);
        const views = keep(group.views);
        const materialized = keep(group.materializedViews);
        if (!tables.length && !views.length && !materialized.length) return [];
        const key = schemaNodeIdForGroup(nodes,group);
        const children = [
          section(`${key}:tables`, 'Таблицы', tables),
          section(`${key}:views`, 'Представления', views),
          section(`${key}:materialized`, 'Материализованные представления', materialized),
        ].filter((node): node is DataNode => Boolean(node));
        return [{
          key,
          selectable: true,
          title: (
            <span className="lineage-export-tree__row" data-tree-asset={key}>
              <span>{group.label}</span>
              <button
                type="button"
                className="lineage-export-tree__open"
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  openSchemaRef.current(schemaNodeIdForGroup(nodes, group));
                }}
              >
                Атлас
              </button>
            </span>
          ),
          children,
        }];
      });
    const used = new Set([...sources.map(n=>n.id),...schemaGroups.map(g=>String(g.key))]);
    const extra = new Map<string,LineageNode[]>();
    for (const n of nodes) {
      if (used.has(n.id)||['TABLE','VIEW','MATERIALIZED_VIEW'].includes(n.asset_type)) continue;
      if (needle&&!normalize(`${n.display_name} ${n.qualified_name}`).includes(needle)) continue;
      const group=extra.get(n.asset_type)??[]; group.push(n); extra.set(n.asset_type,group);
    }
    const extraGroups=[...extra].sort(([a],[b])=>ruAssetLabel(a).localeCompare(ruAssetLabel(b),'ru')).map(([type,items])=>section(`type:${type}`,ruAssetLabel(type),items.sort((a,b)=>a.display_name.localeCompare(b.display_name,'ru')))).filter((n):n is DataNode=>Boolean(n));
    return [...sourceGroup, ...schemaGroups, ...extraGroups];
  }, [groups, sources, needle, nodes]);

  // Reveal ancestors, not the selected branch itself. A click on an already
  // visible row must not change the tree's geometry. Apply external reveals
  // before paint, without a second animated expansion pass.
  const autoKeys = useMemo(() => treeExpansionKeys(treeData, selectedId, Boolean(needle)), [treeData, selectedId, needle]);
  const selectionVisible = Boolean(selectedId) && treeContainsKey(treeData, selectedId);
  const needleRef = useRef(needle);
  const selectionVisibleRef = useRef(selectionVisible);
  needleRef.current = needle;
  selectionVisibleRef.current = selectionVisible;
  useLayoutEffect(() => {
    setExpanded(previous => mergeTreeExpansion(previous, autoKeys, Boolean(needle)));
  }, [autoKeys, needle]);
  useImperativeHandle(ref, () => ({
    showSelection() {
      const id = selectedIdRef.current;
      if (!id) return;
      pendingReveal.current = id;
      // A catalog search can hide the row. Drop it only then, so the path can open.
      if (needleRef.current && !selectionVisibleRef.current) setQuery('');
      setRevealNonce((nonce) => nonce + 1);
    },
  }), []);
  useLayoutEffect(() => {
    const target = pendingReveal.current;
    if (!target || target !== selectedId) {
      if (target && target !== selectedId) pendingReveal.current = null;
      return;
    }
    if (!treeContainsKey(treeData, target)) {
      pendingReveal.current = null;
      return;
    }
    const root = scrollRef.current;
    const marked = root?.querySelector<HTMLElement>(`[data-tree-asset="${CSS.escape(target)}"]`);
    const node = marked?.closest<HTMLElement>('.ant-tree-treenode') ?? marked;
    // Ancestors may open on the next commit. Keep the request until the row exists.
    if (!root || !node) return;
    pendingReveal.current = null;
    root.scrollTo({
      top: treeScrollTop(root.getBoundingClientRect().top, root.scrollTop, root.clientHeight, node.getBoundingClientRect().top, node.offsetHeight),
      behavior: 'smooth',
    });
  }, [revealNonce, expanded, selectedId, treeData]);

  return (
    <aside
      className={embedded ? 'lineage-export-tree lineage-export-tree--embedded' : 'lineage-export-tree-page'}
      aria-label="Дерево источников, схем и таблиц"
    >
      <div className="lineage-export-tree-page__head">
        <Typography.Title level={embedded ? 5 : 3} style={{ marginTop: 0, marginBottom: 4 }}>
          {sources.length ? 'Источники и схемы' : 'Схемы и таблицы'}
        </Typography.Title>
        <Typography.Paragraph type="secondary" style={{ marginTop: 0 }}>
          Выберите объект, чтобы увидеть его описание и связи.
        </Typography.Paragraph>
        <Input
          allowClear
          placeholder="Поиск по каталогу…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      <div className="lineage-export-tree-scroll" ref={scrollRef} style={{ scrollbarGutter: 'stable' }}>
        {treeData.length ? (
          <Tree
            showLine={false}
            motion={undefined}
            autoExpandParent={false}
            expandedKeys={expanded}
            onExpand={(keys) => setExpanded(keys)}
            selectedKeys={selectedId ? [selectedId] : []}
            treeData={treeData}
            onSelect={(keys) => {
              const id = String(keys[0] ?? '');
              if (id && id !== selectedId && nodes.some(n=>n.id===id)) onOpenAsset(id);
            }}
          />
        ) : (
          <Typography.Paragraph type="secondary">Ничего не найдено.</Typography.Paragraph>
        )}
      </div>
    </aside>
  );
});

export default LineageSchemaTree;
