import type { ModuleRegistration } from '@asset-management/app-shell/plugin';
import { RouteSuspense } from '@asset-management/app-shell/routing';
import { lazy, type ReactNode } from 'react';
import { Navigate, useParams } from 'react-router-dom';
import { lineagePaths } from './lineagePaths';
import menu from './menu';

const OverviewPage = lazy(() => import('./pages/OverviewPage'));
const ObjectsPage = lazy(() => import('./pages/ObjectsPage'));
const ObjectDetailPage = lazy(() => import('./pages/ObjectDetailPage'));
const StoragePage = lazy(() => import('./pages/StoragePage'));
const LineageOverviewScreen = lazy(() => import('./pages/LineageScreens').then((m) => ({ default: m.LineageOverviewScreen })));
const LineageExplorerScreen = lazy(() => import('./pages/LineageScreens').then((m) => ({ default: m.LineageExplorerScreen })));
const LineageUniverseScreen = lazy(() => import('./pages/LineageScreens').then((m) => ({ default: m.LineageUniverseScreen })));
const ChangesPage = lazy(() => import('./pages/ChangesPage'));

/** Public catalog landing page; consumers need not import catalog internals. */
export function CatalogHomePage() {
  return <RouteSuspense><OverviewPage /></RouteSuspense>;
}

const LegacyUniverseRedirect = () => {
  const { assetId } = useParams<{ assetId: string }>();
  return <Navigate to={assetId ? lineagePaths.panorama(assetId) : lineagePaths.overview} replace />;
};

const wrap = (el: ReactNode) => <RouteSuspense>{el}</RouteSuspense>;

const routes: ModuleRegistration['routes'] = () => [
  { path: '/overview', element: wrap(<OverviewPage />) },
  { path: '/objects', element: wrap(<ObjectsPage />) },
  { path: '/objects/:assetId', element: wrap(<ObjectDetailPage />) },
  { path: '/storage', element: wrap(<StoragePage />) },
  { path: '/lineage', element: wrap(<LineageOverviewScreen portal />) },
  { path: '/lineage/explorer', element: wrap(<LineageExplorerScreen portal />) },
  { path: '/lineage/panorama/:assetId', element: wrap(<LineageUniverseScreen portal />) },
  // The former Universe screens: the mixed list is gone, a per-object link keeps working.
  { path: '/lineage/universe', element: <Navigate to={lineagePaths.overview} replace /> },
  { path: '/lineage/universe/:assetId', element: <LegacyUniverseRedirect /> },
  { path: '/lineage/:assetId', element: wrap(<LineageExplorerScreen portal />) },
  { path: '/changes', element: wrap(<ChangesPage />) },
];

export default {
  id: 'catalog',
  enabled: true,
  order: 20,
  menu,
  routes,
} satisfies ModuleRegistration;
