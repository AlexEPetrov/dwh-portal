from collections.abc import Callable
from contextlib import AbstractContextManager
from typing import Protocol, runtime_checkable

from domains.catalog.models import CollectionRun
from domains.catalog.repositories.ports import PortalStore

CollectionStage = Callable[[], CollectionRun]


class CollectionTransaction(Protocol):
    @property
    def store(self) -> PortalStore: ...

    def stage(self) -> AbstractContextManager[None]: ...


@runtime_checkable
class TransactionalCollectionStore(Protocol):
    def collection_transaction(self) -> AbstractContextManager[CollectionTransaction]: ...
