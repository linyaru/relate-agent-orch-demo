#!/usr/bin/env python3
"""Local helper for the demo 1 page (standard library only). Binds 127.0.0.1 only.

  python3 feed.py [--run DIR] [--replay DIR] [--server-env FILE] [--port 5175]

--run DIR      the live run whose agents' transcripts feed the command feed. Default: follow the symlink
               demo-web/.local/current (re-resolved on every request, so a new run is picked up).
               Transcripts are read from DIR/agents/agent<N>/transcript.jsonl (Claude Code stream-json).
--replay DIR   a finished run for replay mode: DIR/snapshot.json (export-run.sh) plus DIR/agents/*/transcript.jsonl.
               Default: the newest folder under demo-web/replay/.
--server-env F where the page's Relate server address and password come from (KEY=VALUE lines). Default: the live
               run's page.env if it exists, else demo-web/.local/dev.env. Keys: anything with HTTP/URL/ADDR in its
               name is the address, PASS the password, USER the user (default neo4j). Never printed or logged.

Endpoints (CORS: only http://localhost:5173 and http://127.0.0.1:5173):
  GET /api/config            {server, authorization, actor, source}: the page uses it to call the server directly
  GET /api/feed?since=N      tool calls seen after sequence N, scrubbed: [{key, seq, agent, ts, tool, command, output, wt, ops}]
  GET /api/replay/snapshot   the replay run's snapshot.json
  GET /api/replay/feed       every tool call of the replay run, scrubbed
  GET /api/cost?scope=live|replay   {cost_usd, source, agents}: the run's cost for the end card. From DIR/run.json
                             (cost_usd) if it exists, else the sum of total_cost_usd over the transcripts' stream-json
                             result events, but only once every agent has reported one. cost_usd is null if unknown.
Scrubbing: sk-ant-… keys, the server password (and the dev password), Authorization headers, NAME=value for names
that look like credentials, and the output of env/printenv. Agents' reasoning text and prompts are never served.
"""
import argparse, json, os, re, threading, time
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse
import base64

HERE = Path(__file__).resolve().parent
ALLOWED_ORIGINS = {"http://localhost:5173", "http://127.0.0.1:5173"}
CURRENT = HERE / ".local" / "current"
MAX_ITEMS = 600

CRED_NAME = r"[A-Za-z0-9_]*(?:PASS(?:WORD)?|PASSWD|SECRET|TOKEN|API_?KEY|APIKEY|AUTH|CREDENTIAL|PRIVATE_KEY)[A-Za-z0-9_]*"
PATTERNS = [
    (re.compile(r"sk-ant-[A-Za-z0-9_\-]+"), "sk-ant-[REDACTED]"),
    (re.compile(r"\b(AKIA|ASIA)[0-9A-Z]{16}\b"), "[REDACTED-AWS-KEY]"),
    (re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}\b"), "[REDACTED-TOKEN]"),
    (re.compile(r"\bxox[abposr]-[A-Za-z0-9-]{10,}\b"), "[REDACTED-TOKEN]"),
    (re.compile(r"(?i)(authorization\s*[:=]\s*)(basic|bearer)\s+[A-Za-z0-9+/=._\-]+"), r"\1\2 [REDACTED]"),
    (re.compile(r"(?i)\b(basic|bearer)\s+[A-Za-z0-9+/]{16,}={0,2}"), r"\1 [REDACTED]"),
    (re.compile(r"(?i)(--auth(?:=|\s+)['\"]?)[^\s'\":]+:[^\s'\"]+"), r"\1[REDACTED]"),
    (re.compile(r"(?i)(-u\s+['\"]?[^\s:'\"]+:)[^\s'\"]+"), r"\1[REDACTED]"),
    (re.compile(r"(?i)\b(" + CRED_NAME + r")(\s*[=:]\s*|\"\s*:\s*\")(['\"]?)[^\s'\",}]+"), r"\1\2\3[REDACTED]"),
    (re.compile(r"(?i)(://[^/\s:@]+:)[^@\s/]+@"), r"\1[REDACTED]@"),
]
ENV_CMD = re.compile(r"(^|[;&|]\s*)(env|printenv|export|set)\s*($|[;&|]|\s+-p)")


def read_env(path):
    env = {}
    try:
        for line in Path(path).read_text().splitlines():
            line = line.strip()
            if line.startswith("export "):
                line = line[7:]
            if "=" in line and not line.startswith("#"):
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip().strip('"').strip("'")
    except OSError:
        pass
    return env


