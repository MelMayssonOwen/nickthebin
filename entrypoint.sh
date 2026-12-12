#!/bin/sh
# Start nginx + a GoAccess loop that rebuilds the traffic dashboard from the logs.
# The log lives on a persistent /data volume so history survives redeploys.
LOG=/data/access.log
OUT=/usr/share/nginx/html/goaccess/index.html

# Load one bcrypt htpasswd record at runtime. Base64 keeps dollar signs out of
# environment interpolation. An empty file leaves Basic Auth closed to everyone.
AUTH_TMP=$(mktemp) || exit 1
if [ -z "${STATS_HTPASSWD_B64:-}" ] ||
   ! printf '%s' "$STATS_HTPASSWD_B64" | base64 -d > "$AUTH_TMP" 2>/dev/null ||
   [ "$(awk 'END { print NR }' "$AUTH_TMP")" != 1 ] ||
   ! grep -Eq '^[A-Za-z0-9._-]+:\$2[aby]\$[0-9]{2}\$[./A-Za-z0-9]{53}$' "$AUTH_TMP"; then
  : > "$AUTH_TMP"
  printf '%s\n' 'GoAccess has no valid runtime credential. The stats page stays locked.' >&2
fi
if ! install -m 0640 -o root -g nginx "$AUTH_TMP" /etc/nginx/.htpasswd; then
  rm -f "$AUTH_TMP"
  exit 1
fi
rm -f "$AUTH_TMP"
unset STATS_HTPASSWD_B64

mkdir -p /data /usr/share/nginx/html/goaccess
[ -f "$LOG" ] || touch "$LOG"          # never wipe — it persists across versions
if [ ! -s "$OUT" ]; then
  printf '<!doctype html><meta charset="utf-8"><title>Stats</title><body style="font-family:monospace;background:#111;color:#ccc;padding:2rem">Stats warming up — visit the site, then refresh in ~30s.</body>' > "$OUT"
fi

# rebuild the report every 30s from the full (persistent) log
(
  while true; do
    goaccess "$LOG" -o "$OUT" --log-format=COMBINED --html-report-title='Nick the Bin — traffic' >/dev/null 2>&1 || true
    sleep 30
  done
) &

# This listener is loopback-only; nginx exposes only the four adapter routes.
node /opt/autoseo/server.mjs &

exec nginx -g 'daemon off;'
