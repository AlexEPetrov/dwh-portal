"""Consistent stage progress logging (stdout remains available for CLI JSON)."""
from __future__ import annotations
import logging
import time

logger = logging.getLogger(__name__)


def run_logged(name, execute, collect):
    started = time.monotonic()
    logger.info("collect: stage=%s started", name)
    try:
        run = execute(collect)
    except Exception:
        logger.exception("collect: stage=%s failed", name)
        raise
    logger.info("collect: stage=%s status=%s elapsed_ms=%d", name, run.status,
                (time.monotonic() - started) * 1000)
    return run
