import LineageExplorer from '../components/LineageExplorer';
import '../components/lineageExplorer.css';
import LineageFrame from '../components/LineageFrame';
import '../components/lineageViews.css';
import LineagePanoramaPage from './LineagePanoramaPage';
// Existing explorer/object-card styling; the Atlas owns its styles.
import '../components/lineageMaps.css';
import '../components/lineageNight.css';
import '../components/lineageSteel.css';

export { LineageFrame };

type ScreenProps = { portal?: boolean };

export const LineageOverviewScreen = ({ portal }: ScreenProps) => (
  <LineageFrame portal={portal}><LineagePanoramaPage /></LineageFrame>
);

export const LineageExplorerScreen = ({ portal }: ScreenProps) => (
  <LineageFrame portal={portal} followTheme><LineageExplorer /></LineageFrame>
);

// Keep the existing exported name for the two route registries; no Universe scene is mounted.
export const LineageUniverseScreen = ({ portal }: ScreenProps) => (
  <LineageFrame portal={portal}><LineagePanoramaPage /></LineageFrame>
);
