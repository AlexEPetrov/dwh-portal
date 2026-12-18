import { Alert, Button, Spin } from 'antd';
import { useNavigate } from 'react-router-dom';
import { lineagePaths } from '../lineagePaths';
import { useCatalogLineage } from '../queries';
import LineageFrame from './LineageFrame';
import SteelLineageGraph from './SteelLineageGraph';
import './lineageExplorer.css';
import './lineageNight.css';
import './lineageSteel.css';
import './lineageViews.css';

/** Dependencies of one object inside its card; the explorer opens the full picture. */
const LineageObjectTab = ({ assetId, title }: { assetId: string; title: string }) => {
  const navigate = useNavigate();
  const query = useCatalogLineage(assetId);
  const lineage = query.isError ? undefined : query.data;
  if (query.isError) {
    return <Alert type="error" showIcon message="Не удалось загрузить связи объекта" description={query.error?.message} />;
  }
  if (!lineage) return <Spin style={{ display: 'block', margin: '48px auto' }} />;
  return (
    <div style={{ height: 560 }}>
      <LineageFrame followTheme>
        <div className="lineage-export-graph" style={{ height: '100%' }}>
          <div className="modern-graph-head">
            <div>
              <div className="modern-eyebrow">Связи данных</div>
              <strong>{title}</strong>
            </div>
            <Button size="small" onClick={() => navigate(lineagePaths.explorer(assetId))}>Открыть в проводнике</Button>
          </div>
          <div className="lineage-map-pane is-fill">
            <SteelLineageGraph
              nodes={lineage.nodes}
              edges={lineage.edges}
              selectedAssetId={assetId}
              onFocusNode={(id) => navigate(lineagePaths.explorer(id))}
            />
          </div>
        </div>
      </LineageFrame>
    </div>
  );
};

export default LineageObjectTab;
