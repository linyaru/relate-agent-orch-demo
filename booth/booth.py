#!/usr/bin/env python3
"""Start the Linkshelf coordination demo from one terminal on the booth Mac."""

import argparse
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import tempfile
import time
import urllib.request
from uuid import uuid4


HERE = Path(__file__).resolve().parent
SIM = HERE.parent / "sim"
WEB = HERE.parent / "demo-web"
IMAGE = "relate-agent-orch-demo:booth"
DASHBOARD = "http://127.0.0.1:5173/"
APP = "http://127.0.0.1:8000/"
HELPER = "http://127.0.0.1:5175/"
VITE = WEB / "node_modules/vite/bin/vite.js"
LOCAL_HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def resolve_key(file):
    if file is None:
        raise ValueError("Pass --key-file with a demo API key file. No key is needed for preview or replay.")
    file = file.expanduser().resolve()
    if not file.is_file() or file.stat().st_mode & 0o077:
        raise ValueError("Use a regular key file that only you can read (chmod 600).")
    lines = file.read_text().splitlines()
    if len(lines) != 1 or not lines[0].startswith("ANTHROPIC_API_KEY=") or not lines[0].split("=", 1)[1].strip():
        raise ValueError("The key file must contain exactly one non-empty ANTHROPIC_API_KEY=… line.")
    return file


