#!/usr/bin/env bash
# Redeploy a Komodo stack through its webhook, then check the version that is online.
#
# Env: KOMODO_URL, KOMODO_WEBHOOK_SECRET, KOMODO_STACK, VERSION,
#      MCP_PUBLIC_URL (optional: public address of the MCP server, used for the check).
# Response bodies are never printed: workflow logs are public.
set -euo pipefail

: "${KOMODO_STACK:?}" "${VERSION:?}"
CHECK_TRIES="${CHECK_TRIES:-36}"
INTERVAL="${INTERVAL:-10}"
MIN_UPTIME="${MIN_UPTIME:-45}"

fail() { echo "::error::$*"; exit 1; }

for name in KOMODO_URL KOMODO_WEBHOOK_SECRET; do
  [ -n "${!name:-}" ] || fail "Secret $name is not set (Settings > Secrets and variables > Actions)."
done

# Same signed request as a GitHub push webhook on main. The secret goes through the
# environment, not the command line.
payload='{"ref":"refs/heads/main"}'
signature="$(PAYLOAD="$payload" node -e '
  const { createHmac } = require("node:crypto");
  process.stdout.write(createHmac("sha256", process.env.KOMODO_WEBHOOK_SECRET).update(process.env.PAYLOAD).digest("hex"));
')"

status="$(curl -s --max-time 60 -o /dev/null -w '%{http_code}' \
  -H 'Content-Type: application/json' \
  -H "X-Hub-Signature-256: sha256=$signature" \
  --data "$payload" "${KOMODO_URL%/}/listener/github/stack/$KOMODO_STACK/deploy" || true)"
case "$status" in
  200) echo "Komodo accepted the webhook." ;;
  000) fail "Komodo is unreachable: check KOMODO_URL (public https address, no path)." ;;
  401 | 403) fail "Komodo refused the webhook (HTTP $status): KOMODO_WEBHOOK_SECRET must match the stack's webhook secret." ;;
  *) fail "The webhook failed (HTTP $status)." ;;
esac

if [ -z "${MCP_PUBLIC_URL:-}" ]; then
  echo "::warning::Variable MCP_PUBLIC_URL is not set: the deployed version was not checked."
  exit 0
fi

# Komodo answers before deploying, and says nothing if the deploy is skipped or fails: ask
# the server itself. The minimum uptime rules out a server that starts, then crashes.
seen="no answer"
for ((i = 0; i < CHECK_TRIES; i++)); do
  sleep "$INTERVAL"
  answer="$(curl -s --max-time 10 "${MCP_PUBLIC_URL%/}/ready" || true)"
  online="$(jq -r 'if .ready == true then "\(.version) \(.uptime | floor)" else empty end' <<<"$answer" 2>/dev/null || true)"
  if [[ ! "$online" =~ ^[0-9A-Za-z.+-]+\ [0-9]+$ ]]; then
    seen="no valid answer"
  else
    version="${online% *}"
    uptime="${online#* }"
    seen="version $version, up for ${uptime}s"
    if [ "$version" = "$VERSION" ] && [ "$uptime" -ge "$MIN_UPTIME" ]; then
      echo "Online: $seen."
      exit 0
    fi
  fi
  echo "Waiting for $VERSION ($seen)"
done
fail "Version $VERSION is not online ($seen). In the Komodo stack, check Updates, 'Webhook Force Deploy' and KOMODO_MCP_IMAGE_TAG (a moving tag such as 1)."
