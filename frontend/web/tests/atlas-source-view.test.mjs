import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scopeSourceAtlas } from '../src/modules/catalog/catalogExportScope.ts';

const node = (id, asset_type, schema_name = null, database = schema_name ? 'dwh' : null) => ({
  id, asset_type, schema_name, database, name: id, display_name: id, qualified_name: id,
});
const edge = (id, from_asset_id, to_asset_id, relationship_type) => ({ id, from_asset_id, to_asset_id, relationship_type });
const ids = graph => graph.nodes.map(n => n.id).sort();
const source = node('source', 'DATA_SOURCE');
const extraction = node('extract', 'EXTRACTION_SOURCE');
const process = node('loader', 'PROCESS');
const storage = node('storage', 'STORAGE_LOCATION');
const inbox = node('inbox', 'SCHEMA', 'inbox');
const sys = node('sys', 'SCHEMA', 'sys');
const pub = node('public', 'SCHEMA', 'public');
const a = node('a', 'TABLE', 'inbox');
const sibling = node('sibling', 'TABLE', 'inbox');
const v = node('v', 'VIEW', 'sys');
const detached = node('detached', 'TABLE', 'public');
const detachedView = node('detached-view', 'VIEW', 'public');
const fixture = {
  nodes: [source, extraction, process, storage, inbox, sys, pub, a, sibling, v, detached, detachedView],
  edges: [edge('se', 'source', 'extract', 'EXTRACTS_TO'), edge('ep', 'extract', 'loader', 'EXTRACTS_TO'),
    edge('ps', 'loader', 'storage', 'WRITES_TO'), edge('pa', 'loader', 'a', 'WRITES_TO'),
    edge('va', 'v', 'a', 'DERIVED_FROM'), edge('ia', 'inbox', 'a', 'CONTAINS'),
    edge('is', 'inbox', 'sibling', 'CONTAINS'), edge('pd', 'public', 'detached', 'CONTAINS'),
    edge('dv', 'detached-view', 'detached', 'DERIVED_FROM')],
};

test('source view retains only real chains and their schemas, not disconnected DB islands', () => {
  const result = scopeSourceAtlas(fixture);
  assert.deepEqual(ids(result), ['a', 'extract', 'inbox', 'loader', 'source', 'storage', 'sys', 'v']);
  assert.deepEqual(result.edges.map(e => e.id).sort(), ['ep', 'ia', 'pa', 'ps', 'se', 'va']);
});
test('schema ownership does not pull in a sibling table or its dependents', () => {
  const extra = node('other-view', 'VIEW', 'inbox');
  const result = scopeSourceAtlas({ nodes: [...fixture.nodes, extra], edges: [...fixture.edges, edge('ov', 'other-view', 'sibling', 'DERIVED_FROM')] });
  assert.ok(!ids(result).includes('sibling'));
  assert.ok(!ids(result).includes('other-view'));
});
test('process reads are kept, including upstream table and schema', () => {
  const result = scopeSourceAtlas({ nodes: [process, pub, detached], edges: [edge('read', 'loader', 'detached', 'READS_FROM')] });
  assert.deepEqual(ids(result), ['detached', 'loader', 'public']);
});
test('only structural ownership cannot establish a source flow', () => {
  const result = scopeSourceAtlas({ nodes: [source, pub, detached], edges: [edge('c', 'source', 'public', 'CONTAINS'), edge('b', 'source', 'detached', 'BELONGS_TO'), edge('p', 'source', 'detached', 'PARENT_OF')] });
  assert.deepEqual(ids(result), ['source']);
  assert.deepEqual(result.edges, []);
});
test('unresolved target retains its original identity and unspecified schema bucket', () => {
  const unresolved = { ...node('missing', 'TABLE'), unresolved: true };
  const unspecified = node('schema:unspecified', 'SCHEMA');
  const result = scopeSourceAtlas({ nodes: [process, unresolved, unspecified, pub, detached], edges: [edge('write', 'loader', 'missing', 'WRITES_TO')] });
  assert.deepEqual(ids(result), ['loader', 'missing', 'schema:unspecified']);
  assert.equal(result.nodes.find(n => n.id === 'missing').unresolved, true);
});
test('schema keys include database; equal schema names do not cross DB boundaries', () => {
  const other = node('other-db-inbox', 'SCHEMA', 'inbox', 'other');
  const result = scopeSourceAtlas({ nodes: [process, a, inbox, other], edges: [edge('write', 'loader', 'a', 'WRITES_TO')] });
  assert.deepEqual(ids(result), ['a', 'inbox', 'loader']);
});
test('technical-only and database-only inputs are supported', () => {
  assert.deepEqual(ids(scopeSourceAtlas({ nodes: [process, storage], edges: [] })), ['loader', 'storage']);
  assert.deepEqual(scopeSourceAtlas({ nodes: [pub, detached], edges: [] }), { nodes: [], edges: [] });
});
test('projection never mutates or removes content from the original export payload', () => {
  const original = JSON.stringify(fixture);
  scopeSourceAtlas(fixture);
  assert.equal(JSON.stringify(fixture), original);
});
