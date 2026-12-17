type AtlasAsset = { id: string; asset_type: string };
type Context = 'schema' | 'sources';
type Metric = readonly [type: string, one: string, few: string, many: string];

const SOURCE_METRICS: readonly Metric[] = [
    ['DATA_SOURCE', 'источник данных', 'источника данных', 'источников данных'],
    ['EXTRACTION_SOURCE', 'документ', 'документа', 'документов'],
    ['PROCESS', 'процесс', 'процесса', 'процессов'],
    ['STORAGE_LOCATION', 'хранилище', 'хранилища', 'хранилищ'],
];

const DATABASE_METRICS: readonly Metric[] = [
    ['SCHEMA', 'схема', 'схемы', 'схем'],
    ['TABLE', 'таблица', 'таблицы', 'таблиц'],
    ['VIEW', 'представление', 'представления', 'представлений'],
    ['MATERIALIZED_VIEW', 'мат. представление', 'мат. представления', 'мат. представлений'],
    ['DATABASE', 'база данных', 'базы данных', 'баз данных'],
];

/** Count catalog identities in the active graph, not layout containers or rendered tiles. */
export function atlasCatalogCounters(nodes: readonly AtlasAsset[], context: Context) {
    const counts = new Map<string, number>();
    const seen = new Set<string>();
    for (const node of nodes) {
        // This placeholder groups relations without a known schema; it is not a schema asset.
        if (node.asset_type === 'SCHEMA' && node.id === 'schema:unspecified') continue;
        if (seen.has(node.id)) continue;
        seen.add(node.id);
        counts.set(node.asset_type, (counts.get(node.asset_type) ?? 0) + 1);
    }

    const metrics = context === 'sources'
        ? [...SOURCE_METRICS, ...DATABASE_METRICS]
        : [...DATABASE_METRICS, ...SOURCE_METRICS];
    const primary = context === 'sources'
        ? new Set(['DATA_SOURCE', 'EXTRACTION_SOURCE'])
        : new Set(['SCHEMA']);
    const counters: { type: string; count: number; forms: [string, string, string] }[] = [];
    for (const [type, one, few, many] of metrics) {
        const count = counts.get(type) ?? 0;
        if (count || primary.has(type)) counters.push({ type, count, forms: [one, few, many] });
        counts.delete(type);
    }

    const other = [...counts.values()].reduce((sum, count) => sum + count, 0);
    if (other) counters.push({ type: 'OTHER', count: other, forms: ['другой объект', 'других объекта', 'других объектов'] });
    return counters;
}
