import type {
    DbtAssetBinding,
    LineageResponse,
    LineageRootsResponse,
    ListAssetsData,
    ListChangesData,
} from '@shared/api/generated';
import {
    getAsset,
    getAssetColumns,
    getAssetDbtTelemetry,
    getAssetLineage,
    getOverview,
    getStorage,
    getStorageHistory,
    listAssetDbtBindings,
    listAssetLoads,
    listAssets,
    listChanges,
    listLineagePanorama,
    listLineageRoots,
    listRecentLoads,
} from '@shared/api/generated';
import type { CancelablePromise } from '@shared/api/generated/core/CancelablePromise';
import { useQuery } from '@tanstack/react-query';
import { useContext, useMemo } from 'react';
import { hasSourceContext } from './catalogExportScope';
import { businessLineageExport } from './lineageExport';
import { LineageSnapshotContext, snapshotGraph } from './lineageSnapshot';

/** Consume Query's signal and cancel the generated transport, not just its observer. */
async function requestWithSignal<T>(signal: AbortSignal, request: CancelablePromise<T>): Promise<T> {
    const cancel = () => request.cancel();
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    try {
        return await request;
    } finally {
        signal.removeEventListener('abort', cancel);
    }
}

// Reuse snapshots during navigation without extending inactive cache retention.
// Never inherit app-level previous-data placeholders across assets/filters/pages.
const lifecycle = { staleTime: 5 * 60_000, placeholderData: () => undefined } as const;
const liveLoadsLifecycle = { ...lifecycle, staleTime: 30_000 } as const;

const catalogScope = ['portal', 'catalog'] as const;
export const catalogKeys = {
    all: catalogScope,
    overview: [...catalogScope, 'overview'] as const,
    recentLoads: [...catalogScope, 'loads', 'recent', { limit: 10 }] as const,
    storage: [...catalogScope, 'storage'] as const,
    storageHistory: [...catalogScope, 'storage', 'history'] as const,
    assets: (params: ListAssetsData) => [...catalogScope, 'assets', params] as const,
    asset: (assetId: string | undefined) => [...catalogScope, 'asset', assetId] as const,
    dbtBindings: (assetId: string | undefined) => [...catalogScope, 'dbt-bindings', assetId] as const,
    dbtTelemetry: (assetId: string, binding: DbtAssetBinding | undefined, runId?: string) =>
        [...catalogScope, 'dbt-telemetry', assetId, binding?.project, binding?.environment, binding?.unique_id, runId] as const,
    columns: (assetId: string | undefined) => [...catalogScope, 'columns', assetId] as const,
    lineage: (assetId: string | undefined) =>
        assetId ? [...catalogScope, 'lineage', 'asset', assetId] as const : [...catalogScope, 'lineage', 'roots'] as const,
    changes: (params: ListChangesData) => [...catalogScope, 'changes', params] as const,
    periodChanges: (days: number) => [...catalogScope, 'changes', 'period', days] as const,
    loads: (assetId: string, page: number, pageSize: number) =>
        [...catalogScope, 'loads', assetId, { page, pageSize, includeTotal: false }] as const,
};

export const useCatalogOverview = () => useQuery({
    ...lifecycle,
    queryKey: catalogKeys.overview,
    queryFn: ({ signal }) => requestWithSignal(signal, getOverview()),
});

export const useCatalogRecentLoads = () => useQuery({
    ...liveLoadsLifecycle,
    queryKey: catalogKeys.recentLoads,
    queryFn: ({ signal }) => requestWithSignal(signal, listRecentLoads({ limit: 10 })),
});

export const useCatalogStorage = () => useQuery({
    ...lifecycle,
    queryKey: catalogKeys.storage,
    queryFn: ({ signal }) => requestWithSignal(signal, getStorage()),
});

export const useCatalogStorageHistory = () => useQuery({
    ...lifecycle,
    queryKey: catalogKeys.storageHistory,
    queryFn: ({ signal }) => requestWithSignal(signal, getStorageHistory()),
});

export const useCatalogAssets = (params: ListAssetsData, enabled = true) => useQuery({
    ...lifecycle,
    enabled,
    queryKey: catalogKeys.assets(params),
    queryFn: ({ signal }) => requestWithSignal(signal, listAssets(params)),
});

export const useCatalogAsset = (assetId: string | undefined) => useQuery({
    ...lifecycle,
    queryKey: catalogKeys.asset(assetId),
    enabled: Boolean(assetId),
    queryFn: ({ signal }) => {
        if (!assetId) throw new Error('Asset identifier is required');
        return requestWithSignal(signal, getAsset({ assetId }));
    },
});

export const useCatalogDbtBindings = (assetId: string | undefined) => useQuery({
    ...lifecycle,
    queryKey: catalogKeys.dbtBindings(assetId),
    enabled: Boolean(assetId),
    queryFn: ({ signal }) => {
        if (!assetId) throw new Error('Asset identifier is required');
        return requestWithSignal(signal, listAssetDbtBindings({ assetId }));
    },
});