def preflight():
    for name in ("docker", "git", "node", "python3", "timeout", "perl", "openssl"):
        if shutil.which(name) is None:
            raise ValueError(f"{name} is missing; see the booth setup guide.")
    if not VITE.is_file():
        raise ValueError("Install the dashboard packages with npm ci in demo-web before the event.")
    if not (HERE / "starter/app.py").is_file():
        raise ValueError("The bundled Linkshelf starter is missing. Copy the booth folder again.")
    endpoint = os.environ.get("DOCKER_HOST") if not os.environ.get("DOCKER_CONTEXT") else None
    if not endpoint:
        endpoint = subprocess.check_output(["docker", "context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], text=True).strip()
    if not endpoint.startswith("unix://"):
        raise ValueError("Select the local Docker Desktop context; do not run the demo on a remote engine.")
    if quiet(["docker", "info", "--format", "{{.ServerVersion}}"]):
        raise ValueError("Docker is not responding. Start Docker Desktop and try again.")
    if quiet(["docker", "image", "inspect", IMAGE]):
        raise ValueError(f"Build the demo image from the repo root: docker build --tag '{IMAGE}' .")
    for port in (5173, 5175, 7474, 8000):
        with socket.socket() as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                sock.bind(("127.0.0.1", port))
            except OSError as error:
                raise ValueError(f"Local port {port} is in use. Stop the other demo before starting this one.") from error


def quiet(command):
    return subprocess.run(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode


def stop_owned(prefix, names):
    label = '{{index .Config.Labels "relate.booth.session"}} {{.Id}}'
    for name in names:
        result = subprocess.run(["docker", "container", "inspect", "--format", label, name],
                                capture_output=True, text=True)
        fields = result.stdout.split()
        if result.returncode == 0 and len(fields) == 2 and fields[0] == prefix:
            quiet(["docker", "stop", "-t", "3", fields[1]])  # --rm removes it after exit
    network = subprocess.run(["docker", "network", "inspect", "--format", '{{index .Labels "relate.booth.session"}} {{.Id}}', prefix],
                             capture_output=True, text=True)
    fields = network.stdout.split()
    if network.returncode == 0 and len(fields) == 2 and fields[0] == prefix:
        quiet(["docker", "network", "rm", fields[1]])


def http_ready(url):
    try:
        with LOCAL_HTTP.open(url, timeout=0.5) as response:
            return response.status == 200
    except (OSError, ValueError):
        return False


def wait_for(ready, children, label, require_running=True):
    until = time.monotonic() + 45
    while time.monotonic() < until:
        if any(p.poll() not in ((None,) if require_running else (None, 0)) for p in children):
            raise ValueError(f"{label} stopped during startup; see the local logs.")
        if ready():
            return
        time.sleep(0.2)
    raise ValueError(f"{label} did not become ready within 45 seconds; see the local logs.")


def init_repo(starter):
    shutil.copytree(HERE / "starter", starter)
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1")
    commands = [["init", "-q", "--template="], ["add", "--all"], ["commit", "-qm", "Starter for Linkshelf"]]
    for argv in commands:
        subprocess.run(["git", "-c", "user.name=Linkshelf Demo", "-c", "user.email=demo@linkshelf.local", *argv],
                       check=True, cwd=starter, env=env)


def open_page(target, enabled):
    if enabled:
        subprocess.run(["open", "-a", "Google Chrome", target], check=True)
    else:
        print(target, flush=True)


def run_booth(mode, key, browser):
    # Some local Docker engines share the home folder but not macOS's system temp dir.
    work = Path(tempfile.mkdtemp(prefix="relate-booth-", dir=Path.home() / "Library/Caches"))
    prefix = f"eco16-booth-{uuid4().hex[:12]}"
    n_agents, n_issues = (1, 2) if mode == "smoke" else (4, 25)
    runs, starter = work / "runs", work / "starter"
    run = runs / "booth"
    env = os.environ.copy()
    env.pop("RAISE", None)
    env.update(TOY_PREFIX=prefix, TOY_NET=prefix, TOY_REPO=str(starter), TOY_RUNS=str(runs),
               TOY_IMAGE=IMAGE, TOY_SEED_ONLY="1" if mode == "preview" else "0",
               MODEL="claude-sonnet-5-5", MAX_TURNS="200", TIMEOUT_S="300")
    children = []

    def launch(name, command, cwd=None):
        with (work / f"{name}.log").open("w") as log:
            child = subprocess.Popen(command, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=log,
                                     stderr=subprocess.STDOUT, start_new_session=True)
        children.append(child)
        return child

    try:
        print(f"Booth logs stay on this machine: {work}", flush=True)
        init_repo(starter)
        command = ["/bin/bash", str(SIM / "run_toy.sh"), "-a", str(n_agents), "-n", str(n_issues), "-i", "booth"]
        if key is not None:
            command.extend(["-k", str(key)])
        runner = launch("runner", command)
        wait_for((run / "ready").is_file, [runner], "Relate startup", require_running=mode != "preview")
        helper = launch("feed", ["python3", "-I", str(WEB / "feed.py"), "--run", str(run), "--actor", "booth-staff"])
        dashboard = launch("dashboard", ["node", str(VITE)], cwd=WEB)
        app = launch("linkshelf", ["/bin/bash", str(SIM / "serve_toy.sh")])
        wait_for(lambda: all(http_ready(url) for url in (DASHBOARD, HELPER, APP)),
                 [helper, dashboard, app], "Local dashboard and Linkshelf")
        print(f"Dashboard: {DASHBOARD}  |  Linkshelf: {APP}\nOffline fallback: {HERE / 'opening-rush.html'}", flush=True)
        open_page(f"{DASHBOARD}?booth={prefix}", browser)
        if mode == "preview":
            input("Preview only: the backlog is seeded and no agents will run. Press Enter to close. ")
            return 0

        input(f"Press Enter to start {n_agents} live agent(s) and incur API usage, or Ctrl-C to cancel. ")
        (run / "start").touch()
        runner.wait()
        result = run / "run.json"
        if runner.returncode or not result.is_file():
            raise ValueError("The live runner did not produce a result. Switch to the offline replay.")
        out = json.loads(result.read_text())
        agents = out["per_agent"]
        failed = len(agents) != n_agents or any(a["exit"] != "0" or a["result"] != "success" for a in agents)
        with (run / "snapshot.json").open() as file:
            work_items = [i["p"] for i in json.load(file)["issues"] if i["p"]["type"] != "epic"]
        closed = sum(i["status"] == "closed" for i in work_items)
        finished = not failed and closed == len(work_items) and closed >= n_issues
        print(f"Closed {closed}/{len(work_items)} work items; recorded API cost ${out['cost_usd']:.2f}.")
        if not finished:
            print("The live run did not finish cleanly. Use the offline replay while you check the local logs.")
        input("Press Enter to close the booth session. Start a new session to reset the demo. ")
        return 0 if finished else 1
    finally:
        for child in children:
            if child.poll() is not None:
                continue
            try:
                os.killpg(child.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
        for child in children:
            try:
                child.wait(timeout=3)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                child.wait()
        owned = [f"{prefix}-srv", f"{prefix}-serve", *(f"{prefix}-toy-booth-agent{i}" for i in range(1, n_agents + 1))]
        stop_owned(prefix, owned)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("check", "preview", "smoke", "live", "replay"))
    parser.add_argument("--key-file", type=Path, help="private API key file, only for smoke and live")
    parser.add_argument("--no-browser", action="store_true", help="print the browser address without opening it")
    args = parser.parse_args()
    try:
        if args.mode == "replay":
            open_page(str(HERE / "opening-rush.html"), not args.no_browser)
            return 0
        key = resolve_key(args.key_file) if args.mode in ("live", "smoke") else None
        preflight()
        if args.mode == "check":
            print("Local prerequisites passed. No API call was made or credential checked.")
            return 0
        return run_booth(args.mode, key, not args.no_browser)
    except (KeyboardInterrupt, EOFError):
        print("\nBooth session closed.")
        return 130
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"Booth: {error}\n")


if __name__ == "__main__":
    raise SystemExit(main())
