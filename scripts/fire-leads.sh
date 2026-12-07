#!/usr/bin/env bash
# Sends the five sample leads to the live webhook, then one invalid lead (expect a 422).
# Before lead 4 the Claude stand-in is told to answer the next call with a 529, so that run
# goes through n8n's retry. Prints one line per lead: elapsed seconds and the form's response.
set -uo pipefail
cd "$(dirname "$0")/.."
HOOK=${HOOK:-http://localhost:5688/webhook/ridgeline-lead}
STANDINS=${STANDINS:-http://localhost:4710}
n=$(node -e 'console.log(require("./samples/leads.json").length)')
for i in $(seq 0 $((n-1))); do
  [ "$i" = 3 ] && curl -s -X POST "$STANDINS/_chaos" -d '{"failNext":1}' >/dev/null
  body=$(node -e "console.log(JSON.stringify(require('./samples/leads.json')[$i]))")
  start=$(python3 -c 'import time;print(time.time())')
  out=$(curl -s -X POST "$HOOK" -H 'content-type: application/json' -d "$body")
  end=$(python3 -c 'import time;print(time.time())')
  printf 'lead %d  %.2fs  %s\n' $((i+1)) "$(python3 -c "print($end-$start)")" "$out"
done
printf 'invalid  %s\n' "$(curl -s -w ' HTTP %{http_code}' -X POST "$HOOK" -H 'content-type: application/json' -d @samples/invalid-lead.json)"
