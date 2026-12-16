import { theme } from 'antd';
import { useContext, type CSSProperties } from 'react';
import { Link } from 'react-router-dom';
import { atlasHref, catalogViews, explorerHref, registryHref, type CatalogContext, type CatalogView } from '../catalogViewNavigation';
import { LineageSnapshotContext } from '../lineageSnapshot';
import './catalogViewSwitch.css';

export { atlasHref, explorerHref } from '../catalogViewNavigation';

export const CatalogViewTitle = ({ view }: { view: CatalogView }) => {
  const item = catalogViews.find(entry => entry.id === view)!;
  return <div className="catalog-view-title">
    <div><strong>Каталог данных</strong><span aria-hidden="true"> / </span><h1>{item.label}</h1></div>
    <small>{item.description}</small>
  </div>;
};

const CatalogViewSwitch = ({ view, assetId, context = 'schema' }: {
  view: CatalogView;
  assetId?: string | null;
  context?: CatalogContext;
}) => {
  const snapshot = useContext(LineageSnapshotContext);
  const { token } = theme.useToken();
  const destinations = {
    registry: registryHref(assetId, context),
    explorer: explorerHref(assetId, context),
    atlas: atlasHref(assetId, context),
  };
  return <nav className="catalog-view-switch" aria-label="Представление каталога" style={{
    '--cv-bg': token.colorBgContainer, '--cv-border': token.colorBorder,
    '--cv-ink': token.colorText, '--cv-hover': token.colorFillSecondary,
    '--cv-active': token.colorPrimary, '--cv-on-active': token.colorTextLightSolid,
  } as CSSProperties}>
    {catalogViews.filter(item => !snapshot || item.id !== 'registry').map(item =>
      item.id === view ? <span key={item.id} aria-current="page">{item.label}</span>
        : <Link key={item.id} to={destinations[item.id]}>{item.label}</Link>)}
  </nav>;
};
export default CatalogViewSwitch;
