#!/usr/bin/env bash
# Starts the local stack: the stand-in services on the host (standins/server.mjs, :4710),
# and n8n 3.4.4 and Mailpit in Docker. docker-compose.yml describes the same two containers.
# With ANTHROPIC_API_KEY set (in the environment or in .env), n8n calls api.anthropic.com
# instead of the stand-in.
set -euo pipefail
cd "$(dirname "$0")/.."
if [ -f .env ]; then set -a; . ./.env; set +a; fi

H=http://host.docker.internal:4710
if [ -n "${ANTHROPIC_API_KEY:-}" ]; then AI_BASE=https://api.anthropic.com; else AI_BASE=$H; fi
AI_BASE=${AI_BASE_URL:-$AI_BASE}

mkdir -p out
if [ -f out/standins.pid ] && kill -0 "$(cat out/standins.pid)" 2>/dev/null; then kill "$(cat out/standins.pid)"; sleep 0.3; fi
nohup node standins/server.mjs > out/standins.log 2>&1 &
echo $! > out/standins.pid

docker network create ridgeline-n8n >/dev/null 2>&1 || true
docker rm -f ridgeline-n8n ridgeline-mailpit >/dev/null 2>&1 || true
docker run -d --name ridgeline-mailpit --network ridgeline-n8n -p 8725:8025 axllent/mailpit:v1.34.1 >/dev/null
docker run -d --name ridgeline-n8n --network ridgeline-n8n -p 5688:5678 \
  --add-host host.docker.internal:host-gateway \
  -v ridgeline-n8n-data:/home/node/.n8n \
  -e GENERIC_TIMEZONE=America/New_York -e TZ=America/New_York \
  -e WEBHOOK_URL=http://localhost:5688/ \
  -e N8N_BLOCK_ENV_ACCESS_IN_NODE=false -e N8N_DIAGNOSTICS_ENABLED=false \
  -e N8N_PERSONALIZATION_ENABLED=false -e N8N_SECURE_COOKIE=false \
  -e ANTHROPIC_BASE_URL="$AI_BASE" \
  -e ANTHROPIC_API_KEY="${ANTHROPIC_API_KEY:-}" \
  -e ANTHROPIC_MODEL="${ANTHROPIC_MODEL:-claude-haiku-5-5}" \
  -e SLACK_WEBHOOK_URL="${SLACK_WEBHOOK_URL:-$H/slack/services/T0000000/B0000000/placeholder}" \
  -e TWILIO_API_BASE="${TWILIO_API_BASE:-$H/twilio}" \
  -e TWILIO_ACCOUNT_SID="${TWILIO_ACCOUNT_SID:-ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx}" \
  -e TWILIO_AUTH_TOKEN="${TWILIO_AUTH_TOKEN:-placeholder}" \
  -e TWILIO_FROM="${TWILIO_FROM:-+16145550100}" -e OWNER_MOBILE="${OWNER_MOBILE:-+16145550199}" \
  -e SHEETS_API_BASE="${SHEETS_API_BASE:-$H/sheets}" -e CRM_SHEET_ID="${CRM_SHEET_ID:-1RidgelineLeadsSheetPlaceholder}" \
  -e RUN_LOG_URL="${RUN_LOG_URL:-$H/log}" \
  n8nio/n8n:3.4.4 >/dev/null

printf 'waiting for n8n'
for _ in $(seq 1 90); do
  curl -sf http://localhost:5688/healthz >/dev/null 2>&1 && curl -sf http://localhost:4710/api/state >/dev/null 2>&1 && break
  printf '.'; sleep 1
done
echo
echo "n8n        http://localhost:5688"
echo "Mailpit    http://localhost:8725"
echo "stand-ins  http://localhost:4710 (the website form and the owner's view)"
echo "Claude     $AI_BASE"
