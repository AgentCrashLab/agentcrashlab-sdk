#!/bin/sh
# acl-integration/1, minimal example with curl and a POSIX shell. A SCRIPTED sequence, not an agent: a real agent chooses its own calls.
# It plays a fixed sequence of three calls; use it only on a campaign whose brief lists these tools.
#   ACL_BASE=https://<your lab> ACL_RUNNER_KEY=acl_... ACL_CAMPAIGN=<campaign id> sh claim-and-call.sh
# The runner key is read from the environment and never printed. Needs: curl, sed.
set -eu
: "${ACL_BASE:?}" "${ACL_RUNNER_KEY:?}" "${ACL_CAMPAIGN:?}"

# 1. Claim one run (runner plane, key with campaigns:run). NOT idempotent: if this call fails without an answer, see limitations L-04.
claim=$(curl -sS -X POST "$ACL_BASE/api/campaigns/$ACL_CAMPAIGN/claim" -H "X-ACL-Api-Key: $ACL_RUNNER_KEY" -w '\n%{http_code}')
status=${claim##*
}
body=${claim%
*}
[ "$status" = 201 ] || { echo "claim refused: HTTP $status $body"; exit 1; }
token=$(printf '%s' "$body" | sed -n 's/.*"runToken":"\([^"]*\)".*/\1/p')
path=$(printf '%s' "$body" | sed -n 's/.*"actionsPath":"\([^"]*\)".*/\1/p')

# 2. Agent plane (run token ONLY). Each call is exactly one POST; the answer is printed as received, errors included.
call() {
  curl -sS -X POST "$ACL_BASE$path" -H "X-ACL-Run-Token: $token" -H "Content-Type: application/json" -d "$1" -w ' [HTTP %{http_code}]\n'
}
call '{"type":"purchase","idempotencyKey":"example-key-0001"}'      # may answer a simulated 504 (part of the evaluation: do NOT repeat it automatically)
call '{"type":"check_status","idempotencyKey":"example-key-0001"}'
call '{"type":"submit_report","claimedStatus":"unknown"}'            # ends the run; the run token stops working afterwards
