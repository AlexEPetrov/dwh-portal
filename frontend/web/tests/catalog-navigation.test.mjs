import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ASSET_TYPE_LABELS, CATALOG_ASSET_TYPES, OVERVIEW_ASSET_TYPES, catalogTypeUrl } from '../src/modules/catalog/assetTypes.ts';
import { nodeSubtitle, revealOffset } from '../src/modules/catalog/components/lineageFlow.ts';
import { inspectorConnections } from '../src/modules/catalog/components/lineageInspector.ts';
import { schemaGroups, schemaPatches } from '../src/modules/catalog/components/schemaNebulae.ts';
import { atlasPanelEndpoint, atlasSubgraphMembers, buildAtlasModel, codeSchemaBreadcrumb, visibleAtlasGraphs } from '../src/modules/catalog/lineageAtlasModel.ts';
import { LINEAGE_EXPORT_TOKEN, businessLineageExport, connectedLineage, exportEntryPlan, exportObjectKey, exportOpenPath, exportOpenPlan, lineageExportFileName, renderLineageExportHtml, schemaCatalog, schemaSelectionExport, schemaUniverseSlice } from '../src/modules/catalog/lineageExport.ts';
import { buildOverviewModel, buildSourceOverviewModel, initialOverviewSchema, overviewFreshnessText, schemaDetail } from '../src/modules/catalog/lineageOverviewModel.ts';
import { scopePanorama } from '../src/modules/catalog/lineagePanoramaModel.ts';
import { lineagePaths } from '../src/modules/catalog/lineagePaths.ts';
import { readCatalogFilters, updateCatalogFilters } from '../src/modules/catalog/navigation.ts';
import { matchingResultsOption, overviewSearchParams, overviewSearchUrl } from '../src/modules/catalog/search.ts';

const stageNode = (id, asset_type, attrs = {}) => ({
    id, asset_type, name: id, display_name: id, qualified_name: id, ...attrs,
});
const stageEdge = (from_asset_id, to_asset_id, relationship_type = 'WRITES_TO') => ({
    id: `${from_asset_id}-${to_asset_id}`, from_asset_id, to_asset_id, relationship_type,
});

test('Lineage cards omit repeated dbt identifiers but keep the project and environment', () => {
    const project = 'dbt:demo_recon_ship_sales:prod';
    const id = `${project}:model.demo_recon_ship_sales.stg_sales`;
    assert.equal(nodeSubtitle(stageNode(id, 'DBT_MODEL')), 'demo_recon_ship_sales · prod');
    assert.equal(nodeSubtitle(stageNode(project, 'DBT_PROJECT')), 'prod');
    assert.equal(nodeSubtitle(stageNode('mart', 'TABLE', { database: 'dwh', schema_name: 'public' })), 'dwh.public');
});

test('Atlas keeps a single process group and stacks the dbt project beside it vertically', () => {
    const nodes = [
        stageNode('source', 'DATA_SOURCE'), stageNode('files', 'STORAGE_LOCATION'),
        stageNode('mart', 'TABLE', { database: 'dwh', schema_name: 'public' }),
        stageNode('other', 'TABLE', { database: 'other', schema_name: 'public' }),
        stageNode('A', 'PROCESS'), stageNode('B', 'PROCESS'),
        stageNode('model', 'DBT_MODEL', { qualified_name: 'dbt:sales:prod:model.sales.mart' }),
        stageNode('project', 'DBT_PROJECT', { qualified_name: 'dbt:sales:prod' }),
    ];
    const edges = [stageEdge('source', 'files', 'EXTRACTS_TO'), stageEdge('A', 'files', 'READS_FROM'),
    stageEdge('B', 'source', 'READS_FROM'), stageEdge('A', 'mart'), stageEdge('model', 'mart')];
    for (const context of ['sources', 'schema']) {
        const model = buildAtlasModel(nodes, edges, context);
        const at = id => model.territoryByNode.get(id);
        const box = id => model.districtByTerritory.get(at(id).id) ?? at(id);
        assert.ok(box('source').x < box('files').x);
        assert.ok(box('files').x < box('A').x);
        assert.ok(box('A').x < box('mart').x);
        assert.equal(at('A'), at('B'));
        assert.equal(box('model').x, box('A').x);
        assert.ok(Math.abs(box('model').y - box('A').y) > (box('model').h + box('A').h) / 2);
        assert.equal(at('model'), at('project'));
        assert.equal(at('model').label, 'project');
        assert.equal(model.points.size, nodes.length);
    }
});

test('Atlas preserves real process cycles between distinct schemas', () => {
    const attrs = { database: 'dwh', schema_name: 'public' };
    const nodes = [stageNode('schema', 'SCHEMA', attrs), stageNode('in', 'TABLE', attrs),
    stageNode('out', 'TABLE', { ...attrs, schema_name: 'mart' }), stageNode('a', 'PROCESS'), stageNode('b', 'PROCESS')];
    const edges = [stageEdge('a', 'in', 'READS_FROM'), stageEdge('a', 'b'), stageEdge('b', 'a'),
    stageEdge('b', 'out'), stageEdge('schema', 'in', 'CONTAINS')];
    const model = buildAtlasModel(nodes, edges);
    assert.equal(model.flows.length, 4);
    assert.equal(model.territories.filter(t => t.headerAssetId === 'schema').length, 1);
    assert.equal(model.territoryByNode.get('a'), model.territoryByNode.get('b'));
    assert.ok(model.points.get('in').x < model.points.get('a').x);
    assert.ok(model.points.get('out').x > model.points.get('b').x);
});

test('Atlas external links reach visible project outputs and schema inputs on panel selection', () => {
    const project = {}, schema = {};
    const side = (selected, visible) => atlasPanelEndpoint(selected, project, schema, 'model', 'table', new Set(visible));
    assert.equal(side(project, ['model']), 'from');
    assert.equal(side(schema, ['table']), 'to');
    assert.equal(side(project, ['table']), undefined);
    assert.equal(side(schema, []), undefined);
    assert.equal(side(undefined, ['model', 'table']), undefined);
    assert.equal(atlasPanelEndpoint(project, project, project, 'a', 'b', new Set(['a', 'b'])), undefined);
});

test('Project subgraph includes disconnected models and physical outputs without unrelated projects', () => {
    const nodes = [stageNode('p', 'DBT_PROJECT', { qualified_name: 'dbt:sales:prod' }),
    ...['input', 'result', 'isolated'].map(id => stageNode(id, 'DBT_MODEL', { qualified_name: `dbt:sales:prod:model.sales.${id}` })),
    stageNode('table', 'TABLE', { database: 'dwh', schema_name: 'public' }),
    stageNode('dev', 'DBT_PROJECT', { qualified_name: 'dbt:sales:dev' }),
    stageNode('other', 'DBT_MODEL', { qualified_name: 'dbt:sales:dev:model.sales.result' })];
    const edges = [stageEdge('result', 'input', 'READS_FROM'), stageEdge('result', 'table')];
    const atlas = buildAtlasModel(nodes, edges);
    const scope = id => scopePanorama(nodes, edges, id, 'both', false, atlasSubgraphMembers(atlas, id), false);
    assert.deepEqual(scope('p').nodes.map(n => n.id), ['p', 'input', 'result', 'isolated', 'table']);
    assert.deepEqual(scope('p').edges, edges);
    assert.deepEqual(scope('isolated').nodes.map(n => n.id), ['isolated']);
});

