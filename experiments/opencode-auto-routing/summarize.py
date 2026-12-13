#!/usr/bin/env python3
"""OpenCode field test (H-46): summarise a run and check the pass criteria.

    python3 summarize.py results/<RUN_ID>                 # reads Routy's telemetry with psql ($DATABASE_URL)
    python3 summarize.py results/<RUN_ID> --rows rows.json  # or from exported rows: {"<task>": [row, ...]}
    python3 summarize.py results/<RUN_ID> --dump rows.json  # also write the rows it read

Each task's rows are its routing_decisions (automatic routing only) joined with
inference_requests, within the task's time window (meta.json, written by run.sh).

Pass criteria (from the 2026-12-10 field-test report):
  1. every turn carries a session id                                        (R-38, #82)
  2. the hard task anchors on a model with dev quality >= minAnchorQuality  (R-39, #83)
  3. the easy task's complexity is below the medium task's (peak per task)  (R-41, #85)
  4. no run ends on a stall or a reasoning-only cut-off                     (R-40, #84)

Exit status: 0 all criteria pass, 1 a criterion fails, 2 missing data or usage error.
Standard library only.
"""
import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
SEP = "\x1f"
COLUMNS = [
    "request_id", "created_at", "session_id", "session_action", "selected_model", "executed_model",
    "task_category", "complexity", "complexity_score", "quality_score", "fallback_occurred",
    "status", "error_code", "finish_reason", "tool_call_count", "request_had_tools",
    "output_tokens", "reasoning_tokens", "output_started",
]
QUERY = """
select d.request_id, d.created_at, d.session_id, d.session_action, d.selected_model, d.executed_model,
       d.task_category, d.complexity, d.complexity_score, d.quality_score, d.fallback_occurred,
       r.status, r.error_code, r.finish_reason, r.tool_call_count, r.request_had_tools,
       r.output_tokens, r.reasoning_tokens, coalesce(r.metadata->'stream'->>'outputStarted', 'false')
from routing_decisions d
left join inference_requests r on r.request_id = d.request_id
where d.mode = 'intelligent' and d.created_at >= :'started'::timestamptz and d.created_at <= :'ended'::timestamptz
order by d.created_at, d.id;
"""


def parse_value(col, v):
    if v == "":
        return None
    if col in ("complexity_score", "quality_score"):
        return float(v)
    if col in ("tool_call_count", "output_tokens", "reasoning_tokens"):
        return int(v)
    if col in ("fallback_occurred", "request_had_tools", "output_started"):
        return v in ("t", "true")
    return v


def query_rows(database_url, started, ended):
    out = subprocess.run(
        ["psql", database_url, "-X", "-q", "-A", "-t", "-F", SEP, "-v", "ON_ERROR_STOP=1", "-v", f"started={started}", "-v", f"ended={ended}", "-f", "-"],
        input=QUERY, capture_output=True, text=True, check=True,
    ).stdout
    rows = []
    for line in out.splitlines():
        if not line.strip():
            continue
        values = line.split(SEP)
        rows.append({c: parse_value(c, v) for c, v in zip(COLUMNS, values)})
    return rows


def ends_badly(rows):
    """Why the run ended on a stall/mid-stream failure or a reasoning-only cut-off, or None."""
    agent = [r for r in rows if r.get("request_had_tools")]
    if not agent:
        return None
    last = agent[-1]
    if last.get("status") == "error" and last.get("output_started"):
        return f"mid-stream failure ({last.get('error_code')}) on {last.get('executed_model')}"
    if last.get("finish_reason") == "length" and not last.get("tool_call_count"):
        return f"cut off at max_tokens with no tool call on {last.get('executed_model')} ({last.get('reasoning_tokens')} reasoning tokens)"
    return None


def peak_complexity(rows):
    scores = [r["complexity_score"] for r in rows if r.get("request_had_tools") and r.get("complexity_score") is not None]
    return max(scores) if scores else None