class Scrubber:
    def __init__(self):
        self.secrets = set()

    def add_env(self, env):
        for k, v in env.items():
            if re.search(r"PASS|SECRET|TOKEN|KEY|AUTH", k, re.I) and len(v) >= 4:
                self.secrets.add(v)
                if ":" not in v:
                    self.secrets.add(base64.b64encode(f"neo4j:{v}".encode()).decode())

    def __call__(self, text):
        if not text:
            return text
        for s in self.secrets:
            text = text.replace(s, "[REDACTED]")
        for rx, rep in PATTERNS:
            text = rx.sub(rep, text)
        return text


SCRUB = Scrubber()


def iso_to_epoch(ts):
    try:
        return datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp()
    except (AttributeError, ValueError):
        return None


def is_wt(cmd):
    return bool(re.search(r"(^|[;&|(]\s*|\$\(\s*)wt\s", cmd or ""))


WT_CALL = re.compile(r"(?:^|[;&|(\n]\s*|\$\(\s*|\b(?:then|do)\s+)wt\s+([a-z]+)")


def wt_ops(cmd):
    """The graph-changing wt calls in a command (read before it is cut to 400 characters), for the page's Cypher tags."""
    hits, ops = list(WT_CALL.finditer(cmd or "")), []
    for k, m in enumerate(hits):
        seg = cmd[m.start():hits[k + 1].start() if k + 1 < len(hits) else len(cmd)]
        sub = m.group(1)
        if sub == "ready" and "--claim" in seg:
            ops.append({"op": "ready-claim", "arg": None})
        elif sub == "close":
            a = re.search(r"close\s+([\w-]+)", seg)
            ops.append({"op": "close", "arg": a.group(1) if a else None})
        elif sub == "create":
            f = re.search(r"--discovered-from[ =]([\w-]+)", seg)
            ops.append({"op": "create-discovered", "arg": f.group(1)} if f else {"op": "create", "arg": None})
    return ops


def short_input(name, inp):
    if name == "Bash":
        return inp.get("command", "")
    for k in ("file_path", "path", "pattern", "skill", "url", "query", "description"):
        if k in inp:
            return f"{k}={inp[k]}"
    return ""


def result_text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(c.get("text", "") for c in content if isinstance(c, dict) and c.get("type") == "text")
    return ""


def compact_json(text):
    """wt prints indented JSON, often several documents in a row, mixed with other output: one line per document."""
    dec, i, out, t = json.JSONDecoder(), 0, [], (text or "").strip()
    while i < len(t):
        if t[i] in "{[":
            try:
                doc, j = dec.raw_decode(t, i)
                out.append(json.dumps(doc, separators=(", ", ": "), ensure_ascii=False))
                i = j
            except ValueError:
                j = t.find("\n", i)
                j = len(t) if j < 0 else j
                out.append(t[i:j]); i = j
        else:
            j = t.find("\n", i)
            j = len(t) if j < 0 else j
            out.append(t[i:j]); i = j
        while i < len(t) and t[i].isspace():
            i += 1
    return "\n".join(out)


def first_lines(text, n=2, width=160):
    text = compact_json(text)
    lines = [l.rstrip() for l in (text or "").splitlines() if l.strip()]
    out = [l if len(l) <= width else l[:width - 1] + "…" for l in lines[:n]]
    if len(lines) > n:
        out.append(f"… {len(lines) - n} more lines")
    return "\n".join(out)


