from types import SimpleNamespace

from domains.catalog.analysis.models import TableRef
from domains.catalog.resolution.table_targets import TableTargetIndex, catalog_write_targets
from domains.catalog.models import AssetType


def asset(schema, name='orders', database='dwh', unresolved=False, deleted=False):
    return SimpleNamespace(name=name, deleted_at=object() if deleted else None,
                           asset_type=AssetType.TABLE,
                           attributes={'schema': schema, 'database': database, 'unresolved': unresolved})


def test_explicit_schema_is_never_replaced_with_unique_other_schema():
    other = asset('mart')
    index = TableTargetIndex([other])
    assert index.match(TableRef('raw', 'orders')) is None
    assert index.match(TableRef(None, 'orders')) is other


def test_unqualified_ambiguous_and_explicit_qualified():
    raw, mart = asset('raw'), asset('mart')
    index = TableTargetIndex([raw, mart])
    assert index.match(TableRef(None, 'orders')) is None
    assert index.match(TableRef('raw', 'orders')) is raw
    assert index.match(TableRef(None, 'dwh.mart.orders')) is mart


def test_unresolved_and_deleted_are_not_candidates():
    real = asset('raw')
    index = TableTargetIndex([real, asset('raw', unresolved=True), asset('raw', deleted=True)])
    assert index.match(TableRef('raw', 'orders')) is real


def test_catalog_targets_paginate_beyond_first_page():
    assets = [asset('raw', str(i)) for i in range(2001)]
    class Store:
        def list_assets(self, query):
            offset = (query.page - 1) * query.page_size
            return assets[offset:offset+query.page_size], len(assets)
    assert catalog_write_targets(Store(), {AssetType.TABLE}) == assets
