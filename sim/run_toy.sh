#!/bin/bash
# Demo 1 run: Relate server + N Claude Code agents building Linkshelf from the seeded backlog (ECO-16, workstream B).
#
#   run_toy.sh [-a AGENTS] [-n ISSUES] [-i RUN_ID] [-k KEYFILE]
#     -a  number of agents            (default 4)
#     -n  backlog size, 1..25         (default 25; the first N issues of seed_toy.py's ORDER: -n 2 is S1 -> S2)
#     -i  run id                      (default toy-YYYYmmdd-HHMMSS)
#     -k  env file with ANTHROPIC_API_KEY (default ~/.config/relate-booth/anthropic.env; passed only with --env-file)
#   The booth launcher specifies the image, scratch directory, and Docker resource names.
#   Agents wait for RUN_DIR/start. TOY_SEED_ONLY=1 exits after seeding without reading a key file.
#
# What it does
#   - Runs Relate: HTTP on 127.0.0.1:7474 (published), Bolt on 7687 (not published).
#   - Copies the starter to $RUN/repo and mounts it at /work in every agent: one shared working tree.
#   - Seeds the backlog, runs the agents, then writes the snapshot and summary. The booth launcher stops Relate.
# Outputs (all under $TOY_RUNS/<run-id>/)
#   agents/agent<N>/transcript.jsonl  live stream-json, scrubbed of keys and the password as it is written
#   page.env       mode 600, for the demo page's local helper only. Variables:
#                  RELATE_HTTP_URL (http://127.0.0.1:7474), RELATE_DATABASE (neo4j), RELATE_USER, RELATE_PASSWORD
#   store/         the Relate store (the snapshot to replay: `relate serve --database <dir>`)
#   snapshot.json  issues, links, events dumped at the end;  repo/  the code the agents wrote
#   run.json       agents, issues, wall time, cost;  idmap.json  backlog key (S1...) -> issue id
#   $TOY_RUNS/current  symlink to the active run (set before the agents start)
set -uo pipefail
NA=4; NI=25; RID=$(date +%Y%m%d-%H%M%S); RID="toy-$RID"; KEYFILE=$HOME/.config/relate-booth/anthropic.env
while getopts "a:n:i:k:" o; do case $o in a) NA=$OPTARG;; n) NI=$OPTARG;; i) RID=$OPTARG;; k) KEYFILE=$OPTARG;; *) sed -n 2,13p "$0"; exit 2;; esac; done
S=$(cd "$(dirname "$0")" && pwd)
IMG=${TOY_IMAGE:?Start with booth/booth.py}; MODEL=${MODEL:-claude-sonnet-5-5}; MAX_TURNS=${MAX_TURNS:-200}; TIMEOUT_S=${TIMEOUT_S:-300}
RUNS=${TOY_RUNS:?Start with booth/booth.py}; REPO=${TOY_REPO:?Start with booth/booth.py}
PREFIX=${TOY_PREFIX:?Start with booth/booth.py}; NET=${TOY_NET:?Start with booth/booth.py}
case "$RID" in ''|*[!a-zA-Z0-9-]*) echo "invalid run id" >&2; exit 2;; esac
R=$RUNS/$RID; SRV=$PREFIX-srv
if [ "${TOY_SEED_ONLY:-0}" != 1 ] && [ ! -r "$KEYFILE" ]; then echo "no key file $KEYFILE" >&2; exit 1; fi
docker image inspect "$IMG" >/dev/null 2>&1 || { echo "missing image $IMG" >&2; exit 1; }
[ ! -e "$R" ] && [ ! -L "$R" ] || { echo "booth run already exists" >&2; exit 1; }
docker network create --label "relate.booth.session=$PREFIX" "$NET" >/dev/null || exit 1
CONTAINER_OPTS=(--rm --pull never --label "relate.booth.session=$PREFIX" --network "$NET")
PASS=$(openssl rand -hex 12)
mkdir -p "$R/store" "$R/agents" && cp -a "$REPO" "$R/repo" && chmod -R a+rwX "$R" || exit 1
( umask 077
  printf 'WT_URI=bolt://%s:7687\nWT_PASS=%s\n' "$SRV" "$PASS" > "$R/server.env"
  printf 'RELATE_HTTP_URL=http://127.0.0.1:7474\nRELATE_DATABASE=neo4j\nRELATE_USER=neo4j\nRELATE_PASSWORD=%s\n' "$PASS" > "$R/page.env" )
