import assert from 'node:assert/strict';
import { test } from 'node:test';
import { atlasCatalogCounters } from '../src/modules/catalog/atlasCatalogCounters.ts';

const node = (id, asset_type) => ({ id, asset_type });
const source = node('source', 'DATA_SOURCE');
const doc = node('doc', 'EXTRACTION_SOURCE');
const process = node('dag', 'PROCESS');
const storage = node('storage', 'STORAGE_LOCATION');
const schema = node('schema', 'SCHEMA');
const table = node('table', 'TABLE');
const view = node('view', 'VIEW');
const mat = node('mat', 'MATERIALIZED_VIEW');
const counters = (nodes, context) => atlasCatalogCounters(nodes, context).map(({ type, count }) => [type, count]);

test('source context prioritizes sources and extraction documents before database objects', () => {
  assert.deepEqual(counters([schema, table, doc, source, process, storage, view], 'sources'), [
    ['DATA_SOURCE', 1], ['EXTRACTION_SOURCE', 1], ['PROCESS', 1], ['STORAGE_LOCATION', 1],
    ['SCHEMA', 1], ['TABLE', 1], ['VIEW', 1],
  ]);
});

test('schema context prioritizes schemas and physical database object types', () => {
  assert.deepEqual(counters([source, doc, schema, table, view, mat], 'schema'), [
    ['SCHEMA', 1], ['TABLE', 1], ['VIEW', 1], ['MATERIALIZED_VIEW', 1],
    ['DATA_SOURCE', 1], ['EXTRACTION_SOURCE', 1],
  ]);
});

test('counts the current projection only, de-duplicates catalog identities, and ignores the virtual schema bucket', () => {
  assert.deepEqual(counters([schema, table, table, node('schema:unspecified', 'SCHEMA')], 'schema'), [
    ['SCHEMA', 1], ['TABLE', 1],
  ]);
  assert.deepEqual(counters([source, doc, doc], 'sources'), [
    ['DATA_SOURCE', 1], ['EXTRACTION_SOURCE', 1],
  ]);
});

test('primary context counters remain explicit even at zero; other catalog types are counted separately', () => {
  assert.deepEqual(counters([process, node('db', 'DATABASE'), node('seq', 'SEQUENCE')], 'sources'), [
    ['DATA_SOURCE', 0], ['EXTRACTION_SOURCE', 0], ['PROCESS', 1], ['DATABASE', 1], ['OTHER', 1],
  ]);
  assert.deepEqual(counters([view], 'schema'), [['SCHEMA', 0], ['VIEW', 1]]);
});

test('extraction sources are displayed as documents with Russian number agreement', () => {
  const { forms } = atlasCatalogCounters([doc], 'sources').find(x => x.type === 'EXTRACTION_SOURCE');
  assert.deepEqual(forms, ['документ', 'документа', 'документов']);
});