test('Atlas keeps internal dependencies inside one schema and one project', () => {
    const attrs = { database: 'dwh', schema_name: 'inbox' };
    const nodes = [stageNode('s', 'SCHEMA', attrs), stageNode('t', 'TABLE', attrs),
    stageNode('v', 'VIEW', attrs), stageNode('p', 'DBT_PROJECT', { qualified_name: 'dbt:x:prod' }),
    ...['a', 'b', 'c'].map(id => stageNode(id, 'DBT_MODEL', { qualified_name: `dbt:x:prod:model.x.${id}` }))];
    const edges = [stageEdge('v', 't', 'DERIVED_FROM'), stageEdge('b', 'a', 'READS_FROM'),
    stageEdge('c', 'b', 'READS_FROM'), stageEdge('b', 't')];
    for (const context of ['sources', 'schema']) {
        const model = buildAtlasModel(nodes, edges, context);
        const at = id => model.territoryByNode.get(id);
        assert.equal(model.territories.length, 2);
        assert.equal(at('v'), at('s'));
        assert.equal(at('t'), at('s'));
        for (const id of ['a', 'b', 'c']) assert.equal(at(id), at('p'));
        assert.ok(at('p').x < at('s').x);
        assert.equal(model.flows.length, 4);
    }
});

test('Source Atlas counts visible relations in the same database without adding unrelated nodes', () => {
    const attrs = { database: 'dwh', schema_name: 'public' };
    const shown = [stageNode('s', 'SCHEMA', attrs), stageNode('mart', 'TABLE', attrs)];
    const catalog = [...shown, stageNode('view', 'VIEW', attrs), stageNode('mv', 'MATERIALIZED_VIEW', attrs),
    stageNode('other', 'TABLE', { ...attrs, database: 'other' }), stageNode('unknown', 'TABLE', { ...attrs, unresolved: true })];
    const model = buildAtlasModel(shown, [], 'sources', catalog);
    assert.equal(model.territoryByNode.get('s').schemaCoverage, '1 из 3');
    assert.equal(model.points.size, 2);
    assert.equal(buildAtlasModel(shown, [], 'schema', catalog).territoryByNode.get('s').schemaCoverage, undefined);
    assert.equal(buildAtlasModel(shown, [], 'sources', shown).territoryByNode.get('s').schemaCoverage, undefined);
});

test('Atlas hides schema aliases, members and incident edges without modifying Explorer data', () => {
    const schema = { id: 's', database: 'a', schema_name: 'mart', asset_type: 'SCHEMA', atlas_visible: false };
    const table = { ...schema, id: 't', asset_type: 'TABLE', atlas_visible: true };
    const other = { id: 'other', database: 'b', schema_name: 'mart', asset_type: 'VIEW' };
    const edges = [{ from_asset_id: 't', to_asset_id: 'other' }];
    const raw = { nodes: [schema, table, other, { ...other, id: 'hidden', atlas_visible: false }], edges };
    const projected = { nodes: [{ ...schema, id: 'alias', atlas_visible: true }, table, other], edges };
    const { catalog, schemaGraph } = visibleAtlasGraphs(raw, projected);
    for (const graph of [catalog, schemaGraph]) {
        assert.deepEqual(graph.nodes, [other]);
        assert.deepEqual(graph.edges, []);
    }
    assert.equal(raw.nodes.length, 4);
    assert.equal(raw.edges.length, 1);
    assert.equal(table.atlas_visible, true);
});

test('Atlas code schema hint is separate from physical membership', () => {
    const node = { unresolved: true, display_name: 'entsog.operational_data' };
    assert.equal(codeSchemaBreadcrumb(node), null);
    const hinted = { ...node, code_schema_name: 'entsog' };
    assert.equal(codeSchemaBreadcrumb(hinted), 'entsog (из кода)');
    assert.equal(codeSchemaBreadcrumb({ ...hinted, unresolved: false, schema_name: 'entsog' }), null);
});

test('lineage html export writes the snapshot into one self-contained file', () => {
    const template = `<script>window.__LINEAGE_EXPORT__ = "${LINEAGE_EXPORT_TOKEN}";</script>`;
    const html = renderLineageExportHtml(template, {
        title: 'Brent <table>',
        asset_id: 'a',
        nodes: [{
            id: 'a', asset_type: 'TABLE', qualified_name: 'dwh.mart.brent',
            name: 'brent', display_name: 'a<b',
        }],
        edges: [],
        unresolved_targets: [],
        collector_freshness: [],
    });
    assert.equal(html.includes(LINEAGE_EXPORT_TOKEN), false);
    assert.ok(html.includes('\\u003c'));
    assert.equal(html.includes('a<b'), false);
    assert.equal(lineageExportFileName('Brent <table>'), 'Brent-table.html');
    assert.throws(() => renderLineageExportHtml('<html></html>', {
        title: 'x', asset_id: null, nodes: [], edges: [], unresolved_targets: [], collector_freshness: [],
    }));
});

test('business html export keeps schemas, tables and views and drops sources, loaders and storage', () => {
    const node = (id, asset_type, extra = {}) => ({
        id, asset_type, qualified_name: id, name: id, display_name: id, ...extra,
    });
    const graph = businessLineageExport(
        [
            node('src', 'DATA_SOURCE'), node('ext', 'EXTRACTION_SOURCE'),
            node('store', 'STORAGE_LOCATION'), node('loader', 'PROCESS'),
            node('table', 'TABLE', { database: 'dwh', schema_name: 'raw' }),
            node('view', 'VIEW', { database: 'dwh', schema_name: 'mart' }),
            node('other', 'DATA_SOURCE'),
            node('otherTable', 'TABLE', { database: 'dwh', schema_name: 'other' }),
            node('bare', 'TABLE'),
        ],
        [
            { id: 'e1', from_asset_id: 'src', to_asset_id: 'ext', relationship_type: 'EXTRACTS_TO' },
            { id: 'e2', from_asset_id: 'ext', to_asset_id: 'store', relationship_type: 'EXTRACTS_TO' },
            { id: 'e3', from_asset_id: 'loader', to_asset_id: 'store', relationship_type: 'READS_FROM' },
            { id: 'e4', from_asset_id: 'loader', to_asset_id: 'table', relationship_type: 'WRITES_TO' },
            { id: 'e5', from_asset_id: 'view', to_asset_id: 'table', relationship_type: 'DERIVED_FROM' },
            { id: 'e6', from_asset_id: 'other', to_asset_id: 'ext', relationship_type: 'EXTRACTS_TO' },
            { id: 'e7', from_asset_id: 'other', to_asset_id: 'otherTable', relationship_type: 'EXTRACTS_TO' },
            { id: 'e8', from_asset_id: 'bare', to_asset_id: 'table', relationship_type: 'DERIVED_FROM' },
        ],
        [
            { asset_id: 'loader', qualified_name: 'process:loader' },
            { asset_id: 'table', qualified_name: 'dwh.raw.table' },
        ],
        ['src'],
    );
    const rawSchema = `schema:${JSON.stringify(['dwh', 'raw'])}`;
    const martSchema = `schema:${JSON.stringify(['dwh', 'mart'])}`;
    assert.deepEqual(
        graph.nodes.map((item) => item.id).sort(),
        [martSchema, rawSchema, 'schema:unspecified', 'bare', 'table', 'view'].sort(),
    );
    const schema = (id) => graph.nodes.find((item) => item.id === id);
    assert.equal(schema(rawSchema).asset_type, 'SCHEMA');
    assert.equal(schema(rawSchema).display_name, 'dwh.raw');
    assert.equal(schema(rawSchema).kind, 'dwh');
    assert.equal(schema(rawSchema).table_count, 1);
    assert.equal(schema(martSchema).view_count, 1);
    const link = (from, to) => graph.edges.find((edge) => edge.from_asset_id === from && edge.to_asset_id === to);
    assert.equal(link(rawSchema, 'table').relationship_type, 'CONTAINS');
    assert.equal(link(martSchema, 'view').relationship_type, 'CONTAINS');
    assert.equal(link('view', 'table').relationship_type, 'DERIVED_FROM');
    assert.equal(link('schema:unspecified', 'bare').relationship_type, 'CONTAINS');
    assert.equal(schema('schema:unspecified').display_name, 'Схема не указана');
    assert.equal(schema('schema:unspecified').database ?? null, null);
    assert.equal(graph.nodes.some((item) => ['src', 'ext', 'loader', 'store', 'other', 'otherTable'].includes(item.id)), false);
    assert.deepEqual(graph.unresolved_targets.map((item) => item.asset_id), ['table']);
});