export const useCatalogDbtTelemetry = (
    assetId: string, binding: DbtAssetBinding | undefined, enabled: boolean, runId?: string,
) => useQuery({
    ...liveLoadsLifecycle,
    queryKey: catalogKeys.dbtTelemetry(assetId, binding, runId),
    enabled: enabled && Boolean(binding),
    queryFn: ({ signal }) => {
        if (!binding) throw new Error('dbt binding is required');
        return requestWithSignal(signal, getAssetDbtTelemetry({
            assetId, project: binding.project, environment: binding.environment, uniqueId: binding.unique_id, runId,
        }));
    },
});

export const useCatalogColumns = (assetId: string | undefined) => useQuery({
    ...lifecycle,
    queryKey: catalogKeys.columns(assetId),
    enabled: Boolean(assetId),
    queryFn: ({ signal }) => {
        if (!assetId) throw new Error('Asset identifier is required');
        return requestWithSignal(signal, getAssetColumns({ assetId }));
    },
});

export const useCatalogLineage = (assetId?: string, enabled = true) => {
    const snapshot = useContext(LineageSnapshotContext);
    const query = useQuery<LineageResponse | LineageRootsResponse>({
        ...lifecycle,
        queryKey: catalogKeys.lineage(assetId),
        enabled: enabled && snapshot == null,
        queryFn: ({ signal }) => assetId
            ? requestWithSignal(signal, getAssetLineage({ assetId }))
            : requestWithSignal(signal, listLineageRoots()),
    });
    if (!snapshot) {
        return query;
    }
    return {
        ...query,
        data: snapshotGraph(snapshot),
        error: null,
        isError: false as const,
        isPending: false as const,
        isLoading: false as const,
        isFetching: false as const,
        isSuccess: true as const,
        status: 'success' as const,
        fetchStatus: 'idle' as const,
    };
};

/** The exported snapshot and online panorama have the same data contract. */
export const useCatalogPanorama = () => {
    const snapshot = useContext(LineageSnapshotContext);
    const query = useQuery<LineageRootsResponse>({
        ...lifecycle,
        queryKey: [...catalogScope, 'lineage', 'panorama'],
        enabled: snapshot == null,
        queryFn: ({ signal }) => requestWithSignal(signal, listLineagePanorama()),
    });
    if (!snapshot) return query;
    return {
        ...query,
        data: snapshotGraph(snapshot),
        error: null,
        isError: false as const,
        isPending: false as const,
        isLoading: false as const,
        isFetching: false as const,
        isSuccess: true as const,
        status: 'success' as const,
        fetchStatus: 'idle' as const,
    };
};

/**
 * The panorama as the schema screens see it: schemas, tables and views with
 * their derivations. Sources, loaders and storage drop out. Schema-only
 * exports are already projected; raw exports use the same projection as online.
 */
export const useCatalogSchemaPanorama = () => {
    const snapshot = useContext(LineageSnapshotContext);
    const query = useCatalogPanorama();
    const source = query.data;
    const data = useMemo(() => {
        if (!source) return source;
        if (snapshot && !hasSourceContext(source.nodes) &&
            (source.edges.some(edge => edge.relationship_type === 'CONTAINS') ||
                source.nodes.every(node => node.asset_type === 'SCHEMA' || node.asset_type === 'DATABASE'))) return source;
        const business = businessLineageExport(source.nodes, source.edges, source.unresolved_targets);
        return { ...business, collector_freshness: source.collector_freshness };
    }, [source, snapshot]);
    return { ...query, data };
};

export const useCatalogChanges = (params: ListChangesData, enabled = true) => useQuery({
    ...lifecycle,
    queryKey: catalogKeys.changes(params),
    enabled,
    queryFn: ({ signal }) => requestWithSignal(signal, listChanges(params)),
});

export const useCatalogPeriodChanges = (days: number) => useQuery({
    ...lifecycle,
    queryKey: catalogKeys.periodChanges(days),
    queryFn: ({ signal }) => {
        // Recompute on every refetch without putting a render-time clock in the key.
        const since = new Date();
        since.setUTCDate(since.getUTCDate() - days);
        return requestWithSignal(signal, listChanges({ since: since.toISOString(), pageSize: 200 }));
    },
});

export const useCatalogLoads = (assetId: string, page: number, pageSize: number) => useQuery({
    ...liveLoadsLifecycle,
    queryKey: catalogKeys.loads(assetId, page, pageSize),
    enabled: Boolean(assetId),
    queryFn: ({ signal }) => requestWithSignal(signal, listAssetLoads({ assetId, page, pageSize, includeTotal: false })),
});

const LINEAGE_PICKER_TYPES = [
    'DBT_PROJECT', 'DBT_MODEL',
    'DATA_SOURCE', 'EXTRACTION_SOURCE', 'PROCESS', 'TABLE', 'VIEW', 'MATERIALIZED_VIEW',
    'STORAGE_LOCATION',
] as const;

export const useCatalogLineagePicker = (q: string, enabled: boolean) =>
    useCatalogAssets(
        {
            q,
            type: LINEAGE_PICKER_TYPES.join(','),
            status: 'active',
            sort: 'exact_name_first',
            pageSize: 50,
        },
        enabled && Boolean(q),
    );
