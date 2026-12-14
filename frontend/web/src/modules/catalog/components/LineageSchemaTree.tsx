import type { LineageEdge, LineageNode } from '@shared/api/generated';
import { Input, Tree, Typography } from 'antd';
import type { DataNode } from 'antd/es/tree';
import { useEffect, useMemo, useState } from 'react';
import { schemaCatalog, type SchemaCatalogGroup } from '../lineageExport';

const normalize = (value: string) => value.toLocaleLowerCase('ru-RU');

/** Tree key of a schema row. It never collides with an asset id. */
const schemaTreeKey = (group: SchemaCatalogGroup) => (group.key ? `schema:${group.key}` : 'schema:unspecified');

/** Route id of the schema a tree group stands for. It is the id the schema panorama uses. */
export const schemaNodeIdForGroup = (_nodes: readonly LineageNode[], group: SchemaCatalogGroup): string =>
  schemaTreeKey(group);

const SOURCES_KEY = 'sources:all';

/** Data sources, plus extraction sources that no data source owns. */
const catalogSources = (nodes: readonly LineageNode[], edges: readonly LineageEdge[]): LineageNode[] => {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const owned = new Set<string>();
  for (const edge of edges) {
    if (edge.relationship_type !== 'EXTRACTS_TO') continue;
    const from = byId.get(edge.from_asset_id);
    const to = byId.get(edge.to_asset_id);
    if (from?.asset_type === 'DATA_SOURCE' && to) owned.add(to.id);
    if (to?.asset_type === 'DATA_SOURCE' && from) owned.add(from.id);
  }
  return nodes
    .filter((node) => node.asset_type === 'DATA_SOURCE' || (node.asset_type === 'EXTRACTION_SOURCE' && !owned.has(node.id)))
    .sort((a, b) => a.display_name.localeCompare(b.display_name, 'ru') || a.id.localeCompare(b.id));
};

const section = (key: string, title: string, nodes: LineageNode[]): DataNode | null => {
  if (!nodes.length) return null;
  return {
    key,
    selectable: false,
    title: `${title} · ${nodes.length}`,
    children: nodes.map((node) => ({ key: node.id, isLeaf: true, title: node.display_name })),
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

const LineageSchemaTree = ({ nodes, edges, selectedId, embedded, onOpenAsset, onOpenSchema }: Props) => {
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<React.Key[]>([]);
  const needle = normalize(query.trim());
  const groups = useMemo(() => schemaCatalog(nodes), [nodes]);
  const sources = useMemo(() => catalogSources(nodes, edges), [nodes, edges]);

  const treeData = useMemo<DataNode[]>(() => {
    const listedSources = sources.filter((node) => !needle || normalize(node.display_name).includes(needle));
    const sourceGroup: DataNode[] = listedSources.length ? [{
      key: SOURCES_KEY,
      selectable: false,
      title: `Источники данных · ${listedSources.length}`,
      children: listedSources.map((node) => ({ key: node.id, isLeaf: true, title: node.display_name })),
    }] : [];
    const schemaGroups = groups.flatMap((group) => {
        const schemaHit = !needle || normalize(group.label).includes(needle);
        const keep = (items: LineageNode[]) => items.filter((node) => schemaHit || normalize(node.display_name).includes(needle));
        const tables = keep(group.tables);
        const views = keep(group.views);
        const materialized = keep(group.materializedViews);
        if (!tables.length && !views.length && !materialized.length) return [];
        const key = schemaTreeKey(group);
        const children = [
          section(`${key}:tables`, 'Таблицы', tables),
          section(`${key}:views`, 'Представления', views),
          section(`${key}:materialized`, 'Материализованные представления', materialized),
        ].filter((node): node is DataNode => Boolean(node));
        return [{
          key,
          selectable: false,
          title: (
            <span className="lineage-export-tree__row">
              <span>{group.label}</span>
              <button
                type="button"
                className="lineage-export-tree__open"
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  onOpenSchema(schemaNodeIdForGroup(nodes, group));
                }}
              >
                Панорама
              </button>
            </span>
          ),
          children,
        }];
      });
    return [...sourceGroup, ...schemaGroups];
  }, [groups, sources, needle, nodes, onOpenSchema]);

  // A search opens every branch; otherwise only the branch of the selected object.
  const autoKeys = useMemo(() => {
    if (needle) return treeData.flatMap((group) => [group.key, ...(group.children ?? []).map((child) => child.key)]);
    return treeData.flatMap((group) => {
      const children = group.children ?? [];
      if (children.some((leaf) => leaf.key === selectedId)) return [group.key];
      return children.flatMap((child) =>
        child.children?.some((leaf) => leaf.key === selectedId) ? [group.key, child.key] : [],
      );
    });
  }, [needle, selectedId, treeData]);
  useEffect(() => {
    setExpanded(autoKeys);
    // Only re-open when the selection or the search changes, not when the user toggles a branch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, needle]);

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
      <div className="lineage-export-tree-scroll">
        {treeData.length ? (
          <Tree
            key={needle}
            showLine={false}
            expandedKeys={expanded}
            onExpand={(keys) => setExpanded(keys)}
            selectedKeys={selectedId ? [selectedId] : []}
            treeData={treeData}
            onSelect={(keys) => {
              const id = String(keys[0] ?? '');
              if (id && !id.startsWith('schema:') && id !== SOURCES_KEY) onOpenAsset(id);
            }}
          />
        ) : (
          <Typography.Paragraph type="secondary">Ничего не найдено.</Typography.Paragraph>
        )}
      </div>
    </aside>
  );
};

export default LineageSchemaTree;