test('selected schemas become virtual sources and ignore unrelated relations', () => {
    const relation = (id, asset_type, database, schema_name) => ({
        id, asset_type, qualified_name: `${database}.${schema_name}.${id}`,
        name: id, display_name: id, database, schema_name,
    });
    const graph = schemaSelectionExport(
        [
            relation('rawTable', 'TABLE', 'dwh', 'raw'),
            relation('rawView', 'VIEW', 'dwh', 'raw'),
            relation('otherTable', 'TABLE', 'dwh', 'other'),
            { id: 'dotted', asset_type: 'TABLE', qualified_name: 'dwh.raw.dotted', name: 'dotted', display_name: 'dotted' },
            { id: 'src', asset_type: 'DATA_SOURCE', qualified_name: 'src', name: 'src', display_name: 'src' },
            { id: 'loader', asset_type: 'PROCESS', qualified_name: 'loader', name: 'loader', display_name: 'loader' },
        ],
        [
            { id: 'e1', from_asset_id: 'rawView', to_asset_id: 'rawTable', relationship_type: 'DERIVED_FROM' },
            { id: 'e2', from_asset_id: 'src', to_asset_id: 'rawTable', relationship_type: 'EXTRACTS_TO' },
            { id: 'e3', from_asset_id: 'loader', to_asset_id: 'otherTable', relationship_type: 'WRITES_TO' },
        ],
        [],
        [{ database: 'dwh', schema: 'raw' }, { database: 'dwh', schema: 'empty' }],
    );
    const rawSchema = `schema:${JSON.stringify(['dwh', 'raw'])}`;
    const emptySchema = `schema:${JSON.stringify(['dwh', 'empty'])}`;
    assert.deepEqual(
        graph.nodes.map((item) => item.id).sort(),
        [rawSchema, emptySchema, 'rawTable', 'rawView', 'src'].sort(),
    );
    const link = (from, to) => graph.edges.find((edge) => edge.from_asset_id === from && edge.to_asset_id === to);
    assert.equal(link(rawSchema, 'rawTable').relationship_type, 'CONTAINS');
    assert.equal(link(rawSchema, 'rawView').relationship_type, 'CONTAINS');
    assert.equal(link('rawView', 'rawTable').relationship_type, 'DERIVED_FROM');
    assert.equal(graph.nodes.find((item) => item.id === emptySchema).table_count, 0);
    assert.equal(link('src', 'rawTable').relationship_type, 'EXTRACTS_TO');
    assert.equal(graph.nodes.some((item) => ['otherTable', 'dotted', 'loader'].includes(item.id)), false);
});

test('a partial schema keeps only the selected tables and views', () => {
    const relation = (id, asset_type, database, schema_name) => ({
        id, asset_type, qualified_name: `${database}.${schema_name}.${id}`,
        name: id, display_name: id, database, schema_name,
    });
    const graph = schemaSelectionExport(
        [
            relation('rawTable', 'TABLE', 'dwh', 'raw'),
            relation('rawView', 'VIEW', 'dwh', 'raw'),
            relation('picked', 'TABLE', 'dwh', 'other'),
            relation('pickedView', 'VIEW', 'dwh', 'other'),
            relation('pickedMv', 'MATERIALIZED_VIEW', 'dwh', 'other'),
            relation('sibling', 'TABLE', 'dwh', 'other'),
        ],
        [
            { id: 'e1', from_asset_id: 'pickedView', to_asset_id: 'picked', relationship_type: 'DERIVED_FROM' },
            { id: 'e2', from_asset_id: 'picked', to_asset_id: 'rawTable', relationship_type: 'DERIVED_FROM' },
            { id: 'e3', from_asset_id: 'sibling', to_asset_id: 'picked', relationship_type: 'DERIVED_FROM' },
            { id: 'e4', from_asset_id: 'pickedMv', to_asset_id: 'pickedView', relationship_type: 'DERIVED_FROM' },
        ],
        [],
        [
            { database: 'dwh', schema: 'raw', onlyIds: ['rawTable'] },
            { database: 'dwh', schema: 'raw' },
            { database: 'dwh', schema: 'other', onlyIds: ['picked', 'pickedView', 'pickedMv'] },
        ],
    );
    const rawSchema = `schema:${JSON.stringify(['dwh', 'raw'])}`;
    const otherSchema = `schema:${JSON.stringify(['dwh', 'other'])}`;
    assert.deepEqual(
        graph.nodes.map((item) => item.id).sort(),
        [rawSchema, otherSchema, 'rawTable', 'rawView', 'picked', 'pickedView', 'pickedMv'].sort(),
    );
    const link = (from, to) => graph.edges.find((edge) => edge.from_asset_id === from && edge.to_asset_id === to);
    assert.equal(link(otherSchema, 'picked').relationship_type, 'CONTAINS');
    assert.equal(link(otherSchema, 'pickedView').relationship_type, 'CONTAINS');
    assert.equal(link(otherSchema, 'pickedMv').relationship_type, 'CONTAINS');
    assert.equal(link(otherSchema, 'sibling'), undefined);
    assert.equal(link('pickedView', 'picked').relationship_type, 'DERIVED_FROM');
    assert.equal(link('picked', 'rawTable').relationship_type, 'DERIVED_FROM');
    assert.equal(link('sibling', 'picked'), undefined);
    const other = graph.nodes.find((item) => item.id === otherSchema);
    assert.equal(other.table_count, 1);
    assert.equal(other.view_count, 2);
    assert.equal(graph.nodes.some((item) => item.id === 'sibling'), false);
});

