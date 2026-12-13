#!/usr/bin/env bash
# Full local verification. Requires the API virtualenv and node_modules to be
# installed, and the local test database (klurien_test by default) to exist.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "== API lint =="
(cd services/api && .venv/bin/ruff check app tests)

echo "== API tests =="
(cd services/api && .venv/bin/python -m pytest -q -p no:warnings)

echo "== Web lint =="
(cd apps/web && npm run lint)

echo "== Web types =="
(cd apps/web && npx tsc --noEmit)

echo "== Web build =="
(cd apps/web && npm run build)

echo "All checks passed."
