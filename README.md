# Linkshelf coordination demo

Four coding agents build a small bookmarks app while sharing a backlog in Relate. The agents need internet to use the hosted model; Relate, the work graph on screen, and Linkshelf run on the booth Mac. If the connection drops, switch to [The Opening Rush](booth/opening-rush.html), a clearly labeled replay of two earlier runs.

## Run it live

From this repo’s root:

```sh
python3 -I booth/booth.py live --key-file "$HOME/.config/relate-booth/anthropic.env"
```

1. The launcher opens the dashboard with 25 tasks already in the graph. Point out the lines between tasks: some work must finish before other tasks become available.
2. Back in the terminal, press Enter when you're ready to start the four agents. Return to the dashboard. Watch the first claims in the feed: Relate picks and reserves a task in the same database operation, so two agents cannot claim it at once.
3. When the run finishes, open Linkshelf from the dashboard or at `http://127.0.0.1:8000/`. The run stays on screen until you close it. Start a new session to reset to a fresh backlog and starter app.

**If the live run stalls:** press Ctrl-C in the launcher terminal, then double-click `booth/opening-rush.html`. Use **Start replay** or **Next event** to follow each agent’s timeline. Select a marker to see its exact time and task. No internet, server, or API key is needed. In those recorded runs, both approaches finished correctly; coordinating through the shared file took more retries. Don't present the replay as a live run or its two examples as a speed benchmark.

## Set up a demo machine

Use a Mac with Apple silicon, Chrome, a running local Docker engine with the home folder shared, Git, Python 3.10 or later, Node.js 22 or later with npm, and GNU `timeout` (`brew install coreutils`).

From the repo root:

```sh
npm ci --prefix demo-web
docker build --tag 'relate-agent-orch-demo:booth' .
python3 -I booth/booth.py preview
```

The first Docker build downloads dependencies and compiles Relate from a pinned commit. It needs internet but no API key or prebuilt demo image. The standalone offline replay does not need Docker or npm.

For a live run, save an approved demo API key to `~/.config/relate-booth/anthropic.env`. Create the directory if needed. The file should contain only one `ANTHROPIC_API_KEY=…` line. Set owner-only permissions with `chmod 600 "$HOME/.config/relate-booth/anthropic.env"`. If you save the file elsewhere, change `--key-file` in the `live` and `smoke` commands to point to it. Do not put the key in the terminal command or on the booth screen. The launcher starts each run from the bundled synthetic starter, with a fresh Git history.

## Rehearse on the actual booth machine

| Command from the repo root | What to check |
|---|---|
| `python3 -I booth/booth.py preview` | No key or charges. The browser shows 25 tasks and Linkshelf is available. Enter closes it; running preview again starts clean. |
| `python3 -I booth/booth.py smoke --key-file "$HOME/.config/relate-booth/anthropic.env"` | Paid, after Enter. One agent closes the two seeded tasks and the dashboard shows the live commands. The previous two-task stage smoke took 15 seconds and used about $0.05; not a cap. |
| `python3 -I booth/booth.py live --key-file "$HOME/.config/relate-booth/anthropic.env"` | Paid, after Enter. Rehearse one full run, watch the conclusion, and check the app. The previous recorded run with this starter took 134 seconds and used $0.97; venue performance may differ. |
| Double-click `booth/opening-rush.html` with Wi-Fi off | Playback, step, and reset work. Keep the file handy even when live mode works. |

The launcher binds all four services to `127.0.0.1` and refuses to start if ports 5173, 5175, 7474, or 8000 are busy. Stop the other demo or use the replay. If a run fails, the terminal gives the path to private logs under `~/Library/Caches`; don't distribute them with the kit.

## Repo contents

- `booth/`: launcher, synthetic Linkshelf starter, and offline replay.
- `sim/`, `wt.py`, `skill/`: task seeding, agent runner, and shared work tracker.
- `demo-web/`: live graph dashboard and its local command feed. The bundled Relate browser engine was built from `b59d211`; its [license](demo-web/src/wasm/LICENSE) is included.