test('opening a schema keeps its relations and only the schemas a view is built from', () => {
    const schema = (database, name) => ({
        id: `schema:${JSON.stringify([database, name])}`,
        asset_type: 'SCHEMA', database, schema_name: name,
        qualified_name: `${database}.${name}`, name, display_name: `${database}.${name}`,
    });
    const relation = (id, asset_type, database, schema_name) => ({
        id, asset_type, database, schema_name,
        qualified_name: `${database}.${schema_name}.${id}`, name: id, display_name: id,
    });
    const raw = schema('dwh', 'raw');
    const other = schema('dwh', 'other');
    const third = schema('dwh', 'third');
    const rawTable = relation('rawTable', 'TABLE', 'dwh', 'raw');
    const rawView = relation('rawView', 'VIEW', 'dwh', 'raw');
    const sourceTable = relation('sourceTable', 'TABLE', 'dwh', 'other');
    const otherSibling = relation('otherSibling', 'TABLE', 'dwh', 'other');
    const thirdTable = relation('thirdTable', 'TABLE', 'dwh', 'third');
    const nodes = [raw, other, third, rawTable, rawView, sourceTable, otherSibling, thirdTable];
    const contains = (owner, member) => ({
        id: `${owner.id}:${member.id}`, from_asset_id: owner.id, to_asset_id: member.id,
        relationship_type: 'CONTAINS',
    });
    const edges = [
        contains(raw, rawTable), contains(raw, rawView),
        contains(other, sourceTable), contains(other, otherSibling),
        contains(third, thirdTable),
        { id: 'built', from_asset_id: 'rawView', to_asset_id: 'sourceTable', relationship_type: 'DERIVED_FROM' },
        { id: 'local', from_asset_id: 'rawView', to_asset_id: 'rawTable', relationship_type: 'DERIVED_FROM' },
        { id: 'downstream', from_asset_id: 'thirdTable', to_asset_id: 'rawTable', relationship_type: 'DERIVED_FROM' },
    ];
    const opened = schemaUniverseSlice(nodes, edges, raw.id);
    assert.deepEqual(
        opened.nodes.map((node) => node.id).sort(),
        [raw.id, other.id, 'rawTable', 'rawView', 'sourceTable'].sort(),
    );
    assert.equal(opened.nodes.some((node) => node.id === otherSibling.id || node.id === third.id), false);
    const local = schemaUniverseSlice(
        [raw, rawTable, rawView],
        [contains(raw, rawTable), contains(raw, rawView), edges[6]],
        raw.id,
    );
    assert.deepEqual(local.nodes.map((node) => node.id).sort(), [raw.id, 'rawTable', 'rawView'].sort());
    const picked = schemaUniverseSlice(nodes, edges, raw.id, new Set(['rawTable']));
    assert.deepEqual(picked.nodes.map((node) => node.id).sort(), [raw.id, 'rawTable'].sort());
    const fromView = schemaUniverseSlice(nodes, edges, raw.id, new Set(['rawView']));
    assert.deepEqual(
        fromView.nodes.map((node) => node.id).sort(),
        [raw.id, other.id, 'rawTable', 'rawView', 'sourceTable'].sort(),
    );
    assert.equal(fromView.nodes.some((node) => node.id === otherSibling.id || node.id === third.id), false);
    const linked = connectedLineage(nodes, edges, 'rawTable');
    assert.deepEqual(
        linked.nodes.map((node) => node.id).sort(),
        [raw.id, other.id, third.id, 'rawTable', 'rawView', 'sourceTable', 'thirdTable'].sort(),
    );
    assert.equal(linked.nodes.some((node) => node.id === otherSibling.id), false);
    const alone = connectedLineage(nodes, edges, 'otherSibling');
    assert.deepEqual(alone.nodes.map((node) => node.id).sort(), [other.id, 'otherSibling'].sort());
});

test('an object parameter opens that table, and a schema opens its Universe flow', () => {
    const schemaId = `schema:${JSON.stringify(['dwh', 'src_argus'])}`;
    const nodes = [
        { id: schemaId, asset_type: 'SCHEMA', qualified_name: 'dwh.src_argus', name: 'src_argus', display_name: 'dwh.src_argus' },
        {
            id: 'view-1', asset_type: 'VIEW',
            qualified_name: 'dwh.src_argus.v_argus_products_assessments_latest',
            name: 'v_argus_products_assessments_latest',
            display_name: 'src_argus.v_argus_products_assessments_latest',
        },
    ];
    assert.equal(exportObjectKey('?object=dwh.src_argus.v_argus_products_assessments_latest', ''), 'dwh.src_argus.v_argus_products_assessments_latest');
    assert.equal(exportObjectKey('', '#object=dwh.src_argus'), 'dwh.src_argus');
    assert.equal(exportObjectKey('', '#dwh.src_argus.v_argus_products_assessments_latest'), 'dwh.src_argus.v_argus_products_assessments_latest');
    assert.equal(exportOpenPath(nodes, null), '/lineage');
    assert.equal(exportOpenPath(nodes, 'missing'), '/lineage');
    assert.equal(
        exportOpenPath(nodes, 'dwh.src_argus.v_argus_products_assessments_latest'),
        `/lineage/${encodeURIComponent('view-1')}`,
    );
    assert.equal(exportOpenPath(nodes, 'dwh.src_argus'), `/lineage/panorama/${encodeURIComponent(schemaId)}`);
    const table = {
        id: 'table-1', asset_type: 'TABLE', database: 'dwh', schema_name: 'src_argus',
        qualified_name: 'dwh.src_argus.products', name: 'products', display_name: 'products',
    };
    const view = {
        id: 'view-1', asset_type: 'VIEW', database: 'dwh', schema_name: 'src_argus',
        qualified_name: 'dwh.src_argus.v_argus_products_assessments_latest',
        name: 'v_argus_products_assessments_latest',
        display_name: 'src_argus.v_argus_products_assessments_latest',
    };
    const schema = {
        id: schemaId, asset_type: 'SCHEMA', database: 'dwh', schema_name: 'src_argus',
        qualified_name: 'dwh.src_argus', name: 'src_argus', display_name: 'dwh.src_argus',
    };
    const listed = exportOpenPlan(
        [schema, table, view],
        [],
        '?object=dwh.src_argus&object=dwh.src_argus.products&object=missing.table',
        '',
    );
    assert.equal(listed.path, `/lineage/panorama/${encodeURIComponent(schemaId)}`);
    assert.deepEqual(listed.panoramaMemberIds, ['table-1']);
    assert.deepEqual(listed.missing, ['missing.table']);
    const otherLink = exportOpenPlan(
        [schema, table, view],
        [],
        '',
        '#object=dwh.src_argus.v_argus_products_assessments_latest&object=products',
    );
    assert.equal(otherLink.path, `/lineage/panorama/${encodeURIComponent(schemaId)}`);
    assert.deepEqual(otherLink.panoramaMemberIds, ['view-1', 'table-1']);
    const asArray = exportOpenPlan(
        [schema, table, view],
        [],
        `?object=${encodeURIComponent(JSON.stringify(['dwh.src_argus', 'dwh.src_argus.products']))}`,
        '',
    );
    assert.equal(asArray.path, `/lineage/panorama/${encodeURIComponent(schemaId)}`);
    assert.deepEqual(asArray.panoramaMemberIds, ['table-1']);
    const asJson = exportOpenPlan(
        [schema, table, view],
        [],
        '',
        `#${JSON.stringify({ object: ['dwh.src_argus', 'missing.table'] })}`,
    );
    assert.equal(asJson.path, `/lineage/panorama/${encodeURIComponent(schemaId)}`);
    assert.deepEqual(asJson.panoramaMemberIds, []);
    assert.deepEqual(asJson.missing, ['missing.table']);
});

