#!/bin/sh
set -eu

umask 077
export DATA_DIR="/data"
export WEB_HOST="0.0.0.0"
export WEB_PORT="12598"

mkdir -p /data

if [ ! -r /data/start9/config.json ]; then
  echo "Missing StartOS configuration. Open Mostrifier Config and set the Web UI token and allowed hosts." >&2
  exit 1
fi

# Load StartOS config without evaluating it as shell code, then preserve tini as PID 1.
exec tini -- node --input-type=module -e '
import { readFileSync } from "node:fs";
const config = JSON.parse(readFileSync("/data/start9/config.json", "utf8"));
const token = config["web-auth-token"];
const allowedHosts = config["web-allowed-hosts"];
if (typeof token !== "string" || !token || typeof allowedHosts !== "string" || !allowedHosts) {
  throw new Error("StartOS Web UI authentication configuration is incomplete");
}
process.env.WEB_AUTH_TOKEN = token;
process.env.WEB_ALLOWED_HOSTS = allowedHosts;
await import("file:///app/dist/index.js");
'
