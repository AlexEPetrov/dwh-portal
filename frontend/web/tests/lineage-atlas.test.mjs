import assert from 'node:assert/strict';
import { test } from 'node:test';
import { atlasFocusBounds, atlasLevel, assetContext, buildAtlasModel, catalogWithSchemas, resolveAtlasAsset } from '../src/modules/catalog/lineageAtlasModel.ts';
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
