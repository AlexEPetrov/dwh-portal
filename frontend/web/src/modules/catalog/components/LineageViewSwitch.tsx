import { Link } from 'react-router-dom';
import { contextQuery, type AtlasContext } from '../lineageAtlasModel';
import { lineagePaths } from '../lineagePaths';
/** Same position and labels in both views, with an exact asset identity. */
export const atlasHref = (id?: string | null, context: AtlasContext = 'schema') => `${id ? lineagePaths.panorama(id) : lineagePaths.overview}${contextQuery(context)}`;
export const explorerHref = (id?: string | null, context: AtlasContext = 'schema') => {
    const params = new URLSearchParams(contextQuery(context));
    if (id) params.set('focus', id);
    return `${lineagePaths.explorer()}${params.size ? `?${params}` : ''}`;
};
const LineageViewSwitch = ({ view, assetId, context }: {
    view: 'atlas' | 'explorer';
    assetId?: string | null;
    context: AtlasContext;
}) => (<nav className="lineage-view-switch" aria-label="Представление происхождения данных">
    {view === 'atlas' ? <span aria-current="page">Атлас</span> : <Link to={atlasHref(assetId, context)}>Атлас</Link>}
    {view === 'explorer' ? <span aria-current="page">Проводник</span> : <Link to={explorerHref(assetId, context)}>Проводник</Link>}
  </nav>);
export default LineageViewSwitch;
