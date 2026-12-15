import assert from 'node:assert/strict';
import { test } from 'node:test';
import { atlasFocusBounds, atlasLevel, atlasObjectCount, atlasPointLabel, atlasSearch, atlasSearchScope, assetContext, buildAtlasModel, catalogWithSchemas, resolveAtlasAsset } from '../src/modules/catalog/lineageAtlasModel.ts';
import { ruCountedType } from '../src/modules/catalog/ruLabels.ts';
const n=(id,asset_type,extra={})=>({id,asset_type,name:id,display_name:id,qualified_name:id,...extra});
const e=(id,from_asset_id,to_asset_id,relationship_type)=>({id,from_asset_id,to_asset_id,relationship_type});
const s=(id,schema_name,database='dwh')=>n(id,'SCHEMA',{database,schema_name});
const t=(id,schema_name,asset_type='TABLE',database='dwh')=>n(id,asset_type,{database,schema_name});
const overlaps=(a,b)=>Math.abs(a.x-b.x)<(a.w+b.w)/2&&Math.abs(a.y-b.y)<(a.h+b.h)/2;

test('connected territories follow actual flows; disconnected schemas pack in two dimensions',()=>{
 const nodes=[s('cme','cme'),s('eex','eex'),s('market','market'),t('c','cme'),t('e','eex'),t('m','market','VIEW'),...Array.from({length:24},(_,i)=>[s('s'+i,'s'+i),t('t'+i,'s'+i)]).flat()];
 const edges=[e('1','m','c','DERIVED_FROM'),e('2','m','e','DERIVED_FROM'),e('3','cme','c','CONTAINS')];
 const model=buildAtlasModel(nodes,edges);const c=model.territoryByNode.get('c'),m=model.territoryByNode.get('m'),x=model.territoryByNode.get('e');
 assert.ok(c.x<m.x&&x.x<m.x);assert.equal(model.territoryFlows.length,2);assert.equal(model.flows.length,2);assert.equal(model.territories.length,27);
 assert.ok(new Set(model.territories.filter(t=>t.id.startsWith('s')).map(t=>t.x)).size>1);
 assert.ok(new Set(model.territories.filter(t=>t.id.startsWith('s')).map(t=>t.y)).size>1);
 for(const a of model.territories){assert.ok(a.x-a.w/2>=0&&a.y-a.h/2>=0&&a.x+a.w/2<=model.width&&a.y+a.h/2<=model.height);for(const b of model.territories)if(a!==b)assert.equal(overlaps(a,b),false);}
 const bounds=atlasFocusBounds(model,'market');assert.ok(bounds.left<=c.x&&bounds.left<=x.x&&bounds.right>=m.x);
});

test('same schema names across databases do not collapse; canonical/native routes resolve',()=>{
 const raw=[s('native','raw','one'),t('a','raw','TABLE','one'),t('b','raw','TABLE','two')];
 const projected=[s('schema:["one","raw"]','raw','one'),s('schema:["two","raw"]','raw','two')];
 const graph=catalogWithSchemas(raw,[],projected);assert.equal(graph.nodes.length,4);assert.equal(resolveAtlasAsset(graph.nodes,projected[0].id).id,'native');assert.equal(resolveAtlasAsset(projected,'native',raw[0]).id,projected[0].id);
 const model=buildAtlasModel(graph.nodes,graph.edges);assert.notEqual(model.territoryByNode.get('a'),model.territoryByNode.get('b'));
});

test('DBT and S3 membership remains separate from materialization and data flows',()=>{
 const nodes=[n('project','DBT_PROJECT'),n('package','DBT_PACKAGE'),n('model','DBT_MODEL'),n('bucket','S3_BUCKET'),n('prefix','S3_PREFIX'),n('file','S3_OBJECT'),s('db','mart'),t('view','mart','VIEW')];
 const edges=[e('1','project','package','CONTAINS'),e('2','package','model','CONTAINS'),e('3','bucket','prefix','CONTAINS'),e('4','prefix','file','CONTAINS'),e('5','model','file','READS_FROM'),e('6','model','view','WRITES_TO')];
 const model=buildAtlasModel(nodes,edges);assert.equal(model.points.size,nodes.length);assert.equal(model.flows.length,2);assert.equal(model.territoryByNode.get('model'),model.territoryByNode.get('project'));assert.equal(model.territoryByNode.get('file'),model.territoryByNode.get('bucket'));assert.equal(model.territoryFlows.length,2);assert.equal(assetContext(nodes[0]),'sources');
});

test('layout is stable across LOD and retains all individual objects and edges',()=>{
 const nodes=[s('schema','raw'),...Array.from({length:10000},(_,i)=>t('t'+i,'raw'))];const edges=nodes.slice(2).map((n,i)=>e('e'+i,n.id,'t'+i,'DERIVED_FROM'));
 const model=buildAtlasModel(nodes,edges);assert.equal(model.points.size,10001);assert.equal(model.flows.length,9999);assert.equal(model.territories.length,1);assert.equal(model.territories[0].internal,9999);assert.equal(atlasLevel(.05),'regions');assert.equal(atlasLevel(.4),'objects');assert.equal(atlasLevel(1),'labels');
 const p=model.points.get('t9999'),r=p.region;assert.ok(Math.abs(p.x-r.x)<=r.w/2&&Math.abs(p.y-r.y)<=r.h/2);
});

