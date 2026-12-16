import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { atlasHref, catalogContextFor, explorerHref, registryFocus, registryHref, rememberRegistryFilters } from '../src/modules/catalog/catalogViewNavigation';

const id = 'f26c986e-e7e5-4488-8584-71ef2bb24a76';
test('switches carry one exact native id', () => {
  assert.equal(atlasHref(id), `/lineage/panorama/${id}`);
  assert.equal(new URL(explorerHref(id, 'sources'), 'https://local.test').searchParams.get('focus'), id);
  assert.deepEqual(registryFocus(id), { kind: 'asset', id });
});
test('registry restores its own filters independently of the graph focus', () => {
  rememberRegistryFilters(new URLSearchParams('q=gas&status=deleted&focus=old&from=sources'));
  const params = new URL(registryHref(id), 'https://local.test').searchParams;
  assert.equal(params.get('q'), 'gas');
  assert.equal(params.get('status'), 'deleted');
  assert.equal(params.get('focus'), id);
  assert.equal(params.get('from'), null);
});
test('projected schemas are parsed without treating synthetic ids as UUIDs', () => {
  assert.deepEqual(registryFocus('schema:["dwh","raw"]'), { kind: 'schema', database: 'dwh', schema: 'raw' });
  assert.deepEqual(registryFocus('schema:unspecified'), { kind: 'unavailable' });
  assert.deepEqual(registryFocus('schema:["","raw"]'), { kind: 'unavailable' });
  assert.equal(registryFocus(null), null);
});
test('technical sources keep their context', () => {
  assert.equal(catalogContextFor('PROCESS'), 'sources');
  assert.equal(catalogContextFor('TABLE'), 'schema');
  assert.equal(atlasHref(id, 'sources'), `/lineage/panorama/${id}?from=sources`);
});
