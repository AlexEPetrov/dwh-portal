// Style order matters: the steel presentation must come after every shared lineage stylesheet.
import '../components/lineageUniverse.css';
import '../components/lineageViews.css';
import '../components/lineageExplorer.css';
import LineageExplorer from '../components/LineageExplorer';
import LineageFrame from '../components/LineageFrame';
import LineageOverview from '../components/LineageOverview';
import LineageUniversePage from './LineageUniversePage';
import '../components/lineageSteel.css';

export { LineageFrame };

type ScreenProps = { portal?: boolean };

export const LineageOverviewScreen = ({ portal }: ScreenProps) => (
  <LineageFrame portal={portal}><LineageOverview /></LineageFrame>
);

export const LineageExplorerScreen = ({ portal }: ScreenProps) => (
  <LineageFrame portal={portal}><LineageExplorer /></LineageFrame>
);

export const LineageUniverseScreen = ({ portal }: ScreenProps) => (
  <LineageFrame portal={portal}>
    <div className="lineage-export-universe"><LineageUniversePage /></div>
  </LineageFrame>
);