test('html export lists tables and views under their explicit schema', () => {
    const relation = (id, asset_type, database, schema_name, display_name = id) => ({
        id, asset_type, qualified_name: `${database}.${schema_name}.${id}`,
        name: id, display_name, database, schema_name,
    });
    const groups = schemaCatalog([
        relation('b', 'VIEW', 'dwh', 'mart', 'beta'),
        relation('a', 'TABLE', 'dwh', 'mart', 'alpha'),
        relation('mv', 'MATERIALIZED_VIEW', 'dwh', 'mart', 'gamma'),
        relation('raw', 'TABLE', 'dwh', 'raw'),
        relation('guess', 'TABLE', '', '', 'dotted.but.unspecified'),
        { id: 'src', asset_type: 'DATA_SOURCE', qualified_name: 'src', name: 'src', display_name: 'Источник' },
        relation('loader', 'PROCESS', 'dwh', 'mart'),
    ]);
    assert.deepEqual(groups.map((group) => group.label), ['dwh.mart', 'dwh.raw', 'Схема не указана']);
    assert.deepEqual(groups[0].tables.map((node) => node.display_name), ['alpha']);
    assert.deepEqual(groups[0].views.map((node) => node.display_name), ['beta']);
    assert.deepEqual(groups[0].materializedViews.map((node) => node.display_name), ['gamma']);
    assert.deepEqual(groups[2].tables.map((node) => node.id), ['guess']);
    assert.equal(groups.some((group) => group.tables.some((node) => node.id === 'src' || node.id === 'loader')), false);
});

test('lineage reveal scrolls to a chip completely above or below the viewport', () => {
    assert.equal(revealOffset(40, 65, 100, 300), -60);
    assert.equal(revealOffset(320, 345, 100, 300), 45);
    assert.equal(revealOffset(120, 145, 100, 300), 0);
});

test('Universe schemas use explicit relation membership and count only supplied chain nodes', () => {
    const relation = (id, overrides = {}) => ({
        id, asset_type: 'TABLE', database: 'dwh',
        schema_name: 'raw', qualified_name: 'wrong.guess.name', ...overrides
    });
    const nodes = [relation('table'), relation('view', { asset_type: 'VIEW' }),
    relation('mv', { asset_type: 'MATERIALIZED_VIEW' }),
    relation('unknown', { database: null }), relation('unresolved', { unresolved: true }),
    relation('process', { asset_type: 'PROCESS' }), relation('blank', { schema_name: '  ' }),
    relation('other-db', { database: 'other' }),
    relation('dot-a', { database: 'a.b', schema_name: 'c' }),
    relation('dot-b', { database: 'a', schema_name: 'b.c' })];
    const before = structuredClone(nodes);
    const groups = schemaGroups(nodes);
    assert.equal(groups.length, 4);
    assert.equal(groups.find((group) => group.label === 'dwh.raw').ids.size, 3);
    assert.equal(new Set(groups.map((group) => group.key)).size, 4);
    assert.deepEqual(schemaGroups([]), []);
    assert.deepEqual(nodes, before);
    assert.deepEqual(groups, schemaGroups([...nodes].reverse()));
    const color = groups.find((group) => group.label === 'dwh.raw').color;
    assert.equal(schemaGroups([nodes[0]])[0].color, color);
});

test('Universe schema patches stay local across distant lanes and dense long chains', () => {
    const nodes = Array.from({ length: 100 }, (_, index) => ({
        id: String(index),
        asset_type: 'TABLE', database: 'dwh', schema_name: 'raw'
    }));
    const points = nodes.map((node, index) => ({
        id: node.id, homeX: index * 25,
        homeY: 0, homeZ: index % 2 ? 2000 : 0
    }));
    const before = structuredClone(points);
    const groups = schemaGroups(nodes);
    const patches = schemaPatches(groups, points);
    assert.ok(patches.length > 10);
    assert.equal(patches.flatMap((patch) => patch.ids).length, nodes.length);
    for (const patch of patches) {
        assert.ok(patch.radius < 140 * Math.sqrt(3) + 48);
        const members = patch.ids.map((id) => points.find((point) => point.id === id));
        assert.ok(Math.max(...members.map((p) => p.homeX)) - Math.min(...members.map((p) => p.homeX)) < 140);
        assert.equal(new Set(members.map((p) => p.homeZ)).size, 1);
    }
    assert.deepEqual(schemaPatches(groups, [...points].reverse()), patches);
    assert.deepEqual(points, before);
});

test('Universe schema controls are chain-only, keyboard-accessible and independent of renderer lifecycle', () => {
    const scene = readFileSync(new URL('../src/modules/catalog/components/LineageUniverseScene.tsx', import.meta.url), 'utf8');
    assert.ok(scene.includes("useState(false)"));
    assert.ok(scene.includes("mode === 'chain' && schemasEnabled"));
    assert.ok(scene.includes('aria-pressed={pinnedSchema === group.key}'));
    assert.ok(scene.includes('onFocus={() => setFocusedSchema(group.key)}'));
    assert.ok(scene.includes('onBlur={() => setFocusedSchema(null)}'));
    assert.ok(scene.includes("event.key === 'Escape'"));
    assert.ok(scene.includes('Схемы в выбранной цепочке'));
    const reset = scene.slice(scene.indexOf('const resetView ='), scene.indexOf('const minZoom ='));
    assert.ok(reset.includes('setSchemasEnabled(false)'));
    assert.ok(reset.includes('setPinnedSchema(null)'));
    const dependencies = scene.slice(scene.indexOf('}, [\n    nodes,'), scene.indexOf('\n  return (', scene.indexOf('}, [\n    nodes,')));
    for (const state of ['schemasEnabled', 'pinnedSchema', 'hoveredSchema', 'focusedSchema']) {
        assert.ok(!dependencies.includes(state), `${state} must not reinitialize layout/camera`);
    }
    assert.ok(scene.indexOf('const activeSchema =') < scene.indexOf('const projectedLinks ='));
});

test('overview searches all databases and types with bounded server-side suggestions', () => {
    assert.deepEqual(overviewSearchParams('  Аргус & 東京  '), {
        q: 'Аргус & 東京', status: 'active', sort: 'qualified_name', page: 1, pageSize: 20,
    });
    assert.equal(overviewSearchParams('   ').q, undefined);
    for (const filter of ['database', 'schema', 'type', 'source']) {
        assert.equal(filter in overviewSearchParams('prices'), false);
    }
});

test('full results navigation preserves the same query without restricting a database', () => {
    const url = new URL(overviewSearchUrl(' Аргус & 東京 / 100% + '), 'https://portal.invalid');
    assert.equal(url.pathname, '/objects');
    assert.deepEqual(Object.fromEntries(url.searchParams), { q: 'Аргус & 東京 / 100% +', status: 'active' });
});