class Transcripts:
    """Incremental tail of DIR/agents/agent*/transcript.jsonl. Keeps byte offsets so it reads only new lines."""

    def __init__(self):
        self.lock = threading.Lock()
        self.reset(None)

    def reset(self, root):
        self.root = root
        self.offsets, self.partial = {}, {}
        self.pending = {}  # tool_use_id -> item
        self.items, self.seq = [], 0

    def poll(self, root):
        with self.lock:
            if root != self.root:
                self.reset(root)
            if root is None:
                return
            for f in sorted(Path(root).glob("agents/*/transcript.jsonl")):
                agent = f.parent.name
                try:
                    size = f.stat().st_size
                    off = self.offsets.get(f, 0)
                    if size < off:  # truncated or replaced
                        off, self.partial[f] = 0, ""
                    if size == off:
                        continue
                    with open(f, "rb") as fh:
                        fh.seek(off)
                        chunk = fh.read(size - off)
                    self.offsets[f] = size
                except OSError:
                    continue
                buf = self.partial.get(f, "") + chunk.decode("utf-8", "replace")
                lines = buf.split("\n")
                self.partial[f] = lines.pop()  # incomplete last line, kept for the next poll
                for line in lines:
                    self._line(agent, line)
            if len(self.items) > MAX_ITEMS * 2:
                self.items = self.items[-MAX_ITEMS:]

    def _line(self, agent, line):
        try:
            o = json.loads(line)
        except ValueError:
            return
        ts = iso_to_epoch(o.get("timestamp"))
        msg = o.get("message") or {}
        content = msg.get("content") if isinstance(msg.get("content"), list) else []
        if o.get("type") == "assistant":
            for c in content:
                if c.get("type") != "tool_use":
                    continue  # reasoning text and thinking are never served
                name = c.get("name", "?")
                cmd = SCRUB(short_input(name, c.get("input") or {}))
                ops = wt_ops(cmd) if name == "Bash" else []
                wt = name == "Bash" and (is_wt(cmd) or bool(ops))  # judged on the whole command, before the cut
                calls = []
                if len(cmd) > 400:
                    # wt calls cut off or after the cut (often after a long heredoc) are listed so the page can still show them
                    calls = [m.group(0).strip()[:110] for m in re.finditer(r"\bwt\s+[a-z]+[^;&|\n]*", cmd) if m.end() > 399]
                    cmd = cmd[:399] + "…"
                self.seq += 1
                item = {"key": c.get("id") or f"{agent}-{self.seq}", "seq": self.seq, "agent": agent, "ts": ts, "tool": name, "command": cmd, "output": None,
                        "error": False, "wt": wt, "ops": ops, "calls": calls, "done_ts": None}
                self.items.append(item)
                self.pending[c.get("id")] = item
        elif o.get("type") == "user":
            for c in content:
                if not isinstance(c, dict) or c.get("type") != "tool_result":
                    continue
                item = self.pending.pop(c.get("tool_use_id"), None)
                if item is None:
                    continue
                text = result_text(c.get("content"))
                if item["tool"] == "Bash" and ENV_CMD.search(item["command"]):
                    out = "(environment output hidden)"
                elif item["tool"] in ("Read", "Skill"):
                    out = first_lines(text, 1)
                else:
                    out = first_lines(SCRUB(text))
                # bump seq so pollers see the completed row again with its output
                self.seq += 1
                item.update(output=SCRUB(out), error=bool(c.get("is_error")), done_ts=ts, seq=self.seq)

    def since(self, n, wt_only=False):
        with self.lock:
            rows = [dict(i) for i in self.items if i["seq"] > n and (i["wt"] or not wt_only)]
            return {"seq": self.seq, "items": rows[-200:]}

    def all(self):
        with self.lock:
            return sorted((dict(i) for i in self.items), key=lambda i: (i["ts"] or 0, i["seq"]))


def run_cost(root):
    """The cost of a run: run.json's cost_usd, else the transcripts' result events (total_cost_usd, summed). Never a guess."""
    out = {"cost_usd": None, "source": None, "agents": None, "run": root.name if root else None}
    if not root:
        return out
    try:
        c = json.loads((Path(root) / "run.json").read_text()).get("cost_usd")
        if isinstance(c, (int, float)):
            return {**out, "cost_usd": float(c), "source": "run.json"}
    except (OSError, ValueError):
        pass
    files = sorted(Path(root).glob("agents/*/transcript.jsonl"))
    total, reported = 0.0, 0
    for f in files:
        got = False
        try:
            with open(f, "rb") as fh:
                for line in fh:
                    if b'"result"' not in line or b"total_cost_usd" not in line:
                        continue
                    try:
                        o = json.loads(line)
                    except ValueError:
                        continue
                    if o.get("type") == "result" and isinstance(o.get("total_cost_usd"), (int, float)):
                        total += o["total_cost_usd"]
                        got = True
        except OSError:
            pass
        reported += got
    if files and reported == len(files):
        return {**out, "cost_usd": round(total, 4), "source": "transcripts", "agents": reported}
    return out


