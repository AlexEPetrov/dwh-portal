import assert from 'node:assert/strict';
import { test } from 'node:test';
import { treeContainsKey, treeExpansionKeys, mergeTreeExpansion, treeScrollTop } from '../src/modules/catalog/lineageTreeSelection.ts';

const tree = [{key:'s1',children:[{key:'tables',children:[{key:'t1'},{key:'t2'}]}]}, {key:'s2',children:[{key:'views',children:[{key:'v1'}]}]}];

test('clicking an already visible leaf or schema does not alter expansion state',()=>{
 const opened=['s1','tables','s2'];
 for(const id of ['t1','t2','s1','s2']) {
  assert.strictEqual(mergeTreeExpansion(opened,treeExpansionKeys(tree,id,false),false),opened);
 }
 assert.deepEqual(treeExpansionKeys(tree,'s1',false),[]);
});

test('external selection opens only ancestors and preserves other open branches',()=>{
 const opened=['s1','tables'];
 assert.deepEqual(mergeTreeExpansion(opened,treeExpansionKeys(tree,'v1',false),false),['s1','tables','s2','views']);
 assert.deepEqual(treeExpansionKeys(tree,'missing',false),[]);
});

test('show in tree locates a nested row and centers it without scrolling above the pane',()=>{
 assert.equal(treeContainsKey(tree,'v1'),true);
 assert.equal(treeContainsKey(tree,'tables'),true);
 assert.equal(treeContainsKey(tree,'missing'),false);
 assert.equal(treeContainsKey(tree,undefined),false);
 assert.equal(treeScrollTop(100,40,200,500,20),350);
 assert.equal(treeScrollTop(0,0,400,10,20),0);
});

test('search expands branches, not leaves, and does not produce redundant state changes',()=>{
 const keys=treeExpansionKeys(tree,undefined,true);
 assert.deepEqual(keys,['s1','tables','s2','views']);
 assert.strictEqual(mergeTreeExpansion(keys,keys,true),keys);
});