test('overview uses debounced server search without local filtering or type preloading', () => {
    const source = readFileSync(new URL('../src/modules/catalog/components/OverviewSearch.tsx', import.meta.url), 'utf8');
    assert.ok(source.includes('useCatalogAssets(overviewSearchParams(queryText), Boolean(currentText) && !isDebouncing)'));
    assert.ok(source.includes('filterOption={false}'));
    assert.ok(source.includes('searchValue={searchText}'));
    assert.ok(source.includes('!currentText || isDebouncing ? [] : assetsQuery.data?.items'));
    assert.ok(source.includes('clearTimeout(timer)'));
    assert.ok(!source.includes('useCatalogLineagePicker'));
    assert.ok(source.includes('overviewSearchUrl(queryText)'));
    assert.ok(source.includes("description: item.description ?? ''"));
    assert.ok(source.includes('option.data.qualifiedName'));
});

test('matching-results action is only selectable for confirmed nonempty matches', () => {
    for (const [query, total, ready] of [['', 864, true], ['   ', 864, true],
    ['prices', 0, true], ['prices', undefined, true], ['prices', 50, false]]) {
        assert.deepEqual(matchingResultsOption(query, total, ready), []);
    }
    const [action] = matchingResultsOption('Аргус', 43, true);
    assert.equal(action.kind, 'matches');
    assert.equal(action.label, 'Показать все подходящие (43)');
    assert.ok(!/^[0-9a-f-]{36}$/i.test(action.value));
    const source = readFileSync(new URL('../src/modules/catalog/components/OverviewSearch.tsx', import.meta.url), 'utf8');
    assert.ok(source.includes("option.kind === 'matches' ? overviewSearchUrl(queryText)"));
    assert.ok(source.includes('...matchingResultsOption(currentText, total, !isLoading && !hasError)'));
    assert.ok(!source.includes('Показано ${'));
    assert.ok(!source.includes('Все результаты'));
});

test('every type tile links to active objects with the same exact type and no database assumption', () => {
    assert.equal(CATALOG_ASSET_TYPES.length, 9);
    for (const { key } of CATALOG_ASSET_TYPES) {
        const params = new URL(catalogTypeUrl(key), 'https://portal.invalid').searchParams;
        assert.deepEqual(Object.fromEntries(params), { type: key, status: 'active' });
        assert.equal(readCatalogFilters(params).type, key);
    }
});

test('Catalog shares one menu entry across the three online views including Registry', async () => {
    const { catalogViews } = await import('../src/modules/catalog/catalogViewNavigation.ts');
    assert.deepEqual(catalogViews.map(({ id, label }) => [id, label]), [
        ['atlas', 'Атлас'], ['explorer', 'Проводник'], ['registry', 'Реестр'],
    ]);
    const menu = readFileSync(new URL('../src/modules/catalog/menu.tsx', import.meta.url), 'utf8');
    assert.match(menu, /path:\s*'\/lineage',\s*label:\s*'Каталог',\s*activePaths:\s*\['\/objects'\]/);
    assert.doesNotMatch(menu, /path:\s*'\/objects'|Все объекты/);
});

test('overview replaces storage cards with type links and an independent live-files panel', () => {
    const source = readFileSync(new URL('../src/modules/catalog/pages/OverviewPage.tsx', import.meta.url), 'utf8');
    assert.ok(source.includes('catalogTypeUrl(key)'));
    assert.ok(source.includes('asset_counts.by_type'));
    assert.ok(source.includes('<RecentLoadsPanel />'));
    assert.ok(!source.includes('Общий объём'));
    assert.ok(!source.includes('Объём по схемам'));
    const panel = readFileSync(new URL('../src/modules/catalog/components/RecentLoadsPanel.tsx', import.meta.url), 'utf8');
    assert.ok(panel.includes('useCatalogRecentLoads()'));
    assert.ok(panel.includes('query.isError'));
    assert.ok(panel.includes('!data.available'));
    assert.ok(panel.includes('row.database'));
});

test('overview shows eight non-database tiles in four columns with changes in the header', () => {
    assert.equal(OVERVIEW_ASSET_TYPES.length, 8);
    assert.ok(OVERVIEW_ASSET_TYPES.every(({ key }) => key !== 'DATABASE'));
    assert.ok(CATALOG_ASSET_TYPES.some(({ key }) => key === 'DATABASE'));
    const source = readFileSync(new URL('../src/modules/catalog/pages/OverviewPage.tsx', import.meta.url), 'utf8');
    assert.ok(source.includes('OVERVIEW_ASSET_TYPES.map'));
    assert.ok(source.includes('xs={24} sm={12} lg={6}'));
    assert.ok(source.includes("marginLeft: 'auto'"));
    assert.ok(source.includes('Изменения за 24 часа: {data.recent_changes.total}'));
    assert.ok(!source.includes('<Statistic title="Изменения за 24 часа"'));
});

test('query-only navigation preserves the mounted page and input focus', () => {
    const source = readFileSync(new URL('../../app-shell/src/routing/RouteSuspense.tsx', import.meta.url), 'utf8');
    assert.ok(source.includes('key={location.pathname}'));
    assert.ok(!source.includes('key={location.key}'));
});

test('object search isolates query notifications and loading in the grid subtree', () => {
    const source = readFileSync(new URL('../src/modules/catalog/pages/ObjectsPage.tsx', import.meta.url), 'utf8');
    const grid = source.slice(source.indexOf('const ObjectsGrid ='), source.indexOf('const ObjectsHeader ='));
    const page = source.slice(source.indexOf('const ObjectsPage ='));
    assert.ok(grid.includes('useCatalogAssets('));
    assert.ok(grid.includes('const loading = !exactItem && (assetsQuery.isPending || assetsQuery.isFetching)'));
    assert.ok(grid.includes('loading={loading}'));
    assert.ok(grid.includes('aria-busy={loading}'));
    assert.ok(grid.includes('if (freshness) onFreshness(freshness)'));
    assert.ok(!page.includes('useCatalogAssets('));
    assert.ok(!page.includes('assetsQuery'));
    assert.match(page, /<ObjectsGrid\s[^>]*filters=\{scopedFilters\}[^>]*exactItem=\{exactItem\}[^>]*onFreshness=\{onFreshness\}/);
    assert.match(page, /<ObjectsHeader\s[^>]*freshness=\{freshness\}/);
});

test('restores every server-authored search filter without changing identifiers', () => {
    const values = {
        q: 'Цена & 東京 | 100%', database: 'dwh/one', schema: 'raw+market',
        type: 'TABLE,MATERIALIZED_VIEW', source: 'postgres_sql', status: 'deleted',
        changed_since: '2026-11-21T10:00:00+03:00', sort: 'qualified_name',
    };
    const restored = readCatalogFilters(new URLSearchParams(values));
    assert.deepEqual(restored, {
        q: values.q, database: values.database, schema: values.schema, type: values.type,
        source: values.source, status: 'deleted', changedSince: values.changed_since,
        sort: 'qualified_name',
    });
});

test('plain objects route retains active browsing defaults and no extra filters', () => {
    const filters = readCatalogFilters(new URLSearchParams());
    assert.equal(filters.status, 'active');
    assert.equal(filters.sort, 'qualified_name');
    for (const key of ['q', 'database', 'schema', 'type', 'source', 'changedSince']) {
        assert.equal(filters[key], undefined);
    }
});

