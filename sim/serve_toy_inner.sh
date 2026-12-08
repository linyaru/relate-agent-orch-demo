#!/bin/bash
# Runs INSIDE the container (see serve_toy.sh). /repo is the run's repo (read-only). Every 2 s: if the code or static
# files changed, copy them, health-check the new version on a staging port, and only then swap it in on :8000.
# A version that fails to start (syntax error, crash, no answer) is skipped until the files change again; the last
# working version stays up.
export PYTHONDONTWRITEBYTECODE=1 HOST=0.0.0.0 LINKSHELF_DATA=/tmp/data/bookmarks.json
mkdir -p /tmp/data /tmp/srv; LIVE=""; LASTFP=""; N=0
fp() { (cd /repo && find . -type f \( -name '*.py' -o -path './static/*' \) -not -path './.git/*' -not -name 'test_*' -exec stat -c '%n %Y %s' {} + 2>/dev/null | sort | cksum); }
up() { python3 - "$1" <<'PY'
import sys, time, urllib.request
for _ in range(15):
    try:
        if urllib.request.urlopen(f"http://127.0.0.1:{sys.argv[1]}/", timeout=1).status == 200: sys.exit(0)
    except Exception: time.sleep(0.2)
sys.exit(1)
PY
}
while true; do
  F=$(fp)
  if [ "$F" != "$LASTFP" ]; then
    LASTFP=$F; N=$((N+1)); D=/tmp/srv/v$N; rm -rf "$D"; mkdir -p "$D"
    (cd /repo && tar cf - --exclude=.git .) | tar xf - -C "$D"
    (cd "$D" && PORT=8001 exec python3 app.py >/tmp/cand.log 2>&1) & echo $! > /tmp/cand.pid
    if up 8001; then
      CP=$(cat /tmp/cand.pid); kill "$CP" 2>/dev/null; wait "$CP" 2>/dev/null
      [ -n "$LIVE" ] && kill "$LIVE" 2>/dev/null && wait "$LIVE" 2>/dev/null
      (cd "$D" && PORT=8000 exec python3 app.py >/tmp/live.log 2>&1) &
      LIVE=$!; echo "$(date +%T) v$N is live"
      # sample bookmarks (data, not code) so the finished app isn't empty; once the API accepts them
      [ -f /tmp/data/.sampled ] || { python3 - <<'PY' && touch /tmp/data/.sampled && echo "$(date +%T) sample bookmarks added"; }
import json, sys, time, urllib.request
S = [("https://neo4j.com/docs/", "Neo4j documentation", ["graph", "docs"]),
     ("https://graphacademy.neo4j.com/", "Graph Academy", ["graph", "learning"]),
     ("https://docs.python.org/3/", "Python 3 documentation", ["python", "docs"]),
     ("https://developer.mozilla.org/en-US/docs/Web/CSS", "MDN: CSS", ["web", "docs"]),
     ("https://github.com/explore", "Explore GitHub", ["code"]),
     ("https://news.ycombinator.com/", "Hacker News", ["news"])]
time.sleep(1)
try:
    if json.load(urllib.request.urlopen("http://127.0.0.1:8000/api/bookmarks", timeout=2)): sys.exit(0)  # already has data
    for url, title, tags in S:
        r = urllib.request.Request("http://127.0.0.1:8000/api/bookmarks", method="POST", headers={"Content-Type": "application/json"},
                                   data=json.dumps({"url": url, "title": title, "tags": tags}).encode())
        urllib.request.urlopen(r, timeout=2)
except Exception:
    sys.exit(1)  # the API isn't there yet: try again with the next version
PY
    else
      CP=$(cat /tmp/cand.pid); kill "$CP" 2>/dev/null; wait "$CP" 2>/dev/null
      echo "$(date +%T) v$N failed to start, keeping the last working version: $(tail -n 1 /tmp/cand.log)"
    fi
  fi
  sleep 2
done