def evaluate(tasks):
    """tasks: {name: {"rows": [...], "expected": {...}}} -> [(criterion, ok or None, detail)]. None = not checkable."""
    results = []
    all_rows = [(name, r) for name, t in tasks.items() for r in t["rows"]]
    missing = [f"{name}:{r['request_id']}" for name, r in all_rows if not r.get("session_id")]
    results.append(("1. every turn carries a session id", None if not all_rows else not missing,
                    f"{len(all_rows) - len(missing)}/{len(all_rows)} turns" + (f"; without: {', '.join(missing[:5])}" if missing else "")))

    hard = tasks.get("hard")
    if hard is None:
        results.append(("2. hard task anchors on dev quality >= threshold", None, "hard task not run"))
    else:
        threshold = hard["expected"].get("minAnchorQuality", 0.9)
        anchor = next((r for r in hard["rows"] if r.get("session_action") == "initial"), None)
        if anchor is None:
            results.append(("2. hard task anchors on dev quality >= threshold", False, "no anchoring (initial) turn"))
        else:
            q = anchor.get("quality_score")
            results.append(("2. hard task anchors on dev quality >= threshold", q is not None and q >= threshold,
                            f"anchored on {anchor.get('selected_model')} (quality {q}, needs >= {threshold})"))

    easy, medium = tasks.get("easy"), tasks.get("medium")
    if easy is None or medium is None:
        results.append(("3. easy complexity below medium", None, "easy or medium task not run"))
    else:
        pe, pm = peak_complexity(easy["rows"]), peak_complexity(medium["rows"])
        ok = pe is not None and pm is not None and pe < pm
        results.append(("3. easy complexity below medium", ok, f"peak score easy {pe} vs medium {pm}"))

    bad = {name: why for name, t in tasks.items() if (why := ends_badly(t["rows"]))}
    results.append(("4. no run ends on a stall or a reasoning-only cut-off", None if not tasks else not bad,
                    "; ".join(f"{n}: {w}" for n, w in bad.items()) or "every run ended normally"))
    return results


def task_report(name, meta, rows):
    models = {}
    for r in rows:
        m = r.get("executed_model") or r.get("selected_model") or "-"
        models[m] = models.get(m, 0) + 1
    hidden = meta.get("hidden", {})
    total = hidden.get("pass", 0) + hidden.get("fail", 0)
    lines = [
        f"## {name}",
        f"  turns {len(rows)} | models {', '.join(f'{m} x{n}' for m, n in models.items()) or '-'} | hidden tests {hidden.get('pass', 0)}/{total} | opencode exit {meta.get('exitCode')}",
        f"  sessions {sorted({r.get('session_id') or 'NULL' for r in rows}) or '-'}",
        "  complexity per turn: " + " ".join(f"{r.get('complexity_score')}" for r in rows if r.get("request_had_tools")),
        "  actions: " + " ".join(f"{r.get('session_action')}" for r in rows),
    ]
    return "\n".join(lines)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("run_dir")
    ap.add_argument("--rows", help="read rows from this JSON file instead of the database")
    ap.add_argument("--dump", help="write the rows that were read to this JSON file")
    ap.add_argument("--database-url", default=os.environ.get("DATABASE_URL"))
    args = ap.parse_args()

    run_dir = Path(args.run_dir)
    metas = {p.parent.name: json.loads(p.read_text()) for p in sorted(run_dir.glob("*/meta.json"))}
    if not metas:
        print(f"summarize.py: no */meta.json under {run_dir}", file=sys.stderr)
        return 2
    supplied = json.loads(Path(args.rows).read_text()) if args.rows else None
    if supplied is None and not args.database_url:
        print("summarize.py: set DATABASE_URL (Routy's telemetry database) or pass --rows", file=sys.stderr)
        return 2

    tasks = {}
    for name, meta in metas.items():
        expected_file = HERE / "tasks" / name / "expected.json"
        expected = json.loads(expected_file.read_text()) if expected_file.exists() else {}
        rows = supplied.get(name, []) if supplied is not None else query_rows(args.database_url, meta["started"], meta["ended"])
        tasks[name] = {"meta": meta, "expected": expected, "rows": rows}
    if args.dump:
        Path(args.dump).write_text(json.dumps({n: t["rows"] for n, t in tasks.items()}, indent=2, default=str))

    print(f"# OpenCode field test: {run_dir.name}\n")
    for name, t in tasks.items():
        print(task_report(name, t["meta"], t["rows"]) + "\n")
    print("## pass criteria")
    failed = False
    for criterion, ok, detail in evaluate(tasks):
        mark = "PASS" if ok else ("n/a " if ok is None else "FAIL")
        failed |= ok is False
        print(f"  [{mark}] {criterion}: {detail}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
