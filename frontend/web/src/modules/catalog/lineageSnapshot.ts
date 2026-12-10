import type { LineageEdge, LineageNode, LineageResponse, LineageRootsResponse } from '@shared/api/generated';
import { createContext } from 'react';

/** Offline copy of one lineage response, plus a title for the downloaded file. */
export type LineageExportPayload = {
  title: string;
  asset_id: string | null;
  nodes: LineageNode[];
  edges: LineageEdge[];
  unresolved_targets: LineageResponse['unresolved_targets'];
  collector_freshness: LineageResponse['collector_freshness'];
};

export const LineageSnapshotContext = createContext<LineageExportPayload | null>(null);

/**
 * Relation ids a downloaded panorama may show.
 * Null means the opened schema shows every member it contains.
 */
export const ExportPanoramaContext = createContext<ReadonlySet<string> | null>(null);

export const snapshotGraph = (
  snapshot: LineageExportPayload,
): LineageResponse | LineageRootsResponse => {
  const graph = {
    nodes: snapshot.nodes,
    edges: snapshot.edges,
    unresolved_targets: snapshot.unresolved_targets,
    collector_freshness: snapshot.collector_freshness,
  };
  return snapshot.asset_id ? { asset_id: snapshot.asset_id, ...graph } : graph;
};
