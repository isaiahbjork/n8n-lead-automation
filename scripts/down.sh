#!/usr/bin/env bash
# Stops the stack. --purge also removes the n8n data volume (the owner, credentials and executions).
set -uo pipefail
cd "$(dirname "$0")/.."
if [ -f out/standins.pid ]; then kill "$(cat out/standins.pid)" 2>/dev/null || true; rm -f out/standins.pid; fi
docker rm -f ridgeline-n8n ridgeline-mailpit >/dev/null 2>&1 || true
docker network rm ridgeline-n8n >/dev/null 2>&1 || true
if [ "${1:-}" = "--purge" ]; then docker volume rm ridgeline-n8n-data >/dev/null 2>&1 || true; fi
echo stopped
