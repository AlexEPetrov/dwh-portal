#!/bin/sh
# Drop-in CLI launcher; the helper forwards argv without rewriting it.
exec python3 "$(dirname "$0")/dbt_publish.py" "$@"
