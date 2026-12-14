import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildOverviewModel, buildSourceOverviewModel, initialOverviewSchema, SCHEMA_BOX } from '../src/modules/catalog/lineageOverviewModel.ts';
import { buildPanoramaModel, panoramaLevel, scopeSchemaFlow, flowRanks, scopePanorama, sourceRoots } from '../src/modules/catalog/lineagePanoramaModel.ts';

const node = (id, asset_type, extra = {}) => ({ id, asset_type, name: id, display_name: id, qualified_name: id, ...extra });
const edge = (id, from_asset_id, to_asset_id, relationship_type) => ({ id, from_asset_id, to_asset_id, relationship_type });
const ids = (graph) => graph.nodes.map((n) => n.id).sort();

test('source panorama follows actual downstream flows and excludes other sources and siblings', () => {
  const nodes = [node('source', 'DATA_SOURCE'), node('other', 'DATA_SOURCE'), node('ext', 'EXTRACTION_SOURCE'), node('storage', 'STORAGE_LOCATION'), node('load', 'PROCESS'), node('table', 'TABLE'), node('view', 'VIEW'), node('schema', 'SCHEMA'), node('sibling', 'TABLE')];
  const edges = [edge('1', 'source', 'ext', 'EXTRACTS_TO'), edge('2', 'ext', 'storage', 'EXTRACTS_TO'), edge('3', 'load', 'storage', 'READS_FROM'), edge('4', 'load', 'table', 'WRITES_TO'), edge('5', 'view', 'table', 'DERIVED_FROM'), edge('6', 'other', 'table', 'EXTRACTS_TO'), edge('7', 'schema', 'table', 'CONTAINS'), edge('8', 'schema', 'sibling', 'CONTAINS')];
  const original = structuredClone({ nodes, edges });
  const result = scopePanorama(nodes, edges, 'source', 'downstream');
  assert.deepEqual(ids(result), ['ext', 'load', 'schema', 'source', 'storage', 'table', 'view']);
  assert.equal(result.edges.length, 6);
  assert.deepEqual({ nodes, edges }, original);
  assert.deepEqual(ids(scopePanorama(nodes, edges, 'absent', 'both')), []);
});

test('orphan extraction roots remain visible without duplicating owned extractions', () => {
  const nodes = [node('src', 'DATA_SOURCE'), node('owned', 'EXTRACTION_SOURCE'), node('orphan', 'EXTRACTION_SOURCE')];
  assert.deepEqual(sourceRoots(nodes, [edge('1', 'src', 'owned', 'EXTRACTS_TO')]).map((n) => n.id), ['src', 'orphan']);
});

test('both directions are independent; shared upstream does not bring unrelated consumers', () => {
  const nodes = ['a', 'b', 'c', 'd'].map((id) => node(id, 'TABLE'));
  const edges = [edge('1', 'b', 'a', 'DERIVED_FROM'), edge('2', 'c', 'b', 'DERIVED_FROM'), edge('3', 'd', 'a', 'DERIVED_FROM')];
  assert.deepEqual(ids(scopePanorama(nodes, edges, 'b', 'both')), ['a', 'b', 'c']);
});

test('cycles terminate and keep real direction; membership is not counted as a flow', () => {
  const nodes = [node('a', 'TABLE'), node('b', 'VIEW'), node('s', 'SCHEMA')];
  const edges = [edge('1', 'b', 'a', 'DERIVED_FROM'), edge('2', 'a', 'b', 'DERIVED_FROM'), edge('3', 's', 'a', 'CONTAINS')];
  const result = scopePanorama(nodes, edges, 'a', 'downstream');
  assert.deepEqual(ids(result), ['a', 'b', 's']);
  const model = buildPanoramaModel(result.nodes, result.edges);
  assert.equal(model.flows.length, 2);
  assert.equal(model.flows.some((flow) => flow.edge.relationship_type === 'CONTAINS'), false);
  assert.ok(model.flows.some((link) => link.from.node.id === 'a' && link.to.node.id === 'b'));
  assert.ok(model.flows.some((link) => link.from.node.id === 'b' && link.to.node.id === 'a'));
});

