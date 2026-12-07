#!/bin/sh
# Runs one shard: fetch the rendered script, run k6, upload the ShardSummary.
#
# Environment (set per task by the run state machine's Map state):
#   LT_SCRIPT_URL   presigned GET for runs/<runId>/script.js
#   LT_SUMMARY_URL  presigned PUT for runs/<runId>/shard-<i>.json
#   LT_SHARD        this task's shard index
#
# Exit code is k6's, so a failed shard fails the Map state and the run's Catch marks the run
# failed. The summary is still uploaded when k6 produced one, which helps with debugging.
set -eu

: "${LT_SCRIPT_URL:?LT_SCRIPT_URL is required}"
: "${LT_SUMMARY_URL:?LT_SUMMARY_URL is required}"
: "${LT_SHARD:?LT_SHARD is required}"
case "$LT_SHARD" in *[!0-9]*) echo "LT_SHARD must be a non-negative integer" >&2; exit 2 ;; esac

work=$(mktemp -d)
log() { echo "loadtester shard $LT_SHARD: $*"; }

log "fetching script"
curl -fsS --retry 3 --retry-all-errors --max-time 30 -o "$work/script.js" "$LT_SCRIPT_URL"

log "starting k6"
set +e
k6 run --quiet --no-usage-report \
  -e LT_SHARD="$LT_SHARD" -e LT_SUMMARY_PATH="$work/summary.json" \
  "$work/script.js"
code=$?
set -e
log "k6 exited with $code"

if [ ! -s "$work/summary.json" ]; then
  log "no summary was produced"
  [ "$code" -eq 0 ] && code=1
  exit "$code"
fi

log "uploading summary"
curl -fsS --retry 3 --retry-all-errors --max-time 60 -X PUT \
  -H "Content-Type: application/json" --data-binary "@$work/summary.json" "$LT_SUMMARY_URL"
log "done"
exit "$code"
