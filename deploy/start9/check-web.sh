#!/bin/sh
set -eu

if curl -fsS http://127.0.0.1:12598/api/health >/dev/null 2>&1; then
  exit 0
else
  echo "Mostrifier Web UI is starting up or unreachable" >&2
  exit 61
fi
