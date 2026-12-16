import { LINEAGE_EDGE_LEGEND, LINEAGE_KINDS, lineageEdgeStyle, type LineageEdgeKind } from './lineageVisualSemantics';

export default function LineageEdgeLegend({ dark, kinds }: { dark: boolean; kinds?: readonly LineageEdgeKind[] }) {
  return <span role="group" aria-label="Типы связей" style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px 12px', fontSize: 11 }}>
    {LINEAGE_KINDS.filter(kind => kind !== 'structure' && (!kinds || kinds.includes(kind))).map(kind => {
      const style = lineageEdgeStyle(kind, dark, true);
      return <span key={kind} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
        <svg width="27" height="10" viewBox="0 0 27 10" aria-hidden="true" style={{ flex: 'none', width: 27, height: 10, stroke: 'none', fill: 'none' }}>
          <path d="M1 5 H21" style={{ stroke: style.color, strokeWidth: 2, strokeDasharray: style.dash.join(' '), fill: 'none' }}/>
          <path d="M20 1 L27 5 L20 9 Z" style={{ fill: style.color, stroke: 'none' }}/>
        </svg>{LINEAGE_EDGE_LEGEND[kind].label}
      </span>;
    })}
  </span>;
}