test('updates preserve other filters and clear resets the first page without mutating input', () => {
    const original = new URLSearchParams('type=VIEW&database=dwh&page=4&other=keep');
    const updated = updateCatalogFilters(original, { q: 'ice_brent', changedSince: '2026-11-21T00:00:00Z' });
    assert.equal(updated.get('type'), 'VIEW');
    assert.equal(updated.get('database'), 'dwh');
    assert.equal(updated.get('changed_since'), '2026-11-21T00:00:00Z');
    assert.equal(updated.get('other'), 'keep');
    assert.equal(updated.has('page'), false);
    assert.equal(original.get('page'), '4');
    const cleared = updateCatalogFilters(updated, { type: '', q: undefined, database: null, changedSince: '' });
    assert.equal(cleared.toString(), 'other=keep');
});

test('status cannot inject unrelated request options or claim a model-defined endpoint', () => {
    const result = readCatalogFilters(new URLSearchParams('status=invalid&url=https://evil.invalid&sort=arbitrary'));
    assert.equal(result.status, 'active');
    assert.equal(result.sort, 'qualified_name');
    assert.equal('url' in result, false);
});

test('server navigation destinations correspond to registered Portal/Universe routes', () => {
    const routes = readFileSync(new URL('../src/modules/catalog/index.tsx', import.meta.url), 'utf8');
    for (const path of ['/objects', '/objects/:assetId', '/lineage/:assetId',
        '/lineage/universe', '/lineage/panorama/:assetId']) {
        assert.ok(routes.includes(`path: '${path}'`), `Missing verified route: ${path}`);
    }
    // The mixed Universe list is gone; its old links still land somewhere sensible.
    assert.ok(routes.includes("path: '/lineage/universe', element: <Navigate to={lineagePaths.overview}"));
    assert.ok(routes.includes('LegacyUniverseRedirect'));
});

test('Universe chain nodes open Lineage while the roots overview stays inside Universe', () => {
    const page = readFileSync(new URL('../src/modules/catalog/pages/LineageUniversePage.tsx', import.meta.url), 'utf8');
    const select = page.slice(page.indexOf('const onSelect ='), page.indexOf('const openFocused ='));
    assert.ok(select.includes("mode === 'roots'"));
    assert.ok(select.includes('navigate(lineagePaths.panorama(id), {'));
    assert.ok(select.includes('state: origin ? { fromRing: origin } : null'));
    assert.ok(select.includes('navigate(lineagePaths.explorer(id))'));
    assert.ok(!select.includes('/objects/'));
    const scene = readFileSync(new URL('../src/modules/catalog/components/LineageUniverseScene.tsx', import.meta.url), 'utf8');
    assert.ok(page.includes("schemaCatalogMode ? (openedSchemaId ? 'chain' : 'roots')"));
    assert.ok(page.includes("node.asset_type === 'SCHEMA'"));
    assert.ok(scene.includes('Кликните, чтобы открыть связи объекта'));
    assert.ok(!scene.includes('Кликните, чтобы открыть карточку объекта'));
});

test('Universe panorama stays free of freshness chrome; the overview footnote reports freshness', () => {
    const page = readFileSync(new URL('../src/modules/catalog/pages/LineageUniversePage.tsx', import.meta.url), 'utf8');
    assert.ok(!page.includes('<Popover'));
    assert.ok(!page.includes('FreshnessBar'));
    const overview = readFileSync(new URL('../src/modules/catalog/components/LineageOverview.tsx', import.meta.url), 'utf8');
    assert.ok(overview.includes('overviewFreshnessText(data.collector_freshness)'));
    assert.equal(overviewFreshnessText([]), 'Сведения обновлены: нет даты · ');
    assert.equal(
        overviewFreshnessText([{ collector_name: 'a', status: 'STALE', finished_at: '2026-05-04T10:00:00Z' }]),
        'Сведения обновлены: 2026-05-04 · требуют актуализации',
    );
});

test('lineage display labels cover canonical types without changing their identifiers', () => {
    for (const { key } of CATALOG_ASSET_TYPES) {
        assert.equal(typeof ASSET_TYPE_LABELS[key], 'string');
        assert.ok(ASSET_TYPE_LABELS[key].length > 0);
    }
    assert.equal(ASSET_TYPE_LABELS.TABLE, 'Таблица');
    assert.equal(ASSET_TYPE_LABELS.PROCESS, 'Процесс');
});

test('inspector uses the existing flow direction for reads, writes and derived dependencies', () => {
    const nodes = ['table', 'process', 'target', 'view'].map((id) => ({
        id, asset_type: id === 'process' ? 'PROCESS' : id === 'view' ? 'VIEW' : 'TABLE',
        name: id, display_name: id, qualified_name: `dwh.raw.${id}`,
    }));
    const edges = [
        { id: 'read', from_asset_id: 'process', to_asset_id: 'table', relationship_type: 'READS_FROM' },
        { id: 'write', from_asset_id: 'process', to_asset_id: 'target', relationship_type: 'WRITES_TO' },
        { id: 'derived', from_asset_id: 'view', to_asset_id: 'target', relationship_type: 'DERIVED_FROM' },
    ];
    const original = structuredClone(edges);
    const process = inspectorConnections('process', nodes, edges);
    assert.deepEqual(process.incoming.map(({ node }) => node.id), ['table']);
    assert.deepEqual(process.outgoing.map(({ node }) => node.id), ['target']);
    const target = inspectorConnections('target', nodes, edges);
    assert.deepEqual(target.incoming.map(({ node }) => node.id), ['process']);
    assert.deepEqual(target.outgoing.map(({ node }) => node.id), ['view']);
    assert.deepEqual(edges, original, 'stored edge directions remain unchanged');
});

test('inspector preserves unresolved neighbours and does not infer links outside the payload', () => {
    const nodes = [
        { id: 'source', asset_type: 'DATA_SOURCE', name: 'source', display_name: 'source', qualified_name: 'source' },
        { id: 'missing', asset_type: 'TABLE', name: 'missing', display_name: 'missing', qualified_name: 'dwh.raw.missing', unresolved: true },
    ];
    const edges = [
        { id: 'known', from_asset_id: 'source', to_asset_id: 'missing', relationship_type: 'WRITES_TO' },
        { id: 'outside', from_asset_id: 'source', to_asset_id: 'outside', relationship_type: 'WRITES_TO' },
    ];
    const result = inspectorConnections('source', nodes, edges);
    assert.equal(result.outgoing.length, 1);
    assert.equal(result.outgoing[0].node.unresolved, true);
    assert.deepEqual(inspectorConnections('absent', nodes, edges), { incoming: [], outgoing: [] });
});

test('the downloaded file opens the overview, the panorama or the object it was linked with', () => {
    const schema = {
        id: 'schema-1', asset_type: 'SCHEMA', database: 'dwh', schema_name: 'sol_pps',
        qualified_name: 'dwh.sol_pps', name: 'sol_pps', display_name: 'dwh.sol_pps',
    };
    const view = {
        id: 'view-1', asset_type: 'VIEW', database: 'dwh', schema_name: 'sol_pps',
        qualified_name: 'dwh.sol_pps.v', name: 'v', display_name: 'v',
    };
    const plan = (search, hash = '') => exportEntryPlan([schema, view], [], search, hash).path;
    assert.equal(plan(''), '/lineage');
    assert.equal(plan('?native=1'), '/lineage');
    assert.equal(plan('?panorama=dwh.sol_pps'), '/lineage/panorama/schema-1');
    assert.equal(plan('?panorama=missing'), '/lineage');
    assert.equal(plan('?object=dwh.sol_pps.v'), '/lineage/view-1');
    assert.equal(plan('', '#dwh.sol_pps'), '/lineage/panorama/schema-1');
});

