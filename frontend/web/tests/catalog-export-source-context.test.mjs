import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasSourceContext, includeExportSources } from '../src/modules/catalog/catalogExportScope.ts';
import { schemaSelectionExport } from '../src/modules/catalog/lineageExport.ts';
import { scopeCatalogExport } from '../src/modules/catalog/catalogGraphExport.ts';

const node = (id, asset_type, schema_name = null) => ({
  id, asset_type, name: id, display_name: id, qualified_name: id,
  database: schema_name ? 'dwh' : null, schema_name,
});
const edge = (id, from_asset_id, to_asset_id, relationship_type) => ({ id, from_asset_id, to_asset_id, relationship_type });
const a = node('a', 'TABLE', 'inbox');
const b = node('b', 'TABLE', 'other');
const v = node('v', 'VIEW', 'mart');
const isolated = node('isolated', 'TABLE', 'inbox');
const provider = node('provider', 'DATA_SOURCE');
const extraction = node('extract', 'EXTRACTION_SOURCE');
const loader = node('loader', 'PROCESS');
const unrelated = node('unrelated', 'DATA_SOURCE');
const storage = node('storage', 'STORAGE_LOCATION');
const schema = node('native-schema', 'SCHEMA', 'inbox');
const fixture = {
  nodes: [a, b, v, isolated, provider, extraction, loader, unrelated, storage, schema],
  edges: [edge('pe', 'provider', 'extract', 'EXTRACTS_TO'), edge('el', 'extract', 'loader', 'EXTRACTS_TO'),
    edge('la', 'loader', 'a', 'WRITES_TO'), edge('lb', 'loader', 'b', 'WRITES_TO'),
    edge('ub', 'unrelated', 'b', 'EXTRACTS_TO'), edge('ls', 'loader', 'storage', 'WRITES_TO'),
    edge('va', 'v', 'a', 'DERIVED_FROM')],
  unresolved_targets: [{ asset_id: 'a', qualified_name: 'a' }, { asset_id: 'b', qualified_name: 'b' }],
  collector_freshness: [],
};
const ids = (graph) => graph.nodes.map(n => n.id).sort();
const flows = (graph) => graph.edges.filter(e => e.relationship_type !== 'CONTAINS').map(e => e.id).sort();

// The toggle is a property of the embedded snapshot, not the current projection.
test('database-only snapshots do not offer a source view', () => {
  assert.equal(hasSourceContext([node('db', 'DATABASE'), schema, a, v, node('mv', 'MATERIALIZED_VIEW')]), false);
  assert.equal(hasSourceContext([]), false);
});
test('each technical asset kind enables the source context', () => {
  for (const n of [provider, extraction, loader, storage]) assert.equal(hasSourceContext([a, n]), true);
});
test('expanding a selected table includes real upstream nodes but not siblings', () => {
  const result = includeExportSources(fixture, [a]);
  assert.deepEqual(ids(result), ['a', 'extract', 'loader', 'provider']);
  assert.deepEqual(flows(result), ['el', 'la', 'pe']);
  assert.deepEqual(result.unresolved_targets.map(t => t.asset_id), ['a']);
});
test('a projected schema maps back to its native schema, without duplicate nodes', () => {
  const result = includeExportSources(fixture, [{ ...schema, id: 'schema:virtual' }, a, isolated]);
  assert.deepEqual(ids(result), ['a', 'extract', 'isolated', 'loader', 'native-schema', 'provider']);
});
test('registry partial schema keeps only selected DB members and their source evidence', () => {
  const result = schemaSelectionExport(fixture.nodes, fixture.edges, fixture.unresolved_targets,
    [{ database: 'dwh', schema: 'inbox', onlyIds: ['a'] }]);
  assert.deepEqual(result.nodes.filter(n => n.asset_type === 'TABLE').map(n => n.id), ['a']);
  assert.equal(hasSourceContext(result.nodes), true);
  assert.deepEqual(flows(result), ['el', 'la', 'pe']);
  assert.equal(result.nodes.filter(n => n.asset_type === 'SCHEMA').length, 1);
});
test('registry whole schema preserves isolated members and raw source relationships', () => {
  const result = schemaSelectionExport(fixture.nodes, fixture.edges, [], [{ database: 'dwh', schema: 'inbox' }]);
  assert.deepEqual(result.nodes.filter(n => n.asset_type === 'TABLE').map(n => n.id).sort(), ['a', 'isolated']);
  assert.deepEqual(flows(result), ['el', 'la', 'pe']);
});
test('explicit source selection includes its downstream relations and storage', () => {
  const result = schemaSelectionExport(fixture.nodes, fixture.edges, [], [], ['provider']);
  for (const id of ['provider', 'extract', 'loader', 'storage', 'a', 'b', 'v']) assert.ok(ids(result).includes(id));
  assert.ok(!ids(result).includes('isolated'));
  assert.ok(flows(result).includes('va'));
});
test('empty schema remains visible and has no source context', () => {
  const result = schemaSelectionExport(fixture.nodes, fixture.edges, [], [{ database: 'dwh', schema: 'empty' }]);
  assert.equal(result.nodes.length, 1);
  assert.equal(result.nodes[0].asset_type, 'SCHEMA');
  assert.equal(hasSourceContext(result.nodes), false);
});
test('Atlas/Explorer full export retains raw graph and selected export retains provenance', () => {
  assert.deepEqual(ids(scopeCatalogExport(fixture)), ids(fixture));
  const result = scopeCatalogExport(fixture, a);
  assert.ok(ids(result).includes('provider'));
  assert.ok(!ids(result).includes('b'));
  assert.ok(flows(result).includes('va'));
});
