#!/usr/bin/env bash
# Redeploy a Komodo stack, then check that it runs the expected image and is healthy.
#
# Env: KOMODO_URL, KOMODO_API_KEY, KOMODO_API_SECRET, KOMODO_STACK, IMAGE,
#      ALLOWED_TAGS (space separated: the tags that point at the released image).
# API responses are never printed: workflow logs are public.
set -euo pipefail

: "${KOMODO_STACK:?}" "${IMAGE:?}" "${ALLOWED_TAGS:?}"
DEPLOY_TRIES="${DEPLOY_TRIES:-60}"
HEALTH_TRIES="${HEALTH_TRIES:-20}"
INTERVAL="${INTERVAL:-10}"

fail() { echo "::error::$*"; exit 1; }

for name in KOMODO_URL KOMODO_API_KEY KOMODO_API_SECRET; do
  [ -n "${!name:-}" ] || fail "Secret $name is not set (Settings > Secrets and variables > Actions)."
done
KOMODO_URL="${KOMODO_URL%/}"

body="$(mktemp)"
trap 'rm -f "$body"' EXIT

# api <read|execute>/<Request> <json> : response in $body, HTTP status on stdout.
api() {
  curl -s --max-time 60 -o "$body" -w '%{http_code}' \
    -H 'Content-Type: application/json' \
    -H @<(printf 'X-Api-Key: %s\nX-Api-Secret: %s\n' "$KOMODO_API_KEY" "$KOMODO_API_SECRET") \
    --data "$2" "$KOMODO_URL/$1" || true
}

status="$(api execute/DeployStack "$(jq -nc --arg s "$KOMODO_STACK" '{stack: $s}')")"
case "$status" in
  200) ;;
  000) fail "Komodo is unreachable: check KOMODO_URL (public https address, no path)." ;;
  401 | 403) fail "Komodo refused the request (HTTP $status): check the API key and its Execute permission on the stack." ;;
  *) fail "DeployStack failed (HTTP $status)." ;;
esac
update="$(jq -r '._id."$oid" // empty' "$body" 2>/dev/null || true)"
[ -n "$update" ] || fail "Unexpected answer from Komodo: check KOMODO_URL (a login page or proxy may be answering)."
echo "Deploy started (update $update)."

done=false
for ((i = 0; i < DEPLOY_TRIES; i++)); do
  if [ "$(api read/GetUpdate "$(jq -nc --arg id "$update" '{id: $id}')")" = 200 ] &&
    [ "$(jq -r '.status' "$body")" = Complete ]; then
    [ "$(jq -r '.success' "$body")" = true ] || fail "The deploy failed: see Updates in Komodo."
    done=true
    break
  fi
  sleep "$INTERVAL"
done
[ "$done" = true ] || fail "The deploy did not finish in time: see Updates in Komodo."
echo "Deploy complete, checking the container."

# A crash loop can look fine for a moment: require three healthy checks in a row.
healthy=0
for ((i = 0; i < HEALTH_TRIES; i++)); do
  sleep "$INTERVAL"
  if [ "$(api read/ListStackServices "$(jq -nc --arg s "$KOMODO_STACK" '{stack: $s}')")" != 200 ]; then
    healthy=0
    continue
  fi
  image="$(jq -r --arg i "$IMAGE:" '[.[].container.image // "" | select(startswith($i))][0] // empty' "$body")"
  state="$(jq -r --arg i "$IMAGE:" '[.[].container | select((.image // "") | startswith($i)) | .status // ""][0] // empty' "$body")"
  if [ -n "$image" ] && [[ " $ALLOWED_TAGS " != *" ${image##*:} "* ]]; then
    fail "The stack runs tag '${image##*:}', not this release ($ALLOWED_TAGS): update KOMODO_MCP_IMAGE_TAG in the stack's Environment."
  fi
  if [[ "$state" == *"(healthy)"* ]]; then
    healthy=$((healthy + 1))
    echo "Healthy ($healthy/3)"
    if [ "$healthy" -ge 3 ]; then
      echo "Stack $KOMODO_STACK runs $image and is healthy."
      exit 0
    fi
  else
    healthy=0
    echo "Not healthy yet: ${state:-no container}"
  fi
done
fail "The container did not become healthy: check its logs in Komodo."