test('cyclic flows and malformed membership cycles terminate without fabricating flow edges',()=>{
 const nodes=[n('a','DBT_PROJECT'),n('b','DBT_MODEL'),n('c','DBT_MODEL')];const edges=[e('1','a','b','CONTAINS'),e('2','b','a','CONTAINS'),e('3','b','c','WRITES_TO'),e('4','c','b','WRITES_TO')];const model=buildAtlasModel(nodes,edges);assert.equal(model.points.size,3);assert.equal(model.flows.length,2);assert.equal(model.territoryFlows.reduce((sum,f)=>sum+f.count,0)+model.territories.reduce((sum,t)=>sum+t.internal,0),2);
});

test('hundreds of providers form metadata districts, not a single tall rank',()=>{
 const nodes=[],edges=[];
 for(let i=0;i<250;i++){
  const kind=['Энергетика','Экология','Финансы','Транспорт','Статистика'][i%5];
  nodes.push(n('source'+i,'DATA_SOURCE',{kind}),n('feed'+i,'EXTRACTION_SOURCE',{kind}),n('loader'+i,'PROCESS'));
  edges.push(e('a'+i,'source'+i,'feed'+i,'EXTRACTS_TO'),e('b'+i,'feed'+i,'loader'+i,'EXTRACTS_TO'));
 }
 nodes.push(s('mart','mart'),t('out','mart','VIEW'));
 for(let i=0;i<250;i++)edges.push(e('c'+i,'loader'+i,'out','WRITES_TO'));
 const model=buildAtlasModel(nodes,edges);
 assert.equal(model.points.size,nodes.length);assert.equal(model.flows.length,edges.length);
 assert.equal(model.districts.filter(d=>d.label.startsWith('Источники')).length,5);
 for(let i=0;i<250;i++)assert.equal(model.territoryByNode.get('source'+i),model.territoryByNode.get('feed'+i));
 assert.ok(model.width/model.height>0.35&&model.width/model.height<8,`${model.width} x ${model.height}`);
 for(const d of model.districts){for(const t of d.territories){assert.ok(Math.abs(t.x-d.x)+t.w/2<=d.w/2+.01);assert.ok(Math.abs(t.y-d.y)+t.h/2<=d.h/2+.01);}for(const other of model.districts)if(other!==d)assert.equal(overlaps(d,other),false);}
});

test('shared extraction is not assigned to an arbitrary provider',()=>{
 const nodes=[n('a','DATA_SOURCE'),n('b','DATA_SOURCE'),n('f','EXTRACTION_SOURCE')];const edges=[e('1','a','f','EXTRACTS_TO'),e('2','b','f','EXTRACTS_TO')];
 const m=buildAtlasModel(nodes,edges);assert.notEqual(m.territoryByNode.get('a'),m.territoryByNode.get('f'));assert.notEqual(m.territoryByNode.get('b'),m.territoryByNode.get('f'));assert.equal(m.flows.length,2);
});

test('search highlights actual neighbours without changing coordinates; compact scope retains real edges',()=>{
 const nodes=[n('argus','DATA_SOURCE'),n('feed','EXTRACTION_SOURCE'),n('loader','PROCESS'),n('other','DATA_SOURCE'),s('db','mart'),t('out','mart','VIEW')];
 const edges=[e('1','argus','feed','EXTRACTS_TO'),e('2','feed','loader','EXTRACTS_TO'),e('3','loader','out','WRITES_TO'),e('4','db','out','CONTAINS')];
 const m=buildAtlasModel(nodes,edges),p=m.points.get('feed'),xy=[p.x,p.y];const search=atlasSearch(m,new Set(['feed']));
 assert.deepEqual([...search.matches],['feed']);assert.deepEqual([...search.neighbours].sort(),['argus','loader']);assert.deepEqual([...search.edges].sort(),['1','2']);assert.deepEqual([p.x,p.y],xy);
 const scope=atlasSearchScope(m,search,nodes,edges);assert.deepEqual(scope.nodes.map(n=>n.id).sort(),['argus','feed','loader']);assert.deepEqual(scope.edges.map(e=>e.id),['1','2']);
});

test('missing categories stay explicit and do not recreate a tall source column',()=>{
 const nodes=[],edges=[];for(let i=0;i<300;i++){nodes.push(n('s'+i,'DATA_SOURCE'),n('f'+i,'EXTRACTION_SOURCE'));edges.push(e('e'+i,'s'+i,'f'+i,'EXTRACTS_TO'));}
 const m=buildAtlasModel(nodes,edges);assert.equal(m.districts.length,1);assert.equal(m.districts[0].label,'Источники · Без категории');assert.equal(m.districts[0].count,600);assert.equal(m.territories.length,300);assert.ok(m.width/m.height>0.5&&m.width/m.height<5);assert.ok(new Set(m.territories.map(t=>t.x)).size>10);
});


