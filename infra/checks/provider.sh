#!/bin/sh
set -eu
export AGENT_SERVICE_TOKEN=$(openssl rand -hex 32)
export PROVIDER_TOKEN=$AGENT_SERVICE_TOKEN
export HOST=127.0.0.1 PORT=3195 MODEL_MODE=mock
export DATA_DIR=$(mktemp -d)
node agent-provider-service/src/server.mjs &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT
curl --retry 10 --retry-connrefused --retry-delay 1 -fsS http://127.0.0.1:3195/health
pnpm provider:contract http://127.0.0.1:3195 --allow-http
