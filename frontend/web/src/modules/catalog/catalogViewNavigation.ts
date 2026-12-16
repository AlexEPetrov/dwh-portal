import { lineagePaths } from './lineagePaths';

export type CatalogView = 'registry' | 'explorer' | 'atlas';
export type CatalogContext = 'schema' | 'sources';
export const catalogViews = [
  { id: 'registry', label: 'Реестр', description: 'Состав и характеристики объектов хранилища' },
  { id: 'explorer', label: 'Проводник', description: 'Источники, потребители и цепочки преобразования данных' },
  { id: 'atlas', label: 'Атлас', description: 'Архитектура и взаимосвязи хранилища' },
] as const;

const RELATIONS = new Set(['TABLE', 'VIEW', 'MATERIALIZED_VIEW']);
export const catalogContextFor = (type?: string): CatalogContext =>
  !type || type === 'SCHEMA' || RELATIONS.has(type) ? 'schema' : 'sources';

const contextQuery = (context: CatalogContext) => context === 'sources' ? '?from=sources' : '';
export const atlasHref = (id?: string | null, context: CatalogContext = 'schema') =>
  `${id ? lineagePaths.panorama(id) : lineagePaths.overview}${contextQuery(context)}`;
export const explorerHref = (id?: string | null, context: CatalogContext = 'schema') => {
  const params = new URLSearchParams(contextQuery(context));
  if (id) params.set('focus', id);
  return `${lineagePaths.explorer()}${params.size ? `?${params}` : ''}`;
};

// Keep the last registry filters in this portal session. A focus is a temporary
// scope, not a replacement for the user's saved search and filters.
const FILTER_KEYS = ['q', 'database', 'schema', 'type', 'source', 'status', 'changed_since'];
let registryFilters = '';
export const rememberRegistryFilters = (params: URLSearchParams) => {
  const saved = new URLSearchParams();
  for (const key of FILTER_KEYS) {
    const value = params.get(key);
    if (value !== null) saved.set(key, value);
  }
  registryFilters = saved.toString();
};
export const registryHref = (id?: string | null, context: CatalogContext = 'schema') => {
  const params = new URLSearchParams(registryFilters);
  if (id) params.set('focus', id);
  if (context === 'sources') params.set('from', 'sources');
  return `/objects${params.size ? `?${params}` : ''}`;
};

export type RegistryFocus =
  | { kind: 'asset'; id: string }
  | { kind: 'schema'; database: string; schema: string }
  | { kind: 'unavailable' };

/** Projected schema ids are not UUIDs. Decode only explicit schema membership. */
export const registryFocus = (id: string | null): RegistryFocus | null => {
  if (!id) return null;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return { kind: 'asset', id };
  }
  if (id.startsWith('schema:')) {
    try {
      const pair: unknown = JSON.parse(id.slice('schema:'.length));
      if (Array.isArray(pair) && pair.length === 2 && pair.every(v => typeof v === 'string' && v.trim())) {
        return { kind: 'schema', database: pair[0], schema: pair[1] };
      }
    } catch { /* Unknown synthetic node: do not issue an invalid API request. */ }
  }
  return { kind: 'unavailable' };
};