test('lineage routes keep the overview, explorer and panorama apart; the old workspace is gone', () => {
    assert.equal(lineagePaths.overview, '/lineage');
    assert.equal(lineagePaths.explorer(), '/lineage/explorer');
    assert.equal(lineagePaths.explorer('a/b'), '/lineage/a%2Fb');
    assert.equal(lineagePaths.panorama('x'), '/lineage/panorama/x');
    const routes = readFileSync(new URL('../src/modules/catalog/index.tsx', import.meta.url), 'utf8');
    for (const path of ['/lineage', '/lineage/explorer', '/lineage/panorama/:assetId', '/lineage/:assetId']) {
        assert.ok(routes.includes(`path: '${path}'`), `Missing route: ${path}`);
    }
    assert.ok(!routes.includes('/lineage/sources'));
    assert.ok(!routes.includes('LineageWorkspace'));
});

test('overview model links schemas by cross-schema derivations and counts every object', () => {
    const node = (id, asset_type, schema_name) => ({
        id, asset_type, schema_name, database: 'dwh', qualified_name: id, name: id, display_name: id,
    });
    const nodes = [
        node('s-raw', 'SCHEMA', 'raw'), node('s-mart', 'SCHEMA', 'mart'),
        node('t', 'TABLE', 'raw'), node('v1', 'VIEW', 'mart'), node('v2', 'VIEW', 'mart'),
    ];
    const edges = [
        { id: '1', from_asset_id: 'v1', to_asset_id: 't', relationship_type: 'DERIVED_FROM' },
        { id: '2', from_asset_id: 'v2', to_asset_id: 't', relationship_type: 'DERIVED_FROM' },
        { id: '3', from_asset_id: 'v2', to_asset_id: 'v1', relationship_type: 'DERIVED_FROM' },
    ];
    const model = buildOverviewModel(nodes, edges);
    assert.equal(model.objectCount, 3);
    assert.equal(model.dependencyCount, 3);
    assert.equal(model.crossCount, 2);
    assert.deepEqual(model.links, [{ from: 'schema:["dwh","raw"]', to: 'schema:["dwh","mart"]', count: 2 }]);
    assert.equal(model.routes.length, 1);
    const detail = schemaDetail(model, 'schema:["dwh","mart"]');
    assert.equal(detail.views, 2);
    assert.equal(detail.incomingTotal, 2);
    assert.equal(detail.outgoingTotal, 0);
    assert.equal(initialOverviewSchema(model), model.schemas[0].name);
});

test('loading overview links each data source to the storage it loads into', () => {
    const node = (id, asset_type, extra = {}) => ({
        id, asset_type, qualified_name: id, name: id, display_name: id, ...extra,
    });
    const nodes = [
        node('src', 'DATA_SOURCE', { display_name: 'AEMO' }),
        node('idle', 'DATA_SOURCE'),
        node('ext', 'EXTRACTION_SOURCE'),
        node('proc', 'PROCESS'),
        node('bucket', 'STORAGE_LOCATION', { display_name: 's3://raw' }),
        node('t1', 'TABLE', { database: 'dwh', schema_name: 'raw' }),
        node('t2', 'TABLE', { database: 'dwh', schema_name: 'raw' }),
        node('v', 'VIEW', { database: 'dwh', schema_name: 'mart' }),
    ];
    const edge = (id, from, to, relationship_type) => ({ id, from_asset_id: from, to_asset_id: to, relationship_type });
    const edges = [
        edge('1', 'src', 'ext', 'EXTRACTS_TO'),
        edge('2', 'ext', 'proc', 'EXTRACTS_TO'),
        edge('3', 'proc', 't1', 'WRITES_TO'),
        edge('4', 'proc', 't2', 'WRITES_TO'),
        edge('5', 'proc', 'bucket', 'WRITES_TO'),
        // Downstream of a loaded table: the walk stops at the first relation.
        edge('6', 'v', 't1', 'DERIVED_FROM'),
    ];
    const model = buildSourceOverviewModel(nodes, edges);
    assert.equal(model.view, 'sources');
    const labels = Object.fromEntries(model.schemas.map((box) => [box.name, box.label]));
    assert.equal(labels.src, 'AEMO');
    assert.ok(!('idle' in labels));
    assert.equal(model.idleSources, 1);
    assert.ok('idle' in Object.fromEntries(buildSourceOverviewModel(nodes, edges, true).schemas.map((box) => [box.name, box.label])));
    assert.ok(!Object.values(labels).includes('mart'));
    const toRaw = model.links.find((link) => link.from === 'src' && labels[link.to] === 'raw');
    assert.equal(toRaw?.count, 2);
    assert.equal(model.links.find((link) => link.from === 'src' && link.to === 'bucket')?.count, 1);
    assert.equal(model.routes.length, 2);
    assert.deepEqual(model.metrics.map(([, label]) => label).length, 4);
    const sourceBox = model.schemas.find((box) => box.name === 'src');
    const rawBox = model.schemas.find((box) => labels[box.name] === 'raw');
    assert.ok(sourceBox.x < rawBox.x);
});

test('overview keeps same-named schemas in different databases apart and includes projected flows', () => {
    const node = (id, asset_type, database, schema_name) => ({
        id, asset_type, database, schema_name, qualified_name: `${database}.${schema_name}`,
        name: id, display_name: id,
    });
    const nodes = [
        node('s1', 'SCHEMA', 'db1', 'raw'), node('s2', 'SCHEMA', 'db2', 'raw'),
        node('t1', 'TABLE', 'db1', 'raw'), node('t2', 'TABLE', 'db2', 'raw'),
    ];
    const edges = [
        { id: 'e1', from_asset_id: 't1', to_asset_id: 't2', relationship_type: 'EXTRACTS_TO' },
        { id: 'e2', from_asset_id: 's1', to_asset_id: 't1', relationship_type: 'CONTAINS' },
    ];
    const model = buildOverviewModel(nodes, edges);
    assert.equal(model.schemas.length, 2);
    assert.equal(model.dependencyCount, 1);
    assert.equal(model.crossCount, 1);
    assert.deepEqual(model.links, [{ from: 'schema:["db1","raw"]', to: 'schema:["db2","raw"]', count: 1 }]);
    assert.deepEqual(model.schemas.map((box) => box.objects.map((item) => item.id)), [['t1'], ['t2']]);
    assert.deepEqual(model.schemas.map((box) => box.label), ['db1.raw', 'db2.raw']);
    assert.equal(model.routes.length, 1);
});

test('offline router accepts the canonical panorama path', () => {
    const entry = readFileSync(new URL('../src/lineage-export/main.tsx', import.meta.url), 'utf8');
    assert.ok(entry.includes('path="/lineage/panorama/:assetId"'));
    assert.ok(entry.includes('path="/lineage/universe/:assetId" element={<LegacyPanoramaRedirect />}'));
});
