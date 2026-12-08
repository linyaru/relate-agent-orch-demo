"""Summarize a run_toy.sh run: python3 summarize_toy.py RUN_DIR AGENTS ISSUES WALL_S MODEL -> run.json + one line per agent."""
import json, sys
from pathlib import Path
r, na, ni, wall, model = Path(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4]), sys.argv[5]
agents, total = [], 0.0
for k in range(1, na + 1):
    d = r / "agents" / f"agent{k}"; cost = turns = tools = 0; err = None
    for line in (d / "transcript.jsonl").read_text(errors="replace").splitlines() if (d / "transcript.jsonl").exists() else []:
        try: e = json.loads(line)
        except ValueError: continue
        if e.get("type") == "result": cost += e.get("total_cost_usd") or 0; turns += e.get("num_turns") or 0; err = e.get("subtype")
        if e.get("type") == "assistant":
            tools += sum(1 for c in e["message"].get("content", []) if c.get("type") == "tool_use")
    ex = (d / "exit").read_text().strip() if (d / "exit").exists() else "?"
    agents.append({"agent": k, "cost_usd": round(cost, 4), "turns": turns, "tool_calls": tools, "result": err, "exit": ex}); total += cost
snap = {}
try: snap = json.loads((r / "snapshot.json").read_text())
except Exception: pass
iss = snap.get("issues", []); st = {}
for i in iss: st[i["p"]["status"]] = st.get(i["p"]["status"], 0) + 1
out = {"id": r.name, "agents": na, "issues": ni, "model": model, "wall_s": wall, "cost_usd": round(total, 4),
       "status_counts": st, "per_agent": agents}
(r / "run.json").write_text(json.dumps(out, indent=1))
print(json.dumps(out))