test('a selected schema has one visual identity; relation names are local to the territory',()=>{
 const schema=s('schema','sol_invest_scoring');
 const nodes=[schema,...Array.from({length:17},(_,i)=>t('t'+i,'sol_invest_scoring','TABLE'))];
 const model=buildAtlasModel(nodes,[]), territory=model.territoryByNode.get(schema.id);
 assert.equal(territory.headerAssetId,schema.id);
 assert.equal(model.points.size,18);
 assert.equal(territory.regions.length,1);
 assert.equal(territory.regions[0].nodes.length,17);
 assert.equal(model.points.get(schema.id).region,undefined);
 assert.equal(atlasSearch(model,new Set([schema.id])).territories.get(territory.id),1);
 const table={...nodes[1],display_name:'sol_invest_scoring.transactions',qualified_name:'dwh.sol_invest_scoring.transactions'};
 assert.equal(atlasPointLabel(table),'transactions');
 assert.equal(atlasPointLabel({...table,display_name:table.qualified_name}),'transactions');
 assert.equal(atlasPointLabel({...table,display_name:'other.transactions'}),'other.transactions');
 assert.equal(table.qualified_name,'dwh.sol_invest_scoring.transactions');
});

test('provider and future container headers do not duplicate tiles or discard real flows',()=>{
 const nodes=[n('provider','DATA_SOURCE'),n('feed','EXTRACTION_SOURCE'),n('project','DBT_PROJECT'),n('model','DBT_MODEL'),n('bucket','S3_BUCKET'),n('file','S3_OBJECT')];
 const edges=[e('1','provider','feed','EXTRACTS_TO'),e('2','project','model','CONTAINS'),e('3','bucket','file','CONTAINS'),e('4','model','file','READS_FROM')];
 const m=buildAtlasModel(nodes,edges);
 for(const id of ['provider','project','bucket']) {
  const t=m.territoryByNode.get(id);
  assert.equal(t.headerAssetId,id);
  assert.ok(!t.regions.some(r=>r.nodes.some(n=>n.id===id)));
  assert.equal(m.points.get(id).region,undefined);
  assert.equal(atlasSearch(m,new Set([id])).matches.size,1);
 }
 assert.equal(m.points.size,nodes.length);
 assert.equal(m.flows.length,2);
 assert.equal(m.incident.get('provider').length,1);
 assert.ok(m.points.get('feed').region);
});

test('schema title is not a second node next to its tables and views',()=>{
 const nodes=[s('inbox','inbox'),t('a','inbox'),t('b','inbox'),t('c','inbox'),t('d','inbox'),t('e','inbox'),t('v','inbox','VIEW')];
 const edges=[e('1','a','v','DERIVED_FROM')];
 const model=buildAtlasModel(nodes,edges,'schema');
 assert.equal(model.points.size,7);
 assert.equal(atlasObjectCount(model),6);
 assert.equal(model.regions.find(r=>r.type==='TABLE').nodes.length,5);
 assert.equal(model.regions.find(r=>r.type==='VIEW').nodes.length,1);
 assert.equal(model.flows.length,1);
 assert.equal(model.territoryByNode.get('inbox').headerAssetId,'inbox');
});

test('a lone source stays in the object count; a container title does not',()=>{
 const lone=buildAtlasModel([n('src','DATA_SOURCE')],[]);
 assert.equal(atlasObjectCount(lone),1);
 const nested=buildAtlasModel([n('provider','DATA_SOURCE'),n('feed','EXTRACTION_SOURCE')],[e('1','provider','feed','EXTRACTS_TO')]);
 assert.equal(nested.territoryByNode.get('provider').headerAssetId,'provider');
 assert.equal(atlasObjectCount(nested),1);
});

test('region captions agree with the count',()=>{
 assert.equal(ruCountedType('TABLE',1),'таблица');
 assert.equal(ruCountedType('TABLE',2),'таблицы');
 assert.equal(ruCountedType('TABLE',5),'таблиц');
 assert.equal(ruCountedType('VIEW',1),'представление');
 assert.equal(ruCountedType('VIEW',2),'представления');
 assert.equal(ruCountedType('VIEW',5),'представлений');
 assert.equal(ruCountedType('MATERIALIZED_VIEW',1),'мат. представление');
 assert.equal(ruCountedType('MATERIALIZED_VIEW',5),'мат. представлений');
});

test('a synthetic territory must not hide its first real object',()=>{
 const m=buildAtlasModel([n('p1','PROCESS'),n('p2','PROCESS')],[]);
 const t=m.territoryByNode.get('p1');
 assert.equal(t.headerAssetId,undefined);
 assert.equal(t.regions[0].nodes.length,2);
 assert.ok(m.points.get('p1').region);
});