test('same-named schemas are separate; aggregate counts equal underlying edges', () => {
  const nodes = [node('a', 'TABLE', { database: 'one', schema_name: 'raw' }), node('b', 'TABLE', { database: 'two', schema_name: 'raw' }), node('c', 'VIEW', { database: 'two', schema_name: 'raw' })];
  const edges = [edge('1', 'c', 'a', 'DERIVED_FROM'), edge('2', 'c', 'b', 'DERIVED_FROM')];
  const model = buildPanoramaModel(nodes, edges);
  assert.notEqual(model.points.get('a').region.id, model.points.get('b').region.id);
  assert.equal(model.aggregate.reduce((sum, link) => sum + link.count, 0), 2);
  assert.equal(model.regions.length, 3);
  for (const group of model.regions) assert.ok(group.x + group.w/2 <= model.width && group.y + group.h/2 <= model.height);
});

test('unknown future types survive projection; explicit nested owners are preserved', () => {
  const nodes = [node('project', 'DBT_PROJECT'), node('package', 'DBT_PACKAGE'), node('model', 'DBT_MODEL'), node('other', 'DBT_MODEL'), node('table', 'TABLE')];
  const edges = [edge('1', 'project', 'package', 'CONTAINS'), edge('2', 'package', 'model', 'CONTAINS'), edge('3', 'package', 'other', 'CONTAINS'), edge('4', 'model', 'table', 'WRITES_TO')];
  const result = scopePanorama(nodes, edges, 'model', 'both');
  assert.deepEqual(ids(result), ['model', 'package', 'project', 'table']);
  const model = buildPanoramaModel(result.nodes, result.edges);
  assert.ok(model.regions.some((group) => group.type === 'DBT_MODEL'));
  assert.equal(model.flows.length, 1);
  assert.deepEqual(ids(scopePanorama(nodes, edges, 'project', 'both', true)), ['model', 'other', 'package', 'project', 'table']);
});

test('large groups keep a position for every object at every level', () => {
  const nodes = Array.from({ length: 1000 }, (_, i) => node(`t${i}`, 'TABLE', { database: 'db', schema_name: 'raw' }));
  const model = buildPanoramaModel(nodes, []);
  assert.equal(model.regions.length, 1);
  assert.equal(model.regions[0].nodes.length, 1000);
  assert.equal(model.points.size, 1000);
  assert.equal(new Set([...model.points.values()].map(p=>`${p.x},${p.y}`)).size, 1000);
});


test('overview ranks collapse cycles and preserve long chains without runaway ranks', () => {
  const links = [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }, { from: 'b', to: 'c' }, { from: 'c', to: 'd' }];
  assert.deepEqual([...flowRanks(['a', 'b', 'c', 'd'], links).values()], [0, 0, 1, 2]);
  const chain = Array.from({ length: 10000 }, (_, i) => String(i));
  assert.equal(flowRanks(chain, chain.slice(1).map((to, i) => ({ from: chain[i], to }))).get('9999'), 9999);
});


test('source layout follows flow ranks rather than asset type order', () => {
  const nodes = [node('src', 'DATA_SOURCE'), node('proc', 'PROCESS'), node('bucket', 'STORAGE_LOCATION'), node('table', 'TABLE'), node('schema', 'SCHEMA')];
  const edges = [edge('1', 'src', 'proc', 'EXTRACTS_TO'), edge('2', 'proc', 'bucket', 'WRITES_TO'), edge('3', 'bucket', 'table', 'EXTRACTS_TO'), edge('4', 'schema', 'table', 'CONTAINS')];
  const model = buildPanoramaModel(nodes, edges, 'flow');
  const x = (id) => model.points.get(id).x;
  assert.ok(x('src') < x('proc') && x('proc') < x('bucket') && x('bucket') < x('table'));
  assert.equal(x('schema'), x('table'));
});


test('overview expands for long chains, and same-column cycle routes remain visible', () => {
  const nodes = [], edges = [];
  for (let i = 0; i < 12; i += 1) {
    nodes.push(node(`s${i}`, 'SCHEMA', { database: 'db', schema_name: `s${i}` }), node(`t${i}`, 'TABLE', { database: 'db', schema_name: `s${i}` }));
    if (i) edges.push(edge(`e${i}`, `t${i}`, `t${i - 1}`, 'DERIVED_FROM'));
  }
  const model = buildOverviewModel(nodes, edges);
  assert.ok(model.width > 1000);
  const xs = [...new Set(model.schemas.map((box) => box.x))].sort((a, b) => a - b);
  assert.ok(xs.slice(1).every((x, i) => x - xs[i] > SCHEMA_BOX.width));
  assert.equal(model.routes.length, 11);
  const cycle = buildOverviewModel(nodes.slice(0, 4), [edge('a', 't0', 't1', 'DERIVED_FROM'), edge('b', 't1', 't0', 'DERIVED_FROM')]);
  assert.equal(cycle.schemas[0].x, cycle.schemas[1].x);
  assert.equal(cycle.routes.length, 2);
  assert.ok(initialOverviewSchema(cycle));
});