chmod 600 "$R/server.env" "$R/page.env"
docker run -d "${CONTAINER_OPTS[@]}" --name "$SRV" --cpus 4 --memory 4g -p 127.0.0.1:7474:7474 -v "$R/store":/data --entrypoint relate "$IMG" \
  serve --database /data/store --host 0.0.0.0 --http 7474 --bolt 7687 --auth "neo4j:$PASS" >/dev/null || exit 1
sleep 3
docker run "${CONTAINER_OPTS[@]}" --env-file "$R/server.env" -e WT_ACTOR=seed -v "$S":/s:ro -v "$R":/r --entrypoint python3 "$IMG" \
  /s/seed_toy.py "$NI" /r/idmap.json || exit 1
ln -sfn "$R" "$RUNS/current" || exit 1
touch "$R/ready" || exit 1
if [ "${TOY_SEED_ONLY:-0}" = 1 ]; then exit 0; fi
while [ ! -f "$R/start" ]; do sleep 0.2; done
SCRUB() { PW=$PASS perl -pe 'BEGIN{$|=1} s/sk-ant-[A-Za-z0-9_-]+/sk-ant-REDACTED/g; s/\Q$ENV{PW}\E/WT-PASSWORD-REDACTED/g'; }
START=$(date +%s)
for k in $(seq 1 "$NA"); do
  A="agent$k"; mkdir -p "$R/agents/$A"; chmod a+rwX "$R/agents/$A"
  sed -e "s/{AGENT}/$A/" -e "s/{N}/$NA/" "$S/prompt_toy.md" > "$R/agents/$A/prompt.md"
  ( timeout --kill-after=30 "$TIMEOUT_S" docker run -i "${CONTAINER_OPTS[@]}" --name "$PREFIX-toy-$RID-$A" --env-file "$KEYFILE" --env-file "$R/server.env" -e "WT_ACTOR=$A" \
      -e "GIT_AUTHOR_NAME=$A" -e "GIT_COMMITTER_NAME=$A" -e "GIT_AUTHOR_EMAIL=$A@linkshelf.local" -e "GIT_COMMITTER_EMAIL=$A@linkshelf.local" \
      -e 'GIT_CONFIG_COUNT=1' -e 'GIT_CONFIG_KEY_0=safe.directory' -e 'GIT_CONFIG_VALUE_0=/work' \
      --cpus 2 --memory 4g -v "$R/repo":/work -w /work "$IMG" \
      bash -c 'claude -p "$(cat)" --model "$1" --max-turns "$2" --output-format stream-json --verbose --dangerously-skip-permissions' _ "$MODEL" "$MAX_TURNS" \
      < "$R/agents/$A/prompt.md" 2> "$R/agents/$A/stderr.log" | SCRUB >> "$R/agents/$A/transcript.jsonl"
    echo "${PIPESTATUS[0]}" > "$R/agents/$A/exit"; date +%s > "$R/agents/$A/end" ) &
done
wait
END=$(date +%s)
docker run "${CONTAINER_OPTS[@]}" --env-file "$R/server.env" --entrypoint sh "$IMG" -c '
  q() { wt query "$1"; }
  printf "{\"issues\":"; q "MATCH (i:Issue) RETURN properties(i) AS p"
  printf ",\"links\":"; q "MATCH (a:Issue)-[r]->(b:Issue) RETURN a.id AS a, type(r) AS rel, b.id AS b"
  printf ",\"events\":"; q "MATCH (e:Event)-[:ON]->(i:Issue) RETURN i.id AS id, e.actor AS actor, e.kind AS kind, e.at AS at, e.detail AS detail ORDER BY e.at"
  printf "}" ' > "$R/snapshot.json" 2> "$R/snapshot.err"
for f in "$R"/agents/*/*.jsonl "$R"/agents/*/*.log "$R"/*.err "$R"/snapshot.json; do
  [ -f "$f" ] || continue
  sed -i '' -E 's/sk-ant-[A-Za-z0-9_-]+/sk-ant-REDACTED/g' "$f"
  grep -q "$PASS" "$f" && sed -i '' "s/$PASS/WT-PASSWORD-REDACTED/g" "$f"
done
python3 -I "$S/summarize_toy.py" "$R" "$NA" "$NI" "$((END-START))" "$MODEL"
