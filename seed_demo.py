#!/usr/bin/env python3
"""Seed the kanban board with a believable AI-Employee demo scenario."""
import json, subprocess, sys
from pathlib import Path

PY = str(Path.home() / "cloud-computer-hermes" / "venv" / "bin" / "python")
CMP = str(Path.home() / "cloud-computer-hermes" / "computer")

def run(args):
    return subprocess.run([PY, CMP, "kanban", *args], capture_output=True, text=True)

def create(title, assignee, body=None, status=None, triage=False):
    args = ["create", title, "--assignee", assignee, "--json"]
    if body: args += ["--body", body]
    if triage: args += ["--triage"]
    if status: args += ["--initial-status", status]
    r = run(args)
    try:
        return json.loads(r.stdout)["id"]
    except Exception:
        print("  ! create failed:", title, r.stderr.strip()[:120]); return None

coming = [
    ("Will make 7 posts for tomorrow", "growth"),
    ("Will remind 10 customers about unpaid bills", "money"),
    ("Will follow up with 4 employers who went quiet", "hiring"),
    ("Will write your weekly business summary", "cofounder"),
]
working = [
    ("Rewriting your CV for two jobs at Careem", "growth", None),
    ("Answering customers on WhatsApp — 28 so far today", "support", None),
    ("Sizing the Karachi wholesale market for you", "research", "Costs Rs 240 · leaves at 9:16 PM"),
]
needs = [
    ("Send a firmer message to Rehman Traders about Rs 186,400", "money", "Wants to send a firmer message this morning"),
    ("7 posts made overnight, ready to publish", "growth", "Made 7 posts overnight and wants your approval before posting"),
]
finished = [
    ("Reminded 3 customers. Zubair promised to pay Friday", "money"),
    ("Built 7 posts while you slept", "growth"),
    ("Logged 4 receipts — Rs 22,540 spent today", "support"),
    ("One shop's website blocked us. Nothing was lost.", "pricewatch"),
]

print("seeding…")
for t, a in coming: create(t, a, triage=True)
for t, a, b in working: create(t, a, body=b, status="running")
for t, a, b in needs: create(t, a, body=b, status="blocked")
done_ids = [create(t, a) for t, a in finished]
done_ids = [i for i in done_ids if i]
if done_ids:
    r = run(["complete", *done_ids, "--result", "done"])
    print("  completed", len(done_ids), "->", "ok" if r.returncode == 0 else r.stderr.strip()[:120])

# tidy any stray warmup task
lst = run(["list", "--json"])
try:
    for task in json.loads(lst.stdout).get("tasks", json.loads(lst.stdout) if isinstance(json.loads(lst.stdout), list) else []):
        if isinstance(task, dict) and task.get("title") == "warmup ping":
            run(["archive", task["id"]])
except Exception:
    pass
print("done.")
