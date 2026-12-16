import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSchemaFlow } from '../src/modules/catalog/schemaFlowModel.ts';
const n=(id,asset_type,database,schema_name)=>({id,asset_type,database,schema_name,display_name:id,qualified_name:id});
const s=(id,db='dwh',name=id)=>n(id,'SCHEMA',db,name);
const t=(id,schema,db='dwh',type='TABLE')=>n(id,type,db,schema);
const l=(source,target,relationshipType='WRITES_TO')=>({source,target,relationshipType});
const ids=(groups)=>groups.flatMap(g=>g.items.map(n=>n.id)).sort();
const flow=(nodes,links,edges=[])=>buildSchemaFlow(nodes,edges,links,'raw');

test('all root members seed real upstream and downstream paths; technical hops do not add levels',()=>{
 const nodes=[s('raw'),s('mart'),s('final'),t('a','raw'),t('b','raw'),t('m','mart'),t('m2','mart'),t('f','final','dwh','VIEW'),n('source','DATA_SOURCE'),n('load','PROCESS'),n('dbt','DBT_MODEL')];
 const m=flow(nodes,[l('source','load'),l('load','a'),l('a','dbt'),l('dbt','m'),l('b','m2'),l('m','f')]);
 assert.deepEqual(m.members.map(n=>n.id),['a','b']);assert.deepEqual(ids(m.sources),['source']);
 assert.deepEqual(m.levels.map(x=>[x.level,ids(x.groups)]),[[1,['m','m2']],[2,['f']]]);
 assert.equal(m.consumerCount,3);
});
test('schema grouping never bridges unrelated tables, even across explicit containment links',()=>{
 const nodes=[s('raw'),s('mart'),s('final'),t('a','raw'),t('m','mart'),t('unrelated','mart'),t('f','final')];
 const m=flow(nodes,[l('a','m'),l('mart','unrelated','CONTAINS'),l('m','mart'),l('mart','unrelated'),l('unrelated','f')]);
 assert.deepEqual(m.levels.map(x=>ids(x.groups)),[['m']]);
});
test('nearest path wins; cycles terminate and never duplicate root objects',()=>{
 const nodes=[s('raw'),s('mart'),t('a','raw'),t('m','mart'),t('q','mart'),n('p','PROCESS')];
 const m=flow(nodes,[l('a','m'),l('m','q'),l('a','p'),l('p','q'),l('q','m'),l('q','a')]);
 assert.deepEqual(m.levels.map(x=>[x.level,ids(x.groups)]),[[1,['m','q']]]);
 assert.equal(m.consumerCount,2);
});
test('same schema name in different databases remains separate',()=>{
 const nodes=[s('raw','one','raw'),s('raw2','two','raw'),t('a','raw','one'),t('b','raw','two')];
 const m=flow(nodes,[l('a','b')]);assert.deepEqual(m.members.map(n=>n.id),['a']);assert.equal(m.levels[0].groups[0].schemaId,'raw2');
});
test('explicit schema membership wins even when metadata is missing',()=>{
 const nodes=[s('raw'),s('mart'),n('a','TABLE'),n('m','VIEW')];
 const edges=[{from_asset_id:'raw',to_asset_id:'a',relationship_type:'CONTAINS'},{from_asset_id:'mart',to_asset_id:'m',relationship_type:'CONTAINS'}];
 const m=flow(nodes,[l('a','m')],edges);assert.deepEqual(m.members.map(n=>n.id),['a']);assert.equal(m.levels[0].groups[0].schemaId,'mart');
});
test('sources include external upstream relations and known source nodes, not technical intermediates',()=>{
 const nodes=[s('raw'),s('up'),t('a','raw'),t('u','up'),n('s','DATA_SOURCE'),n('p','PROCESS'),n('x','EXTRACTION_SOURCE')];
 const m=flow(nodes,[l('s','p'),l('p','u'),l('u','a'),l('x','a')]);
 assert.deepEqual(ids(m.sources),['s','u','x']);assert.equal(m.consumerCount,0);
});
test('empty schema has no invented edges',()=>{
 const m=flow([s('raw'),s('other'),t('x','other')],[]);assert.equal(m.members.length,0);assert.equal(m.sourceCount,0);assert.deepEqual(m.levels,[]);
});
