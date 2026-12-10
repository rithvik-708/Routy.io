#!/usr/bin/env python3
"""OpenCode field test (H-46): dry-run routing for each task's prompt, without an upstream call.

    ROUTY_API_KEY=... python3 explain.py [--base-url http://127.0.0.1:4000/v1]

For every task, POSTs its prompt to /v1/routing/explain twice: on its own, and as an agent's
first turn (with an agent-style tool list). Prints category, complexity and the model `auto`
would choose. Uses ROUTY_ADMIN_API_KEY when set, else ROUTY_API_KEY. Standard library only.

This sees only the first turn: in the real run, complexity also follows what the agent reads
(the README spec, failing tests), which only the full run (run.sh) shows.
"""
import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
AGENT_TOOLS = [
    {"type": "function", "function": {"name": name, "description": f"The {name} tool.", "parameters": {"type": "object", "properties": {"path": {"type": "string"}}}}}
    for name in ["bash", "read", "write", "edit", "glob", "grep", "list", "todowrite"]
]


def explain(base_url, key, prompt, tools):
    body = {"model": "auto", "stream": True, "messages": [{"role": "user", "content": prompt}]}
    if tools:
        body["tools"] = tools
    req = urllib.request.Request(
        f"{base_url}/routing/explain",
        data=json.dumps(body).encode(),
        headers={"content-type": "application/json", "authorization": f"Bearer {key}"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return json.load(res)
    except urllib.error.HTTPError as e:
        return json.loads(e.read() or b"{}")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--base-url", default=os.environ.get("ROUTY_BASE_URL", "http://127.0.0.1:4000/v1"))
    ap.add_argument("--tasks", default="easy,medium,hard")
    args = ap.parse_args()
    key = os.environ.get("ROUTY_ADMIN_API_KEY") or os.environ.get("ROUTY_API_KEY")
    if not key:
        print("explain.py: set ROUTY_ADMIN_API_KEY or ROUTY_API_KEY", file=sys.stderr)
        return 2
    print(f"{'task':8} {'as':6} {'category':20} {'complexity':10} {'score':>5}  model")
    for task in args.tasks.split(","):
        prompt = (HERE / "tasks" / task / "prompt.txt").read_text().strip()
        for label, tools in (("bare", None), ("agent", AGENT_TOOLS)):
            res = explain(args.base_url, key, prompt, tools)
            d = res.get("decision")
            if d is None:
                print(f"{task:8} {label:6} error: {res.get('error') or res}")
                continue
            score = (d.get("complexityDetail") or {}).get("score")
            print(f"{task:8} {label:6} {d.get('taskCategory', '-'):20} {d.get('complexity', '-'):10} {score!s:>5}  {d.get('selectedModel')}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
