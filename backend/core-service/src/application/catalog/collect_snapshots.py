from domains.catalog.collectors.runner import run_daily_collection
from domains.catalog.models import CollectionRun, CollectorStatus
from domains.catalog.repositories.collection_transactions import (
    CollectionStage,
    TransactionalCollectionStore,
)
from settings.portal import DwhCollectorSettings


class _RollbackFailedStage(Exception):
    def __init__(self, run: CollectionRun) -> None:
        super().__init__(run.collector_name)
        self.run = run


def collect_snapshots(
    store: TransactionalCollectionStore,
    *,
    settings: DwhCollectorSettings,
    schemas: tuple[str, ...] | None,
) -> dict[str, CollectionRun]:
    """Publish ordinary collection results and run statuses in one Portal transaction."""
    with store.collection_transaction() as transaction:

        def run_stage(collect: CollectionStage) -> CollectionRun:
            try:
                with transaction.stage():
                    run = collect()
                    if run.status == CollectorStatus.FAILED:
                        raise _RollbackFailedStage(run)
            except _RollbackFailedStage as failed:
                run = failed.run
            # Diagnostic status survives a stage rollback, but not a full run rollback.
            return transaction.store.add_collection_run(run)

        return run_daily_collection(
            transaction.store, settings=settings, schemas=schemas, run_stage=run_stage
        )
