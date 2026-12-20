"""CLI: run portal collectors into the configured PortalStore.

Usage (from backend/core-service with PYTHONPATH=.):

    APP_PORTAL_STORE=sql python -m domains.catalog.collect

Wipe previous portal snapshots, then collect:

    APP_PORTAL_STORE=sql python -m domains.catalog.collect --reset

Airflow lineage matching:

    python -m domains.catalog.collect --airflow-lineage-mode catalog
    python -m domains.catalog.collect --airflow-lineage-mode code

Limit the catalog scan without removing previously collected schemas.

    python -m domains.catalog.collect --schemas raw
    python -m domains.catalog.collect --schemas raw,core

Optional DWH connection for live collectors:

    APP_DWH_PSG_HOST=... APP_DWH_PSG_DB=... APP_DWH_PSG_USER=... APP_DWH_PSG_PASS=...
"""

from __future__ import annotations

import argparse
import json
import logging
import sys
from pathlib import Path
from typing import Literal

from domains.catalog.db_targets import format_database_targets
from domains.catalog.runtime import create_portal_store, get_portal_settings
from domains.catalog.services.collection_service import (
    CollectionService,
    CollectOptions,
    normalize_schema_names,
)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Run DWH Portal collectors")
    parser.add_argument(
        "--dbt-history-only",
        action="store_true",
        help="Import published dbt runs only, without changing catalog or reading the DWH",
    )
    parser.add_argument(
        "--reset",
        action="store_true",
        help="Purge sol_dwh_portal snapshots before collecting (APP_PORTAL_RESET_ON_COLLECT)",
    )
    parser.add_argument(
        "--airflow-lineage-mode",
        choices=("catalog", "code"),
        default=None,
        help="Airflow WRITES_TO matching: catalog (snapshot tables) or code (DAG AST)",
    )
    parser.add_argument(
        "--schemas",
        default=None,
        help=(
            "Comma-separated PostgreSQL schemas. Omit to collect every user schema. "
            "Omitted schemas are preserved without reset."
        ),
    )
    parser.add_argument(
        "--auto-collect-dependencies",
        action="store_true",
        help="Recursively include PostgreSQL view sources",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    logging.basicConfig(
        level=logging.INFO, stream=sys.stderr, format="%(levelname)s %(name)s: %(message)s"
    )
    settings = get_portal_settings()
    if args.dbt_history_only:
        from domains.catalog.collection.collectors.dbt_history import (
            DbtHistoryCollector,
            discover_bundles,
            target_mode,
        )
        from domains.catalog.models import CollectorStatus
        from settings.portal import DwhCollectorSettings

        if (
            args.reset
            or args.schemas
            or args.airflow_lineage_mode
            or args.auto_collect_dependencies
        ):
            print(
                "--dbt-history-only cannot be combined with full collection options",
                file=sys.stderr,
            )
            return 2
        dwh = DwhCollectorSettings()
        if settings.store != "sql" or not dwh.dbt_root or dwh.dbt_manifests:
            print(
                "--dbt-history-only requires APP_PORTAL_STORE=sql and APP_DWH_DBT_ROOT",
                file=sys.stderr,
            )
            return 2
        root = Path(dwh.dbt_root)
        store = create_portal_store(settings)
        mask = root if target_mode(root) else None
        if mask is not None:
            bundles, rejected = [], 0
        elif not root.is_dir() or root.is_symlink():
            # Report a mount/configuration failure rather than a successful empty scan.
            bundles, rejected = [], 1
        else:
            bundles, rejected = discover_bundles(root)
        run = DbtHistoryCollector(store, bundles, rejected, mask=mask).collect()
        print(run.model_dump_json(indent=2))
        return 0 if run.status == CollectorStatus.SUCCESS else 1
    store = create_portal_store(settings)
    mode: Literal["catalog", "code"] | None = args.airflow_lineage_mode
    schemas = normalize_schema_names([args.schemas] if args.schemas else None)
    reset = args.reset or settings.reset_on_collect
    print(format_database_targets(), file=sys.stderr)
    print(
        f"portal store={settings.store} seed_demo={settings.seed_demo and settings.store == 'memory'} "
        f"reset={reset} airflow_lineage_mode={mode or 'env'} "
        f"schemas={','.join(schemas) if schemas else 'all'}",
        file=sys.stderr,
    )
    result = CollectionService(store, settings).run(
        CollectOptions(
            reset=args.reset,
            airflow_lineage_mode=mode,
            schemas=schemas,
            auto_collect_dependencies=args.auto_collect_dependencies,
        )
    )
    if result.reset:
        print("purged previous portal snapshots", file=sys.stderr)
    print(json.dumps(result.as_dict(), indent=2, default=str))
    return 1 if result.failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