test('source overview includes orphan extractions and distinguishes databases with same schema name', () => {
  const nodes = [node('src', 'DATA_SOURCE'), node('orphan', 'EXTRACTION_SOURCE'), node('owned', 'EXTRACTION_SOURCE'), node('t1', 'TABLE', { database: 'db1', schema_name: 'raw' }), node('t2', 'TABLE', { database: 'db2', schema_name: 'raw' })];
  const edges = [edge('a', 'src', 'owned', 'EXTRACTS_TO'), edge('b', 'owned', 't1', 'EXTRACTS_TO'), edge('c', 'orphan', 't2', 'EXTRACTS_TO')];
  const model = buildSourceOverviewModel(nodes, edges);
  assert.equal(model.schemas.filter((box) => box.node.asset_type === 'EXTRACTION_SOURCE').length, 1);
  assert.ok(model.schemas.some((box) => box.label === 'db1.raw'));
  assert.ok(model.schemas.some((box) => box.label === 'db2.raw'));
  assert.equal(model.links.length, 2);
});

 test('reference schema rows align tables and views; schema is an anchor, not a flow region', () => {
 const schema=node('s','SCHEMA',{database:'db',schema_name:'raw'}), table=node('t','TABLE',{database:'db',schema_name:'raw'}), view=node('v','VIEW',{database:'db',schema_name:'raw'});
 const model=buildPanoramaModel([schema,table,view],[edge('1','s','t','CONTAINS'),edge('2','v','t','DERIVED_FROM')],'schema','s');
 assert.equal(model.anchors.length,1);assert.equal(model.regions.length,2);assert.equal(model.flows.length,1);
 assert.equal(model.points.get('t').region.y,model.points.get('v').region.y);
 assert.ok(model.points.get('s').x<model.points.get('t').x && model.points.get('t').x<model.points.get('v').x);
 assert.equal(model.incident.get('v')[0].from.node.id,'t');
 });
 test('semantic zoom changes level, not the graph',()=>{
 assert.equal(panoramaLevel(.01),'regions');assert.equal(panoramaLevel(.2),'objects');assert.equal(panoramaLevel(1),'labels');
 });
 test('100k assets retain distinct coordinates, with exact edge lookup',()=>{
 const nodes=Array.from({length:100000},(_,i)=>node(`t${i}`,'TABLE',{database:'db',schema_name:'raw'}));
 const model=buildPanoramaModel(nodes,[edge('last','t99999','t0','DERIVED_FROM')]);
 assert.equal(model.points.size,100000);assert.equal(model.regions[0].internal,1);assert.equal(model.incident.get('t99999').length,1);
 });

test('schema opened from source view preserves the raw source and downstream context', () => {
    const schema = node('projected-schema', 'SCHEMA', {database:'db', schema_name:'raw'});
    const nodes = [node('src','DATA_SOURCE'), node('t','TABLE',{database:'db',schema_name:'raw'}), node('v','VIEW',{database:'db',schema_name:'mart'}), node('unrelated','TABLE',{database:'other',schema_name:'raw'})];
    const edges = [edge('1','src','t','EXTRACTS_TO'), edge('2','v','t','DERIVED_FROM')];
    const graph = scopeSchemaFlow(nodes,edges,schema);
    assert.deepEqual(ids(graph),['projected-schema','src','t','v']);
    assert.equal(graph.edges.length,2);
    assert.equal(graph.rootId,'projected-schema');
});

test('two table-to-view flows in a small schema get separate visible lanes', () => {
    const extra = { database:'dwh', schema_name:'src_eex' };
    const nodes = [node('s','SCHEMA',extra),node('t1','TABLE',extra),node('t2','TABLE',extra),node('v1','VIEW',extra),node('v2','VIEW',extra)];
    const model = buildPanoramaModel(nodes,[edge('1','v1','t1','DERIVED_FROM'),edge('2','v2','t2','DERIVED_FROM')],'schema','s');
    assert.equal(model.flows.length,2);
    assert.notEqual(model.points.get('t1').y,model.points.get('t2').y);
    assert.equal(model.points.get('t1').y,model.points.get('v1').y);
    assert.equal(model.points.get('t2').y,model.points.get('v2').y);
});
