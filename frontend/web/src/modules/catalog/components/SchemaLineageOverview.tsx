import type { LineageEdge, LineageNode } from '@shared/api/generated';
import { useMemo, useState } from 'react';
import { buildSchemaFlow, type SchemaFlowGroup } from '../schemaFlowModel';
import { ruCardType } from '../ruLabels';
import { buildFlowEdges } from './lineageFlow';
import './schemaLineageOverview.css';

type Props = { nodes: LineageNode[]; edges: LineageEdge[]; schemaId: string; onOpenAsset: (id: string) => void };
const name = (n: LineageNode) => {
  const prefix = n.schema_name ? `${n.schema_name}.` : '';
  const full = n.database && prefix ? `${n.database}.${prefix}` : '';
  return full && n.display_name.startsWith(full) ? n.display_name.slice(full.length)
    : prefix && n.display_name.startsWith(prefix) ? n.display_name.slice(prefix.length) : n.display_name;
};
const AssetRows = ({ items, onOpen }: { items: LineageNode[]; onOpen: (id: string) => void }) => {
  const [limit, setLimit] = useState(15);
  return <div className="sf-rows">{items.slice(0,limit).map(n => <button type="button" key={n.id} className="sf-asset" onClick={()=>onOpen(n.id)} title={n.qualified_name}><span>{name(n)}</span><small>{ruCardType(n.asset_type)}</small></button>)}
    {items.length > limit && <button type="button" className="sf-more" onClick={()=>setLimit(n=>n+30)}>Показать ещё · {items.length-limit}</button>}
  </div>;
};
const Groups = ({ groups, onOpen }: { groups: SchemaFlowGroup[]; onOpen: (id:string)=>void }) => <>{groups.map(g => <section className="sf-group" key={g.key}>
  <div className="sf-group-head">{g.schemaId ? <button type="button" onClick={()=>onOpen(g.schemaId!)} title="Открыть схему">{g.label}</button> : <strong>{g.key.startsWith('type:') ? ruCardType(g.label) : g.label}</strong>}<span>{g.items.length}</span></div>
  <AssetRows items={g.items} onOpen={onOpen}/>
</section>)}</>;

export default function SchemaLineageOverview({nodes,edges,schemaId,onOpenAsset}:Props) {
  const model=useMemo(()=>buildSchemaFlow(nodes,edges,buildFlowEdges(nodes,edges),schemaId),[nodes,edges,schemaId]);
  const [depth,setDepth]=useState(2);
  const maxDepth=model.levels[model.levels.length-1]?.level??0;
  const shownDepth=Math.max(2,Math.min(depth,maxDepth));
  const empty=(text:string)=><p className="sf-empty">{text}</p>;
  return <section className="sf-overview" aria-label="Источники и потребители схемы">
    <header className="sf-summary"><div><strong>Потоки данных схемы</strong><p>По известным зависимостям объектов · уровни по ближайшему пути</p></div><div className="sf-totals"><span><b>{model.sourceCount}</b> источников и входных объектов</span><span><b>{model.members.length}</b> объектов схемы</span><span><b>{model.consumerCount}</b> потребителей</span></div></header>
    <div className="sf-scroll"><div className="sf-columns" style={{gridTemplateColumns:`repeat(${2+shownDepth}, minmax(205px, 1fr))`}}>
      <section className="sf-column"><h3>Источники <span>{model.sourceCount}</span></h3><p>Откуда поступают данные</p>{model.sources.length ? <Groups groups={model.sources} onOpen={onOpenAsset}/> : empty('Известных источников нет')}</section>
      <section className="sf-column sf-root"><h3>Выбранная схема</h3><p>Таблицы и представления</p><section className="sf-group"><div className="sf-group-head"><strong>{[model.root?.database,model.root?.schema_name].filter(Boolean).join('.')||model.root?.display_name}</strong><span>{model.members.length}</span></div><AssetRows items={model.members} onOpen={onOpenAsset}/></section></section>
      {Array.from({length:shownDepth},(_,i)=>{const level=i+1;const column=model.levels.find(l=>l.level===level);return <section className="sf-column" key={level}><h3>Потребители {level} <span>{column?.count??0}</span></h3><p>{level===1?'Первый внешний объект':'Следующий уровень объектов'}</p>{column?.groups.length?<Groups groups={column.groups} onOpen={onOpenAsset}/>:empty('Известных потребителей нет')}</section>})}
    </div></div>
    <footer className="sf-footer"><span>Технические промежуточные узлы не увеличивают уровень. Группировка по схемам не означает связь каждого объекта с каждым.</span>{maxDepth>2&&<button type="button" className="sf-more" onClick={()=>setDepth(depth>=maxDepth?2:maxDepth)}>{depth>=maxDepth?'Свернуть до двух уровней':`Все уровни · ${maxDepth}`}</button>}</footer>
  </section>;
}