class State:
    def __init__(self, args):
        self.args = args
        self.live = Transcripts()
        self.replay = Transcripts()
        SCRUB.add_env(read_env(HERE / ".local" / "dev.env"))

    def live_root(self):
        if self.args.run:
            return Path(self.args.run).expanduser()
        try:
            return CURRENT.resolve(strict=True) if CURRENT.exists() else None
        except OSError:
            return None

    def replay_root(self):
        if self.args.replay:
            return Path(self.args.replay).expanduser()
        dirs = [d for d in (HERE / "replay").glob("*") if (d / "snapshot.json").exists()]
        return max(dirs, key=lambda d: d.stat().st_mtime) if dirs else None

    def server_env(self):
        root = self.live_root()
        for cand, label in ((self.args.server_env, "--server-env"),
                            (root / "page.env" if root else None, "run page.env"),
                            (HERE / ".local" / "dev.env", "demo-web/.local/dev.env")):
            if cand and Path(cand).expanduser().exists():
                env = read_env(Path(cand).expanduser())
                SCRUB.add_env(env)
                return env, label
        return {}, "none"

    def config(self):
        env, label = self.server_env()
        url = next((v for k, v in env.items() if re.search(r"HTTP|URL|ADDR", k, re.I) and v.startswith("http")), None)
        if url is None:
            url = next((v for v in env.values() if v.startswith("http")), "http://127.0.0.1:17474")
        user = next((v for k, v in env.items() if re.search(r"USER", k, re.I)), "neo4j")
        pw = next((v for k, v in env.items() if re.search(r"PASS", k, re.I)), "")
        root = self.live_root()
        return {"server": url.rstrip("/"), "authorization": "Basic " + base64.b64encode(f"{user}:{pw}".encode()).decode(),
                "actor": self.args.actor, "source": label, "run": root.name if root else None,
                "replay": (self.replay_root() or Path("")).name or None}


class Handler(BaseHTTPRequestHandler):
    state: State = None

    def log_message(self, fmt, *a):  # quiet: never log query strings or headers
        pass

    def _send(self, code, body, ctype="application/json"):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(code)
        origin = self.headers.get("Origin")
        if origin in ALLOWED_ORIGINS:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self):
        self.send_response(204)
        origin = self.headers.get("Origin")
        if origin in ALLOWED_ORIGINS:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
        self.end_headers()

    def do_GET(self):
        u = urlparse(self.path)
        qs = parse_qs(u.query)
        origin = self.headers.get("Origin")
        if origin and origin not in ALLOWED_ORIGINS:
            return self._send(403, {"error": "origin not allowed"})
        st = self.state
        try:
            if u.path == "/api/config":
                return self._send(200, st.config())
            if u.path == "/api/feed":
                root = st.live_root()
                st.server_env()  # keeps the run's password in the scrubber
                st.live.poll(root)
                since = int(qs.get("since", ["0"])[0])
                return self._send(200, {"run": root.name if root else None,
                                        **st.live.since(since, qs.get("wt", ["0"])[0] == "1")})
            if u.path == "/api/replay/snapshot":
                root = st.replay_root()
                if not root:
                    return self._send(404, {"error": "no replay run"})
                return self._send(200, (root / "snapshot.json").read_bytes())
            if u.path == "/api/replay/feed":
                root = st.replay_root()
                st.replay.poll(root)
                return self._send(200, {"run": root.name if root else None, "items": st.replay.all()})
            if u.path == "/api/cost":
                root = st.replay_root() if qs.get("scope", ["live"])[0] == "replay" else st.live_root()
                return self._send(200, run_cost(root))
            if u.path == "/":
                return self._send(200, {"ok": True, "endpoints": ["/api/config", "/api/feed", "/api/replay/snapshot",
                                                                  "/api/replay/feed", "/api/cost"]})
        except Exception as e:  # noqa: BLE001
            return self._send(500, {"error": SCRUB(str(e))})
        self._send(404, {"error": "not found"})


def main():
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("--run")
    p.add_argument("--replay")
    p.add_argument("--server-env")
    p.add_argument("--actor", default="booth-staff")
    p.add_argument("--port", type=int, default=5175)
    a = p.parse_args()
    Handler.state = State(a)
    srv = ThreadingHTTPServer(("127.0.0.1", a.port), Handler)
    st = Handler.state
    print(f"feed helper on http://127.0.0.1:{a.port}  live run: {st.live_root() or 'none yet (waiting for toy-runs/current)'}"
          f"  replay: {st.replay_root() or 'none'}  server config from: {st.server_env()[1]}", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
