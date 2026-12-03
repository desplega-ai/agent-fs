#!/bin/bash
# Fly machine entrypoint: Caddy (TLS on :443 and :80) in front of the API on :7433.
# When either process exits, stop the other and exit, so Fly restarts the machine.
set -u
# Always this app's *.fly.dev name; AGENT_FS_TLS_EXTRA_HOSTS (comma-separated, a Fly secret
# or env) adds custom domains. Their DNS must point at this app's dedicated IPs.
export AGENT_FS_TLS_HOSTS="${FLY_APP_NAME}.fly.dev${AGENT_FS_TLS_EXTRA_HOSTS:+, $AGENT_FS_TLS_EXTRA_HOSTS}"
caddy run --config /etc/agent-fs-fly/Caddyfile --adapter caddyfile &
caddy=$!
bun run packages/cli/dist/cli.js server &
app=$!
# SIGTERM from Fly: forward it, then wait below for the API's write drain (kill_timeout).
trap 'kill -TERM "$app" "$caddy" 2>/dev/null' TERM INT
wait -n "$app" "$caddy"
status=$?
kill -TERM "$app" "$caddy" 2>/dev/null
wait
exit "$status"
