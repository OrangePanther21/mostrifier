#!/bin/sh
set -eu

export DATA_DIR="/data"
export WEB_HOST="0.0.0.0"
export WEB_PORT="12598"

mkdir -p /data

exec tini -- node /app/dist/index.js
