/** Routes of the lineage screens inside the catalog module and the exported file. */
const id = (value: string) => encodeURIComponent(value);

export const lineagePaths = {
  /** Overview of the schemas, the landing screen. */
  overview: '/lineage',
  /** Tree + inspector + dependency graph. Without an id nothing is selected. */
  explorer: (assetId?: string | null) => (assetId ? `/lineage/${id(assetId)}` : '/lineage/explorer'),
  /** Panorama of one schema or data source: its objects and the neighbours that feed it. */
  panorama: (assetId: string) => `/lineage/panorama/${id(assetId)}`,
} as const;
