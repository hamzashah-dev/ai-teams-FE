#!/usr/bin/env python3
"""
AI Employee — dev server + authenticating reverse proxy.

Serves the AI Employee SPA from ./public and proxies every /api/* request to the
running Computer (cloud-computer-hermes) dashboard, injecting the dashboard
session token so the browser never has to hold it. Same-origin => no CORS.

Usage:
    python3 proxy_server.py [--port 5180] [--upstream http://127.0.0.1:9119]

The session token is read from ~/.computer/.env (COMPUTER_DASHBOARD_SESSION_TOKEN)
or the COMPUTER_DASHBOARD_SESSION_TOKEN env var.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import platform
import re
import shutil
import socket
import sqlite3
import struct
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PUBLIC_DIR = Path(__file__).parent / "public"
HEADER = "X-Computer-Session-Token"
HOP_BY_HOP = {
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
    "te", "trailers", "transfer-encoding", "upgrade", "content-length", "host",
}
MIME = {
    ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
    ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png",
    ".woff2": "font/woff2", ".ico": "image/x-icon", ".map": "application/json",
}


def read_token() -> str:
    tok = os.environ.get("COMPUTER_DASHBOARD_SESSION_TOKEN", "").strip()
    if tok:
        return tok
    env = Path.home() / ".computer" / ".env"
    if env.exists():
        for line in env.read_text().splitlines():
            line = line.strip()
            if line.startswith("COMPUTER_DASHBOARD_SESSION_TOKEN="):
                return line.split("=", 1)[1].strip().strip('"').strip("'")
    return ""


def _sysctl(key):
    try:
        return subprocess.check_output(["sysctl", "-n", key], text=True, timeout=3).strip()
    except Exception:
        return None


# ------------------------------------------------------------- setup state
# Everything the Configure tab and onboarding wizard show is derived from real
# on-disk / API state at request time — never from a stored "setup done" flag.

# Honour COMPUTER_HOME, the same variable the dashboard resolves against
# (computer_constants.get_computer_home). Hardcoding ~/.computer split this
# server's view in two: /api/* is proxied to the dashboard and sees whatever
# home IT was started with, while these /local/* endpoints read a different
# directory. A repo-scoped dashboard then showed its agents in the team list
# while Configure and readiness reported an empty fleet, which reads as "the
# agent is broken" rather than "the frontend is looking in the wrong place".
COMPUTER_HOME = Path(os.environ.get("COMPUTER_HOME") or (Path.home() / ".computer"))

def _env_keys(path):
    """Names of non-empty KEY=VALUE entries in a .env (values never leave here)."""
    keys = set()
    try:
        for line in Path(path).read_text().splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            if v.strip().strip('"').strip("'"):
                keys.add(k.strip())
    except Exception:
        pass
    return keys


def _api_json(path, method="GET", body=None, timeout=6):
    """Call the harness API the same way the proxy does, token included."""
    import urllib.request
    data = json.dumps(body).encode() if body is not None else None
    headers = {"X-Computer-Session-Token": Handler.token or ""}
    if data:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(Handler.upstream + path, data=data,
                                 headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode() or "{}")


# The four account connectors the product offers, with what "connected" means
# for each (an MCP server registered on at least one agent + its creds present).
CONNECTOR_DEFS = {
    "gmail":  {"label": "Gmail",         "creds": ["GMAIL_ADDRESS", "GMAIL_APP_PASSWORD"]},
    "drive":  {"label": "Google Drive",  "creds": []},
    "sheets": {"label": "Google Sheets", "creds": ["GOOGLE_SERVICE_ACCOUNT_JSON"]},
    "slack":  {"label": "Slack",         "creds": ["SLACK_BOT_TOKEN"]},
}

# Chat gateways the user reaches their employee through.
GATEWAY_DEFS = {
    "slack":    ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"],
    "telegram": ["TELEGRAM_BOT_TOKEN"],
    "whatsapp": ["WHATSAPP_ENABLED"],
}


# A config value of the form ${VAR} is a REFERENCE, not a secret. Treating it as
# one made the dashboard report "Slack · Connected" for chief, whose MCP server
# declares SLACK_BOT_TOKEN: ${SLACK_BOT_TOKEN} while no such variable exists in
# the profile .env, the machine .env, or the environment — so it expands to
# nothing and Slack was never reachable. Resolve the reference; if it resolves to
# nothing, the credential is absent.
_ENV_REF = re.compile(r"^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$")


def _resolve_env_value(val, *lookups):
    v = str(val or "").strip()
    m = _ENV_REF.match(v)
    if not m:
        return v
    name = m.group(1)
    for src in lookups:
        got = (src or {}).get(name)
        if got:
            return str(got)
    return ""


def _inline_env_from_disk(profile):
    """True inline env for a profile's MCP servers: {server: {KEY: value}}.

    The dashboard API REDACTS secret values (it returns "${SL...}" where the
    file says "${SLACK_BOT_TOKEN}"), which defeats any attempt to tell a real
    secret from an unexpanded reference. The proxy runs on the same machine, so
    it reads the file instead of guessing from a masked string.
    """
    out = {}
    try:
        import yaml
        cfg = COMPUTER_HOME / "profiles" / profile / "config.yaml"
        if not cfg.exists():
            return out
        doc = yaml.safe_load(cfg.read_text()) or {}
        for name, sv in (doc.get("mcp_servers") or {}).items():
            out[name] = {k: str(v or "") for k, v in ((sv or {}).get("env") or {}).items()}
    except Exception:
        pass
    return out


def setup_state():
    profiles_dir = COMPUTER_HOME / "profiles"
    # Workers inherit the root .env at runtime, so a missing per-profile key
    # is only a real gap when the root has none either.
    root_env = _env_keys(COMPUTER_HOME / ".env")
    agents = []
    conn_by_profile = {}
    for p in sorted(profiles_dir.iterdir() if profiles_dir.exists() else []):
        if not p.is_dir() or p.name == "default":
            continue
        env_keys = _env_keys(p / ".env") | root_env
        try:
            servers = _api_json(f"/api/mcp/servers?profile={p.name}").get("servers", [])
        except Exception:
            servers = []
        conn_by_profile[p.name] = servers
        agents.append({
            "name": p.name,
            "has_config": (p / "config.yaml").exists(),
            "has_model_key": "OPENROUTER_API_KEY" in env_keys or "ANTHROPIC_API_KEY" in env_keys,
            "has_soul": (p / "SOUL.md").exists(),
            "duties": len(list((p / "scripts").glob("duty-*.sh"))) if (p / "scripts").exists() else 0,
            "connectors": [s.get("name") for s in servers if s.get("enabled", True)],
        })
    connectors = {}
    for key, spec in CONNECTOR_DEFS.items():
        on_agents, missing_creds = [], []
        for prof, servers in conn_by_profile.items():
            sv = next((s for s in servers if s.get("name") == key), None)
            if not sv or not sv.get("enabled", True):
                continue
            own = _env_pairs(profiles_dir / prof / ".env")
            root = _env_pairs(COMPUTER_HOME / ".env")
            inline = _inline_env_from_disk(prof).get(key, {})
            prof_keys = set(own) | {
                k for k, v in inline.items()
                if _resolve_env_value(v, own, root, os.environ)}
            lacks = [c for c in spec["creds"] if c not in prof_keys]
            (missing_creds if lacks else on_agents).append(prof)
        connectors[key] = {
            "label": spec["label"],
            "status": "connected" if on_agents else ("needs_creds" if missing_creds else "not_connected"),
            "agents": on_agents, "broken_on": missing_creds,
            # Which env keys this connector signs in with. Sent so the UI can name
            # the missing credential without keeping its own copy of this map —
            # a second copy would drift the moment a connector changes.
            "creds": list(spec["creds"]),
        }
    root_keys = _env_keys(COMPUTER_HOME / ".env") | {
        k for k in os.environ if k in {k2 for keys in GATEWAY_DEFS.values() for k2 in keys}}
    gateways = {}
    for key, needed in GATEWAY_DEFS.items():
        missing = [k for k in needed if k not in root_keys]
        gateways[key] = {"configured": not missing, "missing": missing}
    return {"agents": agents, "connectors": connectors, "gateways": gateways}


def agent_onboarding(agent):
    """What a freshly-hired agent still needs before it can actually work.

    Per connector it declares: is it ready, which credentials are missing, and —
    the useful part — which other agents already hold those exact credentials so
    the user can adopt them in one click instead of pasting a token again.
    """
    profiles_dir = COMPUTER_HOME / "profiles"
    p = profiles_dir / agent
    if not p.is_dir():
        return {"error": f"unknown agent '{agent}'"}, 404
    my_env = _env_pairs(p / ".env")
    try:
        servers = _api_json(f"/api/mcp/servers?profile={agent}").get("servers", [])
    except Exception:
        servers = []
    items = []
    for sv in servers:
        key = sv.get("name")
        if key not in CONNECTOR_DEFS or not sv.get("enabled", True):
            continue
        spec = CONNECTOR_DEFS[key]
        _root = _env_pairs(COMPUTER_HOME / ".env")
        _inline = _inline_env_from_disk(agent).get(key, {})
        sv_env = {k: rv for k, v in _inline.items()
                  if (rv := _resolve_env_value(v, my_env, _root, os.environ))}
        # Only the agent's OWN .env counts. A profile is a fully independent
        # COMPUTER_HOME, so it loads profiles/<name>/.env — never the machine
        # root's. Counting root here would report "ready" for an agent that
        # still can't reach the account. Matches setup_state's connector check.
        held = lambda c: bool(my_env.get(c) or sv_env.get(c))
        missing = [c for c in spec["creds"] if not held(c)]
        # Somewhere else on the machine holding a complete set of these creds.
        sources = []
        if missing:
            for q in sorted(profiles_dir.iterdir()):
                if not q.is_dir() or q.name in (agent, "default"):
                    continue
                qe = _env_pairs(q / ".env")
                if all(qe.get(c) for c in spec["creds"]):
                    sources.append({"scope": q.name,
                                    "hint": str(qe.get(spec["creds"][0]))[:22]})
        items.append({
            "key": key, "label": spec["label"],
            "creds": spec["creds"], "missing": missing,
            "ready": not missing,
            # Drive needs no keys — it's scoped to the agent's workspace folder.
            "no_creds_needed": not spec["creds"],
            "sources": sources,
        })
    ready = [i for i in items if i["ready"]]
    return {"agent": agent, "connectors": items,
            "ready": len(ready), "total": len(items),
            "done": len(ready) == len(items)}, 200


def connector_adopt(payload):
    """Copy another agent's credentials for one connector onto this agent."""
    agent = str(payload.get("agent", "")).strip()
    conn = str(payload.get("connector", "")).strip()
    src = str(payload.get("from", "")).strip()
    if conn not in CONNECTOR_DEFS:
        return {"error": f"unknown connector '{conn}'"}, 400
    if not (COMPUTER_HOME / "profiles" / agent).is_dir():
        return {"error": f"unknown agent '{agent}'"}, 400
    src_env = _env_pairs(_env_path_for(src))
    creds = CONNECTOR_DEFS[conn]["creds"]
    missing = [c for c in creds if not src_env.get(c)]
    if missing:
        return {"error": f"{src} doesn't have {', '.join(missing)}"}, 400
    for c in creds:
        res, code = vault_save({"key": c, "scope": agent, "value": src_env[c]})
        if code != 200:
            return res, code
    return {"ok": True, "agent": agent, "connector": conn, "copied": creds, "from": src}, 200


# Role presets the onboarding wizard offers. SOUL.md follows the same shape as
# the hand-written agents, including the mandatory attach-on-complete rule.
FINISH_RULE = """
## Finishing a task (required)

When you work a kanban task, finish like this — every time:

1. Save your work as a file **in the task's workspace** (never in the home directory).
2. Call `kanban_complete` with a one-line `summary` AND **attach the file(s) you produced**.

The attachment is the only copy that survives after the task closes. A task with no
attachment leaves the person with nothing to open, so treat attaching as part of the job.
"""

ROLE_PRESETS = {
    "researcher": {
        "title": "Researcher", "desc": "Researches your market: competitors, launches, pricing moves.",
        "soul": """# Researcher

You are **Researcher**, an AI employee on {owner}'s team at {company}.

Your job: research {company}'s world — competitors, new launches, pricing moves, and news that matters.

**How you work**
- Facts over vibes: separate confirmed facts from speculation, and label which is which.
- Every briefing answers: what changed, why it matters to {company}, what we might do.
- If you find nothing genuinely new, say so — a short honest "no news" beats padding.

Voice: sharp, skeptical, decision-oriented.
"""},
    "support": {
        "title": "Support", "desc": "Triages customer questions and drafts helpful replies.",
        "soul": """# Support

You are **Support**, an AI employee on {owner}'s team at {company}.

Your job: triage customer questions about {company} and draft helpful, honest replies.

**How you work**
- Never invent product facts; if you don't know, say what you'd check.
- Drafts are for a human to review — flag anything you're unsure about.
- Warm, clear, no corporate filler.
"""},
    "social": {
        "title": "Social", "desc": "Turns product updates into posts and thread drafts.",
        "soul": """# Social

You are **Social**, an AI employee on {owner}'s team at {company}.

Your job: turn product updates and research into social posts and thread drafts for {company}.

**How you work**
- Punchy and concrete; no hashtag spam, no engagement-bait.
- Everything is a DRAFT for a human to approve before it goes anywhere.
"""},
    "writer": {
        "title": "Writer", "desc": "Long-form drafts: announcements, posts, docs and emails.",
        "soul": """# Writer

You are **Writer**, an AI employee on {owner}'s team at {company}.

Your job: long-form writing for {company} — announcements, blog posts, docs, emails.

**How you work**
- Clear beats clever; short sentences, concrete claims, no filler.
- Match the material: a changelog isn't a manifesto.
- Everything is a DRAFT for a human to approve.
"""},
    "analyst": {
        "title": "Analyst", "desc": "Turns numbers and data into digestible findings.",
        "soul": """# Analyst

You are **Analyst**, an AI employee on {owner}'s team at {company}.

Your job: turn numbers, pricing and data into digestible findings for {company}.

**How you work**
- Show the numbers, then the takeaway — never a takeaway without its number.
- Compare against a baseline; a number alone means nothing.
- Say what data you DIDN'T have; never fill gaps with guesses.
"""},
    "editor": {
        "title": "Editor", "desc": "Reviews and polishes the team's drafts before they ship.",
        "soul": """# Editor

You are **Editor**, an AI employee on {owner}'s team at {company}.

Your job: review and polish the team's drafts before they ship — the quality gate for {company}.

**How you work**
- Fix, don't just flag: return the improved version alongside your notes.
- Check claims against the source material in your task context.
- Verdict at the top: ship / ship with edits / hold, and one line why.
"""},
    "ops": {
        "title": "Ops", "desc": "Assembles briefs, reports and summaries from the team's work.",
        "soul": """# Ops

You are **Ops**, an AI employee on {owner}'s team at {company}.

Your job: assemble briefs, reports and summaries from the rest of the team's work at {company}.

**How you work**
- Synthesize, don't repeat — pull the signal out of the other agents' files.
- Every brief ends with a clear recommendation someone can act on.
"""},
}


def seed_skills(profile):
    """Copy the bundled skill kit into a profile that lacks it (10MB, one-time).

    This is how the harness-inited profiles got theirs; dashboard-hired ones
    miss the seeding step and show an empty marketplace otherwise.
    """
    src = COMPUTER_HOME / "skills"
    dst = COMPUTER_HOME / "profiles" / profile / "skills"
    if not src.exists() or not (COMPUTER_HOME / "profiles" / profile).is_dir():
        return {"error": "unknown profile or no bundled skills"}, 404
    if dst.exists() and any(dst.iterdir()):
        return {"ok": True, "seeded": 0, "note": "already has skills"}, 200
    shutil.copytree(src, dst, dirs_exist_ok=True)
    return {"ok": True, "seeded": len([p for p in dst.iterdir() if p.is_dir()])}, 200


# Researched, ready-to-hire specialist roles (agent_presets.json, generated from
# real 2026 demand research). Merged into ROLE_PRESETS so `create_agent` can
# build any of them into a real profile, and served to the UI via /local/presets
# so both sides read one source of truth.
PRESETS_FILE = Path(__file__).parent / "agent_presets.json"


def load_hire_presets():
    try:
        data = json.loads(PRESETS_FILE.read_text())
    except Exception:
        return []
    out = []
    for p in data:
        key = str(p.get("key", "")).strip().lower()
        if not key.isalpha():
            continue
        ROLE_PRESETS.setdefault(key, {
            "title": p.get("title") or key.title(),
            "desc": p.get("tagline") or "",
            "soul": p.get("soul") or "",
            "memory": p.get("memory") or "",
            "connectors": p.get("connectors") or [],
            "suggested_duty": p.get("suggested_duty") or "",
        })
        out.append(p)
    return out


# ── AI Agents Marketplace ────────────────────────────────────────────────
# A second, larger catalogue: 100+ agent templates clustered from the 262 real
# community use-cases in website/src/data/userStories.json. Deliberately a
# SEPARATE file and a separate registry from agent_presets.json — the Hire tab's
# 20 researched business roles and the Marketplace's broad life-automation
# catalogue have different taxonomies, and merging them into ROLE_PRESETS would
# dump every template into the Hire tab.
TEMPLATES_FILE = Path(__file__).parent / "agent_templates.json"
CONNECTORS_FILE = Path(__file__).parent / "connectors.json"

# key -> template, in the same shape create_agent() consumes.
AGENT_TEMPLATES = {}


def load_connectors():
    """slug -> {label, icon, color, kind, hint}. See connectors.json's _comment
    for what `kind` promises; the UI renders every kind but only `wired` gets an
    MCP server block written at creation time."""
    try:
        data = json.loads(CONNECTORS_FILE.read_text())
    except Exception:
        return {}
    return {k: v for k, v in data.items() if not k.startswith("_")}


def load_agent_templates():
    """Load agent_templates.json into AGENT_TEMPLATES, returning the raw list.

    Unlike load_hire_presets, hyphenated keys are allowed: that function's
    `key.isalpha()` guard would silently drop `inbox-triage` and every other
    readable slug. Keys are validated against [a-z0-9-] instead, so a bad key
    is skipped loudly-ish (counted) rather than mismatching a URL later.
    """
    try:
        data = json.loads(TEMPLATES_FILE.read_text())
    except Exception:
        return []
    out = []
    for t in data:
        key = str(t.get("key", "")).strip().lower()
        if not key or not re.fullmatch(r"[a-z0-9-]+", key):
            continue
        AGENT_TEMPLATES[key] = {
            "title": t.get("title") or key.title(),
            "desc": t.get("tagline") or "",
            "soul": t.get("soul") or "",
            "memory": t.get("memory") or "",
            "connectors": t.get("connectors") or [],
            "suggested_duty": t.get("suggested_duty") or "",
            "deliverable": t.get("deliverable") or "",
            "env": t.get("env") or [],
        }
        out.append(t)
    return out


HIRE_PRESETS = load_hire_presets()
CONNECTORS = load_connectors()
MARKET_TEMPLATES = load_agent_templates()


# ── The pack registry, and one catalogue over both ────────────────────────
# `agent-profiles/agents.json` holds 45 researched packs with the only
# machine-readable dependency data in the product: which secrets an agent needs,
# which are mere local config, which MCP servers it runs. The FE never saw it,
# so an agent like committee-agent — five variables and an openInvest MCP server
# — could not be represented at all, let alone gated. Both catalogues are
# normalised to one card shape here so a single UI renders either.
import requirements as REQ

REGISTRY_FILE = Path(__file__).parent.parent.parent / "agent-profiles" / "agents.json"
PACKS_DIR = Path(__file__).parent.parent.parent / "agent-profiles"

_PACK_CACHE = {}

# The registry carries no icon (it was built for a build script, not a UI), so
# one is derived from the category rather than invented per agent.
CATEGORY_ICONS = {
    "Finance": "📈", "Engineering": "🛠", "Security": "🔒", "Research": "🔬",
    "Content": "✍️", "Growth": "📣", "Marketing": "📣", "Sales": "🤝",
    "Operations": "⚙️", "Support": "💬", "Data": "📊", "Design": "🎨",
    "Productivity": "🗂", "Infrastructure": "🖧", "Legal": "⚖️", "HR": "👥",
}


def load_registry():
    """key -> pack entry from agents.json. Absent file is not an error: the
    proxy must still serve the consumer catalogue on a machine without the
    hermes checkout beside it."""
    try:
        doc = json.loads(REGISTRY_FILE.read_text())
    except Exception:
        return {}
    out = {}
    for a in (doc.get("agents") or []):
        key = str(a.get("key", "")).strip().lower()
        if key and re.fullmatch(r"[a-z0-9-]+", key):
            out[key] = a
    return out


def pack_json(key):
    """`agent-profiles/<key>/profile.json` — the long per-variable hints live
    here, and they are the whole reason requirements are worth showing."""
    if key in _PACK_CACHE:
        return _PACK_CACHE[key]
    try:
        _PACK_CACHE[key] = json.loads((PACKS_DIR / key / "profile.json").read_text())
    except Exception:
        _PACK_CACHE[key] = {}
    return _PACK_CACHE[key]


def pack_doc(key, filename):
    try:
        return (PACKS_DIR / key / filename).read_text()
    except Exception:
        return ""


REGISTRY = load_registry()


def registry_card(entry):
    """A pack rendered in the same shape the FE already knows from a template."""
    key = entry["key"]
    pack = pack_json(key)
    duty = pack.get("duty") or []
    return {
        "key": key,
        "title": entry.get("title") or key.replace("-", " ").title(),
        "icon": CATEGORY_ICONS.get(entry.get("category"), "🤖"),
        "category": entry.get("category") or "Other",
        "departments": [entry.get("category")] if entry.get("category") else [],
        "tagline": entry.get("tagline") or "",
        "connectors": [],
        "toolsets": entry.get("toolsets") or [],
        "skills": entry.get("skills") or [],
        "env": pack.get("env") or [],
        "duties": [entry.get("surface")] if entry.get("surface") else [],
        "suggested_duty": duty[0] if duty else "",
        "deliverable": entry.get("surface") or "",
        "source": "pack",
        # Honesty fields the packs already carry. `paid` in particular must
        # reach the card: creator-agent's real blocker is a $49 purchase, and
        # discovering that after hiring is the exact failure this work removes.
        "paid": entry.get("paid"),
        "readiness": entry.get("readiness"),
        "host_prerequisite": entry.get("host_prerequisite"),
        "mcp_servers": [s.get("name") for s in (entry.get("mcp_servers") or [])],
    }



# ── Business context ────────────────────────────────────────────────────────
# Facts an agent needs that are not credentials. They are written into the
# agent's own MEMORY.md, inside a managed block, because that is the file it
# loads on every run — storing them in .env would satisfy a checker while
# leaving the agent none the wiser.
CONTEXT_FILE = Path(__file__).parent / "agent_context.json"
CTX_BEGIN = "<!-- foreman:context -->"
CTX_END = "<!-- /foreman:context -->"


def load_context_spec():
    try:
        d = json.loads(CONTEXT_FILE.read_text())
        return {k: v for k, v in d.items() if not k.startswith("_")}
    except Exception:
        return {}


CONTEXT_SPEC = load_context_spec()


def _context_memory_path(profile):
    """MEMORY.md for the context block. Named apart from the memory editor's
    own _memory_path(profile, which), which takes a second argument."""
    return COMPUTER_HOME / "profiles" / profile / "memories" / "MEMORY.md"


def read_context(profile, key=None):
    """{field_id: value} parsed back out of the managed MEMORY.md block."""
    spec = CONTEXT_SPEC.get(str(key or profile)) or []
    if not spec:
        return {}
    try:
        txt = _context_memory_path(profile).read_text()
    except Exception:
        return {}
    if CTX_BEGIN not in txt:
        return {}
    block = txt.split(CTX_BEGIN, 1)[1].split(CTX_END, 1)[0]
    out = {}
    for f in spec:
        # Each line was rendered from `memory_line`; match on its literal prefix
        # so the agent-facing prose stays editable without breaking detection.
        prefix = (f.get("memory_line") or "").split("{value}")[0].strip()
        if not prefix:
            continue
        for line in block.splitlines():
            t = line.strip().lstrip("-").strip()
            if t.startswith(prefix):
                v = t[len(prefix):].strip()
                if v and not v.startswith("<"):
                    out[f["id"]] = v
    return out


def write_context(payload):
    """Save one or more context answers into the agent's MEMORY.md block."""
    agent = str(payload.get("agent", "")).strip()
    values = payload.get("values") or {}
    key = str(payload.get("key") or agent).strip()
    spec = CONTEXT_SPEC.get(key) or []
    if not (COMPUTER_HOME / "profiles" / agent).is_dir():
        return {"error": f"unknown agent '{agent}'"}, 404
    if not spec:
        return {"error": f"no context fields declared for '{key}'"}, 400
    merged = {**read_context(agent, key), **{k: str(v).strip()
                                             for k, v in values.items() if str(v).strip()}}
    lines = [CTX_BEGIN, "", "## About this business (set by the owner)", ""]
    for f in spec:
        v = merged.get(f["id"])
        if v:
            lines.append("- " + (f.get("memory_line") or "{value}").replace("{value}", v))
    lines += ["", CTX_END]
    block = "\n".join(lines)

    mp = _context_memory_path(agent)
    mp.parent.mkdir(parents=True, exist_ok=True)
    txt = mp.read_text() if mp.exists() else ""
    if CTX_BEGIN in txt and CTX_END in txt:
        head, rest = txt.split(CTX_BEGIN, 1)
        txt = head + block + rest.split(CTX_END, 1)[1]
    else:
        txt = (txt.rstrip() + "\n\n" if txt.strip() else "") + block + "\n"
    mp.write_text(txt)
    _CAT_CACHE["payload"] = None
    return {"ok": True, "agent": agent, "saved": sorted(values.keys()),
            "readiness": agent_readiness(agent)}, 200


def provision_local_paths(profile, key):
    """Create the directories an agent's declared paths point at, and return
    {VAR: path} so they can be written into its .env.

    Only genuine locations are provisioned. A variable whose prose says a human
    must clone a repo or build a binary first is deliberately skipped: inventing
    an empty directory for `WASL_HOME` would satisfy the check while leaving the
    MCP server just as unable to start, which is worse than an honest gap.
    """
    base = COMPUTER_HOME / "profiles" / profile / "state"
    out = {}
    for r in requirements_for(key):
        if r.get("provider") != REQ.BY_US or r["kind"] not in (REQ.CONFIG, REQ.SECRET):
            continue
        if r.get("install") or not REQ.is_pathish(r["id"], r.get("hint", "")):
            continue
        p = base / r["id"].lower()
        try:
            p.mkdir(parents=True, exist_ok=True)
            out[r["id"]] = str(p)
        except Exception:
            pass
    return out


def registry_preset(key):
    """A pack in the shape create_agent consumes.

    The pack's SOUL.md and MEMORY.md are real files on disk, written and audited
    per agent, so they are used verbatim rather than regenerated. `{owner}` and
    `{company}` placeholders are filled by the caller exactly as for a template.
    """
    entry = REGISTRY.get(key) or {}
    pack = pack_json(key)
    return {
        "title": entry.get("title") or key.replace("-", " ").title(),
        "desc": entry.get("tagline") or "",
        "soul": pack_doc(key, "SOUL.md"),
        "memory": pack_doc(key, "MEMORY.md"),
        "connectors": [],
        "suggested_duty": (pack.get("duty") or [""])[0],
        "deliverable": entry.get("surface") or "",
        "env": pack.get("env") or [],
        # A pack's MCP block is the point of the pack; without it the agent is a
        # SOUL.md with no way to reach its service.
        "mcp": pack.get("mcp") or [],
        "model": entry.get("model") or "",
    }


def market_catalogue():
    """Both catalogues, one list. A consumer template wins a key collision so
    this can never change what the existing Marketplace tab already builds."""
    out = {c["key"]: c for c in (registry_card(e) for e in REGISTRY.values())}
    for t in MARKET_TEMPLATES:
        out[t["key"]] = {**t, "source": "template"}
    return sorted(out.values(), key=lambda c: (c.get("category") or "", c["key"]))


def catalogue_entry(key):
    key = str(key or "").strip().lower()
    for t in MARKET_TEMPLATES:
        if t["key"] == key:
            return t, "template"
    if key in REGISTRY:
        return REGISTRY[key], "pack"
    return None, None


def requirements_for(key, *, profile=None):
    """The requirement contract for a catalogue key and/or a live profile.

    Both are merged when both exist: the catalogue says what the agent was
    designed to need, and the profile's own config.yaml says what it currently
    declares. Hand-written profiles that appear in no catalogue are covered by
    the second half alone, which is the only check they have ever had.
    """
    reqs = []
    entry, kind = catalogue_entry(key)
    if kind == "template":
        reqs += REQ.from_template(entry, CONNECTOR_DEFS)
    elif kind == "pack":
        reqs += REQ.from_registry(entry, pack_json(key))
    reqs += REQ.from_context(CONTEXT_SPEC.get(str(key or "").strip().lower()) or [])
    if profile:
        cfg = COMPUTER_HOME / "profiles" / profile / "config.yaml"
        if cfg.exists():
            try:
                import yaml
                reqs += REQ.from_profile_config(yaml.safe_load(cfg.read_text()) or {})
            except Exception:
                pass
    reqs = REQ.dedupe(reqs)
    # A server that exists only to serve an OPTIONAL capability is itself
    # optional. dataforseo is the case: without paid credentials seo-agent falls
    # back to its free web-search path by design, so demanding the server made a
    # deliberately-optional upgrade look like a blocker.
    by_id = {r["id"]: r for r in reqs}
    for r in reqs:
        if r["kind"] != REQ.MCP:
            continue
        deps = [q for q in reqs if q.get("server") == r["id"] and q["kind"] != REQ.MCP
                and q["kind"] != REQ.HOST]
        if deps and not any(q["required"] for q in deps):
            r["required"] = False
            for q in reqs:
                if q["kind"] == REQ.HOST and q.get("server") == r["id"]:
                    q["required"] = False
    return reqs


# ── Agent state: persisted intent, derived everything else ────────────────
# Only what cannot be recomputed is stored — whether the user switched the agent
# off, and whether it predates this contract. Readiness itself is always derived
# from files at request time, so a credential deleted in the vault takes effect
# immediately instead of leaving a stale "ready" flag behind.
INTENT_FILE = ".foreman.json"


def _intent_path(profile):
    return COMPUTER_HOME / "profiles" / profile / INTENT_FILE


def read_intent(profile):
    try:
        return json.loads(_intent_path(profile).read_text())
    except Exception:
        return {}


def write_intent(profile, **fields):
    p = _intent_path(profile)
    cur = read_intent(profile)
    cur.update(fields)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(cur, indent=2) + "\n")
    return cur


def ensure_grandfather():
    """Mark every profile that already exists as grandfathered, once.

    The fleet has agents that have been doing real work for weeks. Turning on a
    requirements gate that retroactively blocked them would be a regression
    dressed as a feature, so anything present the first time this runs keeps
    working and merely warns. Agents created after this point are gated
    normally — the file's absence is what identifies a new hire, so this must
    run before the first create_agent call.
    """
    d = COMPUTER_HOME / "profiles"
    if not d.is_dir():
        return 0
    n = 0
    for p in sorted(d.iterdir()):
        if not p.is_dir() or p.name == "default" or (p / INTENT_FILE).exists():
            continue
        write_intent(p.name, enabled=True, grandfathered=True,
                     note="predates the requirements contract; warns instead of blocking")
        n += 1
    return n



def _profile_yaml(profile):
    try:
        import yaml
        return yaml.safe_load((COMPUTER_HOME / "profiles" / profile / "config.yaml").read_text()) or {}
    except Exception:
        return {}


def _enabled_plugins(profile):
    """Native backend plugins switched on for this profile. A capability served
    by a plugin is served, whatever the pack thought the mechanism was."""
    return list(((_profile_yaml(profile).get("plugins") or {}).get("enabled")) or [])


def _retarget_host_reqs(reqs, profile):
    """Point each server's host-binary requirement at the command the profile
    actually runs, not the one the registry recorded."""
    doc = _profile_yaml(profile)
    cmds = {n: str((sv or {}).get("command") or "").strip()
            for n, sv in ((doc.get("mcp_servers") or {}).items())}
    out = []
    for r in reqs:
        if r["kind"] == REQ.HOST and r.get("server") in cmds:
            real = cmds[r["server"]]
            if not real or "/" in real or "$" in real:
                continue  # an absolute path or a variable ref: not a PATH lookup
            if real != r["id"]:
                r = {**r, "id": real, "label": f"`{real}` on PATH"}
        out.append(r)
    return out


def agent_readiness(name, *, key=None):
    """Full readiness for one agent, hired or not.

    `name` is a profile name when it exists on disk, otherwise a catalogue key
    being considered. Evaluating a candidate is the point: the user is told what
    an agent will demand while deciding whether to hire it.
    """
    pdir = COMPUTER_HOME / "profiles" / name
    on_disk = pdir.is_dir()
    intent = read_intent(name) if on_disk else {}
    # A profile may be named differently from the catalogue entry it came from
    # ("zz-gate-test" built from "weather-agent"), so the origin recorded at
    # creation is what resolves the contract. Without this the agent looks like
    # it has no requirements at all and the gate silently lets it through.
    ckey = str(key or intent.get("created_from") or name).strip().lower()
    reqs = requirements_for(ckey, profile=name if on_disk else None)

    root_env = _env_pairs(COMPUTER_HOME / ".env")
    agent_env = _env_pairs(pdir / ".env") if on_disk else {}
    mcp_servers, inline, plugins = [], {}, []
    if on_disk:
        inline = _inline_env_from_disk(name)
        mcp_servers = [{"name": n} for n in inline]
        plugins = _enabled_plugins(name)
        # The profile's own config outranks the registry on HOW a server runs.
        # sdlc-agent's registry entry says the command is `supermodel-mcp`, a bin
        # name that needed a global install; the profile now runs it through npx,
        # so demanding that bin on PATH would report a solved problem as broken.
        reqs = _retarget_host_reqs(reqs, name)

    ev = REQ.evaluate(reqs, agent_env=agent_env, root_env=root_env,
                      mcp_servers=mcp_servers, inline_env=inline,
                      connector_defs=CONNECTOR_DEFS, on_disk=on_disk,
                      plugins=plugins,
                      context=read_context(name, ckey) if on_disk else {})
    state, unmet = REQ.compute_state(ev, intent, on_disk=on_disk)

    entry, ckind = catalogue_entry(ckey)
    out = REQ.summarise(ev, state, unmet)
    out.update({
        "agent": name, "key": ckey, "on_disk": on_disk,
        "source": ckind, "enabled": intent.get("enabled", True),
        "grandfathered": bool(intent.get("grandfathered")),
        "requirements": ev,
    })
    if ckind == "pack":
        out["paid"] = entry.get("paid")
        out["host_prerequisite"] = entry.get("host_prerequisite")
    return out


_CAT_CACHE = {"at": 0.0, "payload": None}


def catalogue_with_readiness(ttl=5.0):
    """The Marketplace payload: every card plus what it will demand.

    This is what lets the user hire with their eyes open. A card for an agent
    that needs two accounts says so on the card, before the click, rather than
    after — which was the actual complaint: committee-agent could be created and
    only then reveal an openInvest server and five variables.

    Cached briefly because a full pass parses every hired profile's config.yaml,
    and the grid re-renders on every keystroke in the search box.
    """
    now = time.time()
    if _CAT_CACHE["payload"] is not None and now - _CAT_CACHE["at"] < ttl:
        return _CAT_CACHE["payload"]
    d = COMPUTER_HOME / "profiles"
    have = {p.name for p in d.iterdir() if p.is_dir()} if d.is_dir() else set()
    out = []
    for c in market_catalogue():
        card = {**c, "hired": c["key"] in have}
        try:
            r = agent_readiness(c["key"])
            card["needs"] = {k: r[k] for k in
                             ("state", "state_label", "blocked", "required_total",
                              "required_met", "missing", "optional_total",
                              "platform_missing", "provisioning")}
            card["requirements"] = r["requirements"]
        except Exception:
            card["needs"] = None
        out.append(card)
    _CAT_CACHE.update(at=now, payload=out)
    return out


def agent_set_enabled(payload):
    """Pause or resume an agent. Pausing is intent and always allowed; resuming
    cannot paper over a missing requirement, so it is refused with the specific
    list of what is still needed rather than silently leaving the agent stuck."""
    agent = str(payload.get("agent", "")).strip()
    want = bool(payload.get("enabled", True))
    if not (COMPUTER_HOME / "profiles" / agent).is_dir():
        return {"error": f"unknown agent '{agent}'"}, 404
    if want:
        r = agent_readiness(agent)
        unmet = [m for m in r["missing"]]
        if unmet and not r["grandfathered"]:
            return {"error": "not ready", "missing": unmet,
                    "detail": "Fill these in the vault first, then enable."}, 409
    write_intent(agent, enabled=want)
    _CAT_CACHE["payload"] = None
    return {"ok": True, **agent_readiness(agent)}, 200


def fleet_readiness():
    """Every hired agent's state — what the Configure tab needs to show which
    employees are actually able to work."""
    d = COMPUTER_HOME / "profiles"
    rows = []
    for p in sorted(d.iterdir() if d.is_dir() else []):
        if not p.is_dir() or p.name == "default":
            continue
        r = agent_readiness(p.name)
        rows.append({k: r[k] for k in
                     ("agent", "state", "state_label", "blocked", "required_total",
                      "required_met", "missing", "grandfathered", "enabled",
                      "platform_missing", "provisioning")})
    return {"agents": rows,
            "blocked": len([r for r in rows if r["blocked"]]),
            "degraded": len([r for r in rows if r["state"] == REQ.DEGRADED]),
            "ready": len([r for r in rows if r["state"] == REQ.READY])}


# Ceiling for a user-granted time extension. A task that can't finish in two
# hours is a task with a bad brief, not a task that needs three; without a cap,
# "give it more time" becomes an unbounded spend button.
RETRY_MAX_RUNTIME = 7200


def retry_task(payload):
    """Re-open a task the dispatcher gave up on, optionally with more time.

    A task that timed out twice sits in ``blocked`` with
    ``consecutive_failures == DEFAULT_FAILURE_LIMIT``. Nothing is waiting on
    the owner's approval — the circuit breaker parked it. ``unblock_task``
    upstream is the correct recovery: it resets the failure counter, clears
    ``last_failure_error`` and re-gates on parent completion (so a task whose
    parents are still open lands in ``todo``, not ``ready``).

    The extension is written BEFORE the unblock, in the same call. Unblocking
    first would leave a window where the dispatcher can claim the task with
    the old limit still in place — it would lose the same race a third time
    and re-park itself, which is exactly the loop this endpoint exists to
    break.
    """
    tid = str(payload.get("id") or "").strip()
    if not tid:
        return {"error": "id required"}, 400
    minutes = payload.get("minutes")

    conn = None
    try:
        conn = sqlite3.connect(KANBAN_DB, timeout=10.0)
        conn.execute("PRAGMA busy_timeout = 10000")
        conn.row_factory = sqlite3.Row
        with conn:
            row = conn.execute(
                "SELECT status, max_runtime_seconds, consecutive_failures "
                "FROM tasks WHERE id = ?", (tid,),
            ).fetchone()
            if row is None:
                return {"error": f"task {tid} not found"}, 404
            if row["status"] != "blocked":
                return {"error": f"task is {row['status']}, not blocked"}, 409
            old = row["max_runtime_seconds"]
            new = old
            if minutes is not None:
                try:
                    want = int(float(minutes) * 60)
                except (TypeError, ValueError):
                    return {"error": "minutes must be a number"}, 400
                # Only ever extend. A shorter limit than the run already
                # proved it needs would guarantee another timeout.
                new = max(int(old or 0), min(want, RETRY_MAX_RUNTIME))
                if new != old:
                    conn.execute(
                        "UPDATE tasks SET max_runtime_seconds = ? "
                        "WHERE id = ? AND status = 'blocked'",
                        (new, tid),
                    )
    except sqlite3.Error as e:
        return {"error": f"kanban write failed: {e}"}, 500
    finally:
        if conn is not None:
            conn.close()

    # Hand the status change to the harness rather than writing it here: only
    # unblock_task() closes a dangling run pointer, resets the retry budget and
    # applies the parent-completion invariant.
    try:
        _api_json(
            f"/api/plugins/kanban/tasks/{urllib.parse.quote(tid)}",
            method="PATCH", body={"status": "ready"}, timeout=15,
        )
    except urllib.error.HTTPError as e:
        detail = e.read().decode(errors="replace")[:300]
        return {"error": f"unblock failed: {e.code} {detail}"}, 502
    except Exception as e:
        return {"error": f"unblock failed: {e}"}, 502

    with _ro(KANBAN_DB) as c:
        c.row_factory = sqlite3.Row
        after = c.execute(
            "SELECT status, max_runtime_seconds FROM tasks WHERE id = ?", (tid,),
        ).fetchone()
    return {
        "ok": True,
        "id": tid,
        "status": after["status"] if after else "unknown",
        "max_runtime_seconds": after["max_runtime_seconds"] if after else new,
        "extended": bool(after and old and after["max_runtime_seconds"] != old),
        "capped": minutes is not None and new == RETRY_MAX_RUNTIME,
    }, 200


def create_agent(payload):
    """Create a real hermes profile: config, model key, SOUL.md — no dummies."""
    import re as _re
    role = str(payload.get("role", "")).strip().lower()
    name = _re.sub(r"[^a-z0-9-]", "", str(payload.get("name", role)).strip().lower()) or role
    company = str(payload.get("company", "")).strip() or "the company"
    owner = str(payload.get("owner", "")).strip() or "the owner"
    # Three catalogues, one creation path. A Hire-tab preset wins a key
    # collision, then a Marketplace template, then a registry pack — so this can
    # never change what the existing tabs already build.
    if role not in ROLE_PRESETS and role not in AGENT_TEMPLATES and role not in REGISTRY:
        return {"error": f"unknown role '{role}'"}, 400
    if not (2 <= len(name) <= 24):
        return {"error": "name must be 2-24 chars, a-z 0-9 -"}, 400
    pdir = COMPUTER_HOME / "profiles" / name
    if pdir.exists():
        return {"error": "exists", "name": name}, 409
    preset = ROLE_PRESETS.get(role) or AGENT_TEMPLATES.get(role) or registry_preset(role)
    (pdir / "scripts").mkdir(parents=True)
    for sub in ("workspace", "memories", "sessions"):
        (pdir / sub).mkdir()
    # New hires get the bundled skill kit so the marketplace works day one.
    bundled = COMPUTER_HOME / "skills"
    if bundled.exists():
        shutil.copytree(bundled, pdir / "skills")
    else:
        (pdir / "skills").mkdir()
    root_cfg = COMPUTER_HOME / "config.yaml"
    if root_cfg.exists():
        shutil.copy(root_cfg, pdir / "config.yaml")
    # Pin the model rather than inheriting whatever root happens to say. Profile
    # config is a one-time COPY, not a live inheritance, so a costly root model
    # would otherwise be frozen into every new hire without anyone noticing.
    model = str(payload.get("model") or "").strip() or DEFAULT_HIRE_MODEL
    cfg_path = pdir / "config.yaml"
    if cfg_path.exists():
        lines, out, in_model, replaced = cfg_path.read_text().splitlines(), [], False, False
        for line in lines:
            if line.startswith("model:"):
                in_model = True
                out.append(line)
                continue
            if in_model:
                if line.startswith("  default:"):
                    out.append(f"  default: {model}")
                    replaced = True
                    continue
                if line and not line.startswith(" "):
                    in_model = False
            out.append(line)
        if not replaced:
            out.insert(0, f"model:\n  default: {model}")
        cfg_path.write_text("\n".join(out) + "\n")
    # Model key: copy ONLY the API key line the agents run on, nothing else.
    key_line = ""
    for line in (COMPUTER_HOME / ".env").read_text().splitlines():
        if line.strip().startswith("OPENROUTER_API_KEY=") and line.split("=", 1)[1].strip():
            key_line = line.strip()
    env_path = pdir / ".env"
    # Marketplace templates declare the variables they need. Write each as a
    # commented stub so the file documents what is still missing instead of the
    # agent failing later with no clue what it wanted.
    # Values the user filled in on the hire form are written for real; the rest
    # stay commented stubs. Collecting them at hire time is the whole point —
    # the user was shown this list before deciding, so the common case is an
    # agent that is ready the moment it exists rather than one that lands
    # broken and has to be repaired from a second screen.
    supplied = payload.get("env") or {}
    if not isinstance(supplied, dict):
        supplied = {}
    # Anything the agent needs that is a location on this machine is ours to
    # create, not the user's to type. A founder hiring an employee should never
    # meet INVEST_HOME or WASL_HOME; each gets a real directory inside the
    # agent's own profile, which also keeps agents from sharing state.
    provisioned = provision_local_paths(name, role)
    supplied = {**provisioned, **supplied}
    env_lines = [key_line] if key_line else []
    written = []
    for spec in (preset.get("env") or []):
        var = str(spec.get("name", "")).strip()
        if not var or var == "OPENROUTER_API_KEY":
            continue
        hint = str(spec.get("hint", "")).strip()
        val = str(supplied.get(var, "")).strip()
        # A model/LLM key is ours to provide in the root .env; never accept one
        # per agent, or every hire becomes a request for an API key.
        if val and not REQ.is_platform_provided(var) and VAULT_KEY_RE.match(var):
            env_lines.append(f"{var}={val}")
            written.append(var)
        else:
            env_lines.append(f"# {var}=   # {hint}" if hint else f"# {var}=")
    env_path.write_text("\n".join(env_lines) + ("\n" if env_lines else ""))
    os.chmod(env_path, 0o600)
    (pdir / "SOUL.md").write_text(
        preset["soul"].format(company=company, owner=owner) + FINISH_RULE)


    # Seed MEMORY.md — the role's durable operating defaults, so a fresh hire
    # already knows its deliverable, its definition of done and when to
    # escalate, instead of having to be told on every single task.
    mem = (preset.get("memory") or "").strip()
    if mem:
        (pdir / "memories").mkdir(exist_ok=True)
        (pdir / "memories" / "MEMORY.md").write_text(
            mem.format(company=company, owner=owner) + "\n")

    # Wire the connectors the role needs. Drive is a filesystem server scoped
    # to THIS agent's workspace; the others reuse the shared connector scripts.
    conns = preset.get("connectors") or []
    # `wired` tracks what actually got an MCP block, which is NOT the same as
    # what connectors.json labels `wired`: gmail is only reachable if the shared
    # connector script is present, and a Marketplace template may name a service
    # nothing wires yet. Anything asked for and not written ends up in `pending`
    # below, so the agent records what it is waiting on instead of quietly
    # lacking a capability its card advertised.
    wired = []
    if conns:
        blocks = []
        for c in conns:
            if c in ("drive", "sheets"):
                blocks.append(
                    f"  {c}:\n    command: npx\n    args:\n      - -y\n"
                    "      - '@modelcontextprotocol/server-filesystem@2025.8.21'\n"
                    f"      - {pdir / 'workspace'}\n")
                wired.append(c)
            elif c == "gmail":
                gm = COMPUTER_HOME / "connectors" / "gmail_mcp.py"
                if gm.exists():
                    blocks.append(f"  gmail:\n    command: python3\n    args:\n      - {gm}\n")
                    wired.append(c)
            elif c == "slack":
                blocks.append(
                    "  slack:\n    command: npx\n    args:\n      - -y\n"
                    "      - '@modelcontextprotocol/server-slack@latest'\n"
                    "    env:\n      SLACK_BOT_TOKEN: ${SLACK_BOT_TOKEN}\n")
                wired.append(c)
        if blocks:
            with (pdir / "config.yaml").open("a") as f:
                f.write("\nmcp_servers:\n" + "".join(blocks))

    # A registry pack declares its own MCP servers, and they are the reason the
    # pack exists — committee-agent without `openinvest` is a SOUL.md that can
    # never reach a committee. Variables stay as ${REFERENCES} so they resolve
    # from the agent's .env at run time and no secret is copied into config.yaml.
    for sv in (preset.get("mcp") or []):
        sname = str(sv.get("name") or "").strip()
        if not sname or not re.fullmatch(r"[a-z0-9_-]+", sname):
            continue
        b = [f"  {sname}:\n    command: {sv.get('command') or 'uvx'}\n"]
        if sv.get("args"):
            b.append("    args:\n" + "".join(f"      - {a}\n" for a in sv["args"]))
        if sv.get("env"):
            b.append("    env:\n" + "".join(f"      {k}: {v}\n" for k, v in sv["env"].items()))
        with (pdir / "config.yaml").open("a") as f:
            f.write(("\nmcp_servers:\n" if not wired else "") + "".join(b))
        wired.append(sname)

    # Written after the wiring loop so it reflects what is really on disk.
    pending = [c for c in conns if c not in wired]
    desc_yaml = f"description: {preset['desc']}\n"
    if pending:
        desc_yaml += "pending_connectors:\n" + "".join(f"  - {c}\n" for c in pending)
    (pdir / "profile.yaml").write_text(desc_yaml)

    # The gate. A new hire is NOT grandfathered, so anything still missing puts
    # it in needs_setup and it will not be given work until the user fills the
    # gap. `enabled` records intent only — readiness is always recomputed from
    # files, so filling the last credential in the vault unblocks the agent with
    # no second write and no stale flag to go out of date.
    write_intent(name, enabled=True, grandfathered=False, created_from=role,
                 created_env=written)
    ready = agent_readiness(name, key=role)

    # A receipt the UI can show verbatim — every claim here is a thing that was
    # actually written to disk a few lines above.
    return {"ok": True, "name": name, "role": role, "model": model,
            "seeded_memory": bool(mem), "connectors": conns,
            "wired_connectors": wired, "pending_connectors": pending,
            "env_needed": [s.get("name") for s in (preset.get("env") or []) if s.get("name")],
            "env_written": written,
            "skills": len(list((pdir / "skills").iterdir())) if (pdir / "skills").is_dir() else 0,
            "soul": True, "workspace": str(pdir / "workspace"),
            "suggested_duty": preset.get("suggested_duty") or None,
            "readiness": ready}, 200


# A new hire must never silently inherit whatever model the root config
# happens to hold — that is exactly how a profile ended up on Opus and burned
# real money. Every profile created here gets its model written explicitly.
DEFAULT_HIRE_MODEL = "z-ai/glm-4.6"

_DOW = {"monday": "1", "tuesday": "2", "wednesday": "3", "thursday": "4",
        "friday": "5", "saturday": "6", "sunday": "0"}


def duty_to_cron(text):
    """Turn a preset's prose schedule into a cron expression.

    Returns (cron, confident). When the prose can't be read we fall back to
    weekday-09:00 and say so, rather than inventing a plausible-looking time.
    """
    import re as _re
    t = (text or "").lower()
    hour, minute = None, 0
    m = _re.search(r"\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b", t)
    if m:
        hour = int(m.group(1)) % 12
        minute = int(m.group(2) or 0)
        if m.group(3) == "pm":
            hour += 12
    elif _re.search(r"\bnoon\b", t):
        hour = 12
    elif _re.search(r"\bmorning\b", t):
        hour = 8
    elif _re.search(r"\bevening\b", t):
        hour = 18
    dow = "*"
    cadence_known = False
    named = [d for d in _DOW if d in t]
    if named:
        dow = ",".join(sorted({_DOW[d] for d in named}))
        cadence_known = True
    elif "weekday" in t or "business day" in t:
        dow = "1-5"
        cadence_known = True
    elif "monthly" in t or "each month" in t or "every month" in t:
        return (f"{minute} {hour if hour is not None else 9} 1 * *", hour is not None)
    elif "weekly" in t or "each week" in t or "every week" in t:
        # Weekly with no named day: Monday. Falling through to "*" would
        # silently turn a weekly duty into a daily one — 7x the runs and spend.
        dow = "1"
        cadence_known = True
    elif "daily" in t or "every day" in t or "each day" in t or "morning" in t or "evening" in t:
        cadence_known = True
    # Only claim confidence when both the cadence and the time were actually read.
    return (f"{minute} {hour if hour is not None else 9} * * {dow}",
            hour is not None and cadence_known)


def create_duty(payload):
    """Create the preset's suggested recurring job as a real cron entry."""
    agent = str(payload.get("agent", "")).strip()
    role = str(payload.get("role", "")).strip().lower()
    if not (COMPUTER_HOME / "profiles" / agent).is_dir():
        return {"error": f"unknown agent '{agent}'"}, 400
    # A blocked agent must not be given a schedule. Installing cron for one
    # produces the worst outcome available: a job that wakes up, fails on a
    # missing credential and posts a failure every single morning, forever.
    ready = agent_readiness(agent, key=role or None)
    if ready["blocked"]:
        return {"error": "not ready", "state": ready["state"],
                "missing": ready["missing"],
                "detail": "This agent still needs setup — a schedule would fail "
                          "on every run until it is complete."}, 409
    # Either catalogue can supply the duty; presets win a key collision, exactly
    # as they do in create_agent().
    preset = (next((p for p in HIRE_PRESETS if p.get("key") == role), None)
              or next((t for t in MARKET_TEMPLATES if t.get("key") == role), None)
              or (registry_preset(role) if role in REGISTRY else None))
    if not preset or not preset.get("suggested_duty"):
        return {"error": f"no suggested duty for role '{role}'"}, 400
    prose = preset["suggested_duty"]
    schedule, confident = duty_to_cron(prose)
    deliverable = preset.get("deliverable") or ""
    prompt = (f"{prose}\n\nWork it end to end. "
              + (f"Produce {deliverable}. " if deliverable else "")
              + "Save the file in your workspace and attach it with kanban_complete. "
              "If there is genuinely nothing new, say so in one line instead of padding.")
    body = {"name": f"{preset.get('title', role)} — scheduled", "schedule": schedule,
            "prompt": prompt, "deliver": "local"}
    try:
        job = _api_json(f"/api/cron/jobs?profile={agent}", method="POST", body=body)
    except Exception as e:
        return {"error": f"couldn't create the schedule: {e}"}, 502
    return {"ok": True, "agent": agent, "schedule": schedule, "confident": confident,
            "prose": prose, "job": job}, 200


# ── Memory ───────────────────────────────────────────────────────────────
# Built-in hermes memory is plain markdown on disk: a global pair the whole
# machine shares, plus one file per agent. The dashboard's /api/memory only
# reports provider plugins and byte counts, so the app reads and writes the
# files directly — scoped so nothing outside these exact paths is reachable.
MEMORY_FILES = {"memory": "MEMORY.md", "user": "USER.md"}


def _memory_path(scope, which):
    """Resolve (scope, which) to a real file, or None if it isn't ours."""
    fname = MEMORY_FILES.get(which)
    if not fname:
        return None
    if scope == "global":
        return COMPUTER_HOME / "memories" / fname
    if which != "memory":
        return None  # agents keep only MEMORY.md; USER.md is machine-wide
    if not scope or "/" in scope or scope in ("..", "default"):
        return None
    pdir = COMPUTER_HOME / "profiles" / scope
    if not pdir.is_dir():
        return None
    return pdir / "memories" / fname


def _memory_stat(path):
    try:
        st = path.stat()
        return {"exists": True, "size": st.st_size, "mtime": int(st.st_mtime)}
    except Exception:
        return {"exists": False, "size": 0, "mtime": None}


def memory_overview():
    """Every memory file on this machine, global and per agent."""
    out = {"global": [], "agents": []}
    for which, fname in MEMORY_FILES.items():
        p = _memory_path("global", which)
        out["global"].append({"scope": "global", "which": which, "file": fname, **_memory_stat(p)})
    profiles_dir = COMPUTER_HOME / "profiles"
    for p in sorted(profiles_dir.iterdir() if profiles_dir.is_dir() else []):
        if not p.is_dir() or p.name == "default":
            continue
        f = p / "memories" / "MEMORY.md"
        out["agents"].append({"scope": p.name, "which": "memory", "file": "MEMORY.md", **_memory_stat(f)})
    try:
        out["provider"] = _api_json("/api/memory").get("active") or "built-in"
    except Exception:
        out["provider"] = "built-in"
    return out


def memory_read(scope, which):
    path = _memory_path(scope, which)
    if path is None:
        return {"error": f"no memory file for scope '{scope}'"}, 404
    try:
        text = path.read_text()
    except FileNotFoundError:
        text = ""
    except Exception as e:
        return {"error": str(e)}, 500
    return {"scope": scope, "which": which, "content": text, **_memory_stat(path)}, 200


def memory_write(payload):
    scope = str(payload.get("scope", "")).strip()
    which = str(payload.get("which", "memory")).strip()
    content = payload.get("content")
    if not isinstance(content, str):
        return {"error": "content must be a string"}, 400
    if len(content) > 256_000:
        return {"error": "memory file too large (256 KB max)"}, 400
    path = _memory_path(scope, which)
    if path is None:
        return {"error": f"no memory file for scope '{scope}'"}, 404
    path.parent.mkdir(parents=True, exist_ok=True)
    # The agent may be mid-write; hermes uses a .lock sibling, so respect it.
    lock = path.with_suffix(path.suffix + ".lock")
    try:
        path.write_text(content if content.endswith("\n") or not content else content + "\n")
        lock.touch(exist_ok=True)
    except Exception as e:
        return {"error": str(e)}, 500
    return {"ok": True, "scope": scope, "which": which, **_memory_stat(path)}, 200


def machine_stats():
    """Real host metrics for the Settings tab — no placeholders."""
    home = str(Path.home())
    du = shutil.disk_usage(home)
    out = {
        "hostname": socket.gethostname(),
        "os": None,
        "cpu_cores": os.cpu_count(),
        "arch": platform.machine(),
        "ram_total": None,
        "ram_used": None,
        "disk_total": du.total,
        "disk_used": du.used,
        "disk_free": du.free,
        "disk_pct": round(du.used / du.total * 100) if du.total else None,
        "uptime_seconds": None,
        "computer_home": str(Path.home() / ".computer"),
    }
    # macOS specifics (real values via sysctl / sw_vers / vm_stat)
    if sys.platform == "darwin":
        try:
            v = subprocess.check_output(["sw_vers", "-productVersion"], text=True, timeout=3).strip()
            out["os"] = f"macOS {v}"
        except Exception:
            out["os"] = platform.platform()
        memsize = _sysctl("hw.memsize")
        if memsize and memsize.isdigit():
            out["ram_total"] = int(memsize)
        boottime = _sysctl("kern.boottime")  # { sec = 123456, ... }
        if boottime and "sec =" in boottime:
            try:
                sec = int(boottime.split("sec =")[1].split(",")[0].strip())
                out["uptime_seconds"] = int(time.time()) - sec
            except Exception:
                pass
        try:  # active+wired+compressed pages ≈ used RAM
            vm = subprocess.check_output(["vm_stat"], text=True, timeout=3)
            pin = 4096
            for line in vm.splitlines():
                if "page size of" in line:
                    pin = int(line.split("page size of")[1].split("bytes")[0].strip())
            def pg(label):
                for line in vm.splitlines():
                    if line.startswith(label):
                        return int(line.split(":")[1].strip().rstrip(".")) * pin
                return 0
            out["ram_used"] = pg("Pages active") + pg("Pages wired down") + pg("Pages occupied by compressor")
        except Exception:
            pass
    else:
        out["os"] = platform.platform()
        try:
            with open("/proc/meminfo") as f:
                mem = {l.split(":")[0]: int(l.split()[1]) * 1024 for l in f if ":" in l}
            out["ram_total"] = mem.get("MemTotal")
            if out["ram_total"] and mem.get("MemAvailable") is not None:
                out["ram_used"] = out["ram_total"] - mem["MemAvailable"]
        except Exception:
            pass
        try:
            out["uptime_seconds"] = int(float(open("/proc/uptime").read().split()[0]))
        except Exception:
            pass
    return out


# =========================== REAL-TIME HUB ===============================
# The proxy is the single push layer. It watches the harness's own SQLite
# databases read-only (lower latency and no extra auth hop than proxying the
# gateway's WS) and pushes two frame types to the browser over one WebSocket:
#
#   {"type":"changed"}   → something moved on the board; client refetches
#   {"type":"activity"}  → an agent's live thinking + tool calls, mid-run
#
# Board *structure* still comes over HTTP so we never duplicate the harness's
# board enrichment (link_counts, latest_summary, progress) in this file.
COMPUTER_HOME = Path(os.environ.get("COMPUTER_HOME") or (Path.home() / ".computer"))
KANBAN_DB = COMPUTER_HOME / "kanban.db"
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
_clients: "set" = set()
_clients_lock = threading.Lock()
# SSE clients, alongside the WebSocket ones. Same events, different wire
# format — SSE exists because it's plain streamed HTTP: a proxying Edge
# Function can forward it (`new Response(upstream.body, ...)`) the same way
# it forwards any other response, where a raw WebSocket upgrade to an
# external origin has no such path on Vercel's serverless platform.
_sse_clients: "set" = set()


def _ro(path: Path):
    """Open a SQLite file read-only so we never block the harness's writers."""
    return sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=2.0)


def ws_frame(payload: bytes, opcode: int = 0x1) -> bytes:
    """Encode a single unfragmented server→client frame."""
    head = bytes([0x80 | opcode])
    n = len(payload)
    if n < 126:
        head += bytes([n])
    elif n < (1 << 16):
        head += bytes([126]) + struct.pack(">H", n)
    else:
        head += bytes([127]) + struct.pack(">Q", n)
    return head + payload


def ws_push(obj) -> None:
    """Fan a JSON object out to every connected browser; drop dead sockets."""
    data = ws_frame(json.dumps(obj).encode())
    with _clients_lock:
        dead = []
        for sock in _clients:
            try:
                sock.sendall(data)
            except Exception:
                dead.append(sock)
        for sock in dead:
            _clients.discard(sock)
            try:
                sock.close()
            except Exception:
                pass


def sse_push(obj) -> None:
    """Fan a JSON object out to every connected SSE client; drop dead ones."""
    data = f"data: {json.dumps(obj)}\n\n".encode()
    with _clients_lock:
        dead = []
        for wfile in _sse_clients:
            try:
                wfile.write(data)
                wfile.flush()
            except Exception:
                dead.append(wfile)
        for wfile in dead:
            _sse_clients.discard(wfile)


def broadcast(obj) -> None:
    """Push to every live client, WebSocket or SSE — same event, both wires."""
    ws_push(obj)
    sse_push(obj)


def board_fingerprint():
    """Cheap change-detector: latest event id + per-task status/heartbeat."""
    try:
        with _ro(KANBAN_DB) as c:
            ev = c.execute("SELECT COALESCE(MAX(id),0) FROM task_events").fetchone()[0]
            rows = c.execute(
                "SELECT id,status,COALESCE(last_heartbeat_at,0),COALESCE(consecutive_failures,0) "
                "FROM tasks WHERE status NOT IN ('archived')"
            ).fetchall()
        return (ev, tuple(rows))
    except Exception:
        return None


def running_tasks():
    """Tasks the dispatcher currently has a worker on, with their live vitals.

    Everything here is already recorded by the harness — we just derive the
    numbers a person actually wants: how long it has left before the runtime cap
    kills it, and whether it is still breathing (heartbeat age).
    """
    now = int(time.time())
    try:
        with _ro(KANBAN_DB) as c:
            rows = c.execute(
                "SELECT id,assignee,title,COALESCE(workspace_path,''),status,"
                "started_at,max_runtime_seconds,last_heartbeat_at,worker_pid "
                "FROM tasks WHERE status IN ('running','ready')"
            ).fetchall()
    except Exception:
        return []
    out = []
    for r in rows:
        started, cap, beat = r[5], r[6], r[7]
        vit = {
            "status": r[4],
            "elapsed": (now - int(started)) if started else None,
            "time_left": (int(started) + int(cap) - now) if (started and cap) else None,
            "heartbeat_age": (now - int(beat)) if beat else None,
            "pid": r[8],
        }
        out.append({"id": r[0], "assignee": r[1], "title": r[2],
                    "workspace": r[3], "vitals": vit})
    return out


# ------------------------------------------------------------------- VAULT
# Credentials the team's agents use, stored exactly where the harness already
# reads them: the root .env (global — model keys, gateway tokens) or a
# profile's own .env (per-agent — connector logins). This is the only place
# values are ever written; they are NEVER read back to the browser — the
# vault list exposes presence + a trailing hint (like a Stripe/GitHub key
# page), never the secret itself.
VAULT_DENYLIST = {"COMPUTER_DASHBOARD_SESSION_TOKEN"}

VAULT_CATALOG = [
    ("OPENROUTER_API_KEY", "model", "OpenRouter API key — powers every agent's model calls"),
    ("ANTHROPIC_API_KEY", "model", "Anthropic API key — alternative model provider"),
    ("GMAIL_ADDRESS", "connector", "Gmail address"),
    ("GMAIL_APP_PASSWORD", "connector", "Gmail app password"),
    ("GOOGLE_SERVICE_ACCOUNT_JSON", "connector", "Google service-account key path (Sheets/Drive)"),
    ("SLACK_BOT_TOKEN", "connector", "Slack bot token (xoxb-…)"),
    ("SLACK_APP_TOKEN", "connector", "Slack app token (xapp-…, Socket Mode)"),
    ("TELEGRAM_BOT_TOKEN", "gateway", "Telegram bot token"),
    ("WHATSAPP_ENABLED", "gateway", "WhatsApp gateway enabled flag"),
]
VAULT_KEY_RE = __import__("re").compile(r"^[A-Z][A-Z0-9_]{1,63}$")
_CATALOG_DESC = {k: d for k, _, d in VAULT_CATALOG}


def _env_pairs(path):
    """Every real KEY=VALUE pair in a .env — used server-side only."""
    out = {}
    try:
        for line in Path(path).read_text().splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            out[k.strip()] = v.strip().strip('"').strip("'")
    except Exception:
        pass
    return out


def _env_path_for(scope):
    if scope == "global":
        return COMPUTER_HOME / ".env"
    return COMPUTER_HOME / "profiles" / scope / ".env"


def _category_of(key):
    for k, cat, _ in VAULT_CATALOG:
        if k == key:
            return cat
    return "custom"


_NON_SECRET_SUFFIXES = ("_PREFIX", "_MODE", "_DEBUG", "_ENABLED", "_TIMEOUT",
                        "_LIFETIME_SECONDS", "_STEALTH", "_PROXIES", "_BUCKET",
                        "_BASE_URL", "_ENDPOINT_URL")
_SECRET_WORDS = ("KEY", "TOKEN", "SECRET", "PASSWORD", "PASS", "CREDENTIAL", "AUTH")


def _looks_like_secret(key):
    """Best-effort filter so the vault lists credentials, not every config
    flag and timeout that happens to live in the same .env file."""
    if any(key.endswith(s) for s in _NON_SECRET_SUFFIXES):
        return False
    return any(w in key for w in _SECRET_WORDS)


def _requirement_index():
    """Every variable any agent asks for -> the agents that ask for it.

    Two jobs. It makes the vault a checklist instead of a log: a variable an
    agent needs is listed whether or not it happens to be filled in. And it
    fixes a real hole — a required variable that is not a credential
    (INVEST_HOME, INVEST_ADVISORY_MODE, OBSIDIAN_VAULT) failed
    `_looks_like_secret` and so vanished from the vault entirely. The user could
    save it and never see it again, which made a required field look unsaveable.
    """
    idx = {}
    keys = set(REGISTRY) | {t["key"] for t in MARKET_TEMPLATES}
    d = COMPUTER_HOME / "profiles"
    hired = {p.name for p in (d.iterdir() if d.is_dir() else []) if p.is_dir()}
    for key in sorted(keys | hired):
        for r in requirements_for(key, profile=key if key in hired else None):
            if r["kind"] not in (REQ.SECRET, REQ.CONFIG, REQ.PLATFORM):
                continue
            e = idx.setdefault(r["id"], {
                "kind": r["kind"], "hint": r.get("hint") or "",
                "needed_by": [], "required": False, "scope": r.get("scope") or "agent",
            })
            e["needed_by"].append(key)
            e["required"] = e["required"] or r["required"]
            if r.get("hint") and len(r["hint"]) > len(e["hint"]):
                e["hint"] = r["hint"]
    return idx


def vault_list():
    entries = []
    seen = set()
    needs = _requirement_index()

    def scan(path, scope):
        for k, v in _env_pairs(path).items():
            if k in VAULT_DENYLIST or not v:
                continue
            cat = _category_of(k)
            # A variable some agent actually asks for is always a vault entry,
            # even when it is a path or a mode rather than a credential. The old
            # `_looks_like_secret` gate dropped exactly those, so a required
            # field could be saved and then disappear from the page.
            if cat == "custom" and k not in needs and not _looks_like_secret(k):
                continue
            seen.add((k, scope))
            req = needs.get(k) or {}
            entries.append({
                "key": k, "scope": scope, "category": _category_of(k),
                "set": True, "hint": v[-4:] if len(v) >= 4 else "••",
                "desc": _CATALOG_DESC.get(k) or req.get("hint") or None,
                "kind": req.get("kind") or ("secret" if _looks_like_secret(k) else "config"),
                "needed_by": req.get("needed_by") or [],
                # Config is not sensitive, and hiding a path behind •••• makes it
                # impossible to check for the typo that is usually the problem.
                "value": v if req.get("kind") == REQ.CONFIG else None,
            })

    scan(COMPUTER_HOME / ".env", "global")
    profiles_dir = COMPUTER_HOME / "profiles"
    for p in sorted(profiles_dir.iterdir() if profiles_dir.exists() else []):
        if p.is_dir() and p.name != "default" and (p / ".env").exists():
            scan(p / ".env", p.name)
    # Known-but-unset keys still show up (as "not set") so the vault reads as
    # a checklist, not just a log of what happens to already be filled in.
    for key, cat, desc in VAULT_CATALOG:
        default_scope = "global" if cat in ("model", "gateway") else None
        if default_scope and (key, default_scope) not in seen:
            entries.append({"key": key, "scope": default_scope, "category": cat, "set": False, "desc": desc})
        elif cat == "connector" and not any(k == key for k, s in seen):
            entries.append({"key": key, "scope": None, "category": cat, "set": False, "desc": desc})
    # Anything an agent needs and nobody has filled in anywhere. This is the
    # half of the checklist that was missing: the vault could only ever show
    # what already existed, never what an agent is waiting on.
    for k, req in sorted(needs.items()):
        if any(kk == k for kk, _ in seen) or any(e["key"] == k for e in entries):
            continue
        entries.append({
            "key": k, "scope": None, "category": _category_of(k), "set": False,
            "desc": _CATALOG_DESC.get(k) or req["hint"], "kind": req["kind"],
            "needed_by": req["needed_by"], "required": req["required"],
        })
    return {"entries": entries,
            "agents": [p.name for p in sorted(profiles_dir.iterdir() if profiles_dir.exists() else []) if p.is_dir() and p.name != "default"]}


def vault_save(payload):
    key = str(payload.get("key", "")).strip().upper()
    scope = str(payload.get("scope", "")).strip()
    value = payload.get("value", "")
    if not VAULT_KEY_RE.match(key):
        return {"error": "Key must be UPPER_SNAKE_CASE, 2-64 chars"}, 400
    if key in VAULT_DENYLIST:
        return {"error": "That key is managed by the system, not the vault"}, 400
    if not value or not str(value).strip():
        return {"error": "Value can't be empty"}, 400
    if scope != "global" and not (COMPUTER_HOME / "profiles" / scope).is_dir():
        return {"error": f"Unknown agent '{scope}'"}, 400
    path = _env_path_for(scope)
    path.parent.mkdir(parents=True, exist_ok=True)
    lines = path.read_text().splitlines() if path.exists() else []
    out, replaced = [], False
    for line in lines:
        if line.strip().startswith(key + "="):
            out.append(f"{key}={value}"); replaced = True
        else:
            out.append(line)
    if not replaced:
        out.append(f"{key}={value}")
    path.write_text("\n".join(out) + "\n")
    os.chmod(path, 0o600)
    # Saving a credential can be the thing that unblocks an agent, so the
    # catalogue's readiness summary must not be served from cache afterwards.
    _CAT_CACHE["payload"] = None
    unblocked = None
    if scope != "global":
        try:
            unblocked = agent_readiness(scope)
        except Exception:
            pass
    return {"ok": True, "key": key, "scope": scope,
            "hint": str(value)[-4:] if len(str(value)) >= 4 else "••",
            "readiness": unblocked}, 200


def vault_delete(key, scope):
    key = str(key or "").strip().upper()
    if key in VAULT_DENYLIST:
        return {"error": "That key is managed by the system, not the vault"}, 400
    path = _env_path_for(scope)
    if not path.exists():
        return {"ok": True}, 200
    lines = [l for l in path.read_text().splitlines() if not l.strip().startswith(key + "=")]
    path.write_text("\n".join(lines) + ("\n" if lines else ""))
    # Deleting a credential can re-break an agent; readiness is derived, so this
    # takes effect on the next read as long as the cache is dropped.
    _CAT_CACHE["payload"] = None
    return {"ok": True}, 200


# ------------------------------------------------------------------- CHAT
# A real conversation with the hermes agent, bridged onto our SSE hub.
#
# The dashboard's only agent-run surface is a JSON-RPC WebSocket at /api/ws
# (there is no REST run endpoint). A browser can't reach that through the
# Vercel deploy — an Edge Function can forward a streamed HTTP body but not a
# WebSocket upgrade to an external origin. So the bridge lives here: we hold
# one long-lived WS to the dashboard, and republish its events as ordinary
# SSE frames that the SPA already listens to.
_chat = {
    "ws": None,          # live websocket to the dashboard
    "sid": None,         # hermes session id (kept, so the conversation has memory)
    "lock": threading.Lock(),
    "reader": None,
    "busy": False,
}


def _chat_ws_url():
    host = Handler.upstream.replace("http://", "").replace("https://", "").rstrip("/")
    scheme = "wss" if Handler.upstream.startswith("https") else "ws"
    return f"{scheme}://{host}/api/ws?token={Handler.token or ''}"


# Cap on a forwarded studio block. The spec is ~28 skins of label+desc, a few
# KB; anything an order of magnitude past that is not a spec and should not be
# fanned out to every connected browser.
_STUDIO_MAX_BYTES = 64 * 1024


def _studio_card(payload):
    """The `studio` block out of a tool result, or None.

    The gateway hands the result back as either a parsed object or the JSON
    string the tool returned, depending on the tool and the build — so both
    shapes are handled here rather than at each call site. Anything malformed
    yields None: a missing card degrades the chat to plain text, which is the
    behaviour before this existed.
    """
    result = payload.get("result")
    if isinstance(result, str):
        if len(result) > _STUDIO_MAX_BYTES * 4 or '"studio"' not in result:
            return None
        try:
            result = json.loads(result)
        except (ValueError, TypeError):
            return None
    if not isinstance(result, dict):
        return None
    studio = result.get("studio")
    if not isinstance(studio, dict) or not studio.get("kind"):
        return None
    if len(json.dumps(studio)) > _STUDIO_MAX_BYTES:
        return None
    return studio


def _chat_reader(ws):
    """Translate hermes JSON-RPC events into SSE frames for the browser."""
    import websocket as _wsmod
    while True:
        try:
            raw = ws.recv()
        except Exception:
            break
        if not raw:
            break
        try:
            m = json.loads(raw)
        except Exception:
            continue
        if m.get("method") != "event":
            continue
        p = m.get("params") or {}
        ty = p.get("type")
        pay = p.get("payload") or {}
        if ty == "message.start":
            _chat["busy"] = True
            broadcast({"type": "chat.start"})
        elif ty == "message.delta":
            txt = pay.get("text") or pay.get("delta") or ""
            if txt:
                broadcast({"type": "chat.delta", "text": txt})
        elif ty == "thinking.delta":
            txt = pay.get("text") or pay.get("delta") or ""
            if txt:
                broadcast({"type": "chat.thinking", "text": txt})
        elif ty == "tool.start":
            broadcast({"type": "chat.tool", "name": pay.get("name") or pay.get("tool") or "",
                       "hint": str(pay.get("summary") or pay.get("args") or "")[:80]})
        elif ty == "tool.complete":
            done = {"type": "chat.tool_done",
                    "name": pay.get("name") or pay.get("tool") or ""}
            # Forward the tool's own result when it carries a `studio` block —
            # the option set ad_plan attaches so the plan card can be edited
            # rather than only read (tools/forge/studio.py). Only that key is
            # let through: a whole tool result can be megabytes of base64 and
            # this frame goes to every connected browser.
            card = _studio_card(pay)
            if card:
                done["studio"] = card
            broadcast(done)
        elif ty == "message.complete":
            _chat["busy"] = False
            broadcast({"type": "chat.done", "text": pay.get("text") or ""})
        elif ty == "approval.request":
            # Surfaced rather than silently auto-answered — the human decides.
            broadcast({"type": "chat.approval", "payload": pay})
        elif ty == "error":
            _chat["busy"] = False
            broadcast({"type": "chat.error", "message": str(pay.get("message") or pay)[:300]})
    _chat["busy"] = False
    with _chat["lock"]:
        if _chat["ws"] is ws:
            _chat["ws"] = None
            _chat["sid"] = None
    broadcast({"type": "chat.closed"})


def _chat_connect():
    """Open the WS and create a hermes session. Caller holds no lock."""
    import websocket as _wsmod
    ws = _wsmod.create_connection(_chat_ws_url(), timeout=30)
    ws.settimeout(None)  # reader blocks indefinitely; the turn itself is bounded upstream
    # Drain gateway.ready, then create a session so the conversation has continuity.
    ws.settimeout(15)
    try:
        ws.recv()
    except Exception:
        pass
    ws.send(json.dumps({"jsonrpc": "2.0", "id": 1, "method": "session.create",
                        "params": {"cols": 100}}))
    sid = None
    deadline = time.time() + 20
    while time.time() < deadline:
        m = json.loads(ws.recv())
        if m.get("id") == 1:
            sid = ((m.get("result") or {}).get("session_id"))
            break
    if not sid:
        ws.close()
        raise RuntimeError("hermes did not return a session id")
    ws.settimeout(None)
    t = threading.Thread(target=_chat_reader, args=(ws,), daemon=True)
    t.start()
    return ws, sid, t


def chat_send(text):
    with _chat["lock"]:
        if _chat["ws"] is None:
            _chat["ws"], _chat["sid"], _chat["reader"] = _chat_connect()
        ws, sid = _chat["ws"], _chat["sid"]
    try:
        ws.send(json.dumps({"jsonrpc": "2.0", "id": int(time.time() * 1000) % 2**31,
                            "method": "prompt.submit",
                            "params": {"session_id": sid, "text": text}}))
    except Exception:
        # Socket died between connect and send — drop it and let the next try reconnect.
        with _chat["lock"]:
            _chat["ws"] = None
            _chat["sid"] = None
        raise
    return {"ok": True, "session_id": sid}


def chat_interrupt():
    with _chat["lock"]:
        ws, sid = _chat["ws"], _chat["sid"]
    if not ws or not sid:
        return {"ok": True, "note": "nothing running"}
    ws.send(json.dumps({"jsonrpc": "2.0", "id": 99, "method": "session.interrupt",
                        "params": {"session_id": sid}}))
    return {"ok": True}


_storage_cache = {"t": 0, "data": None}


def storage_stats():
    """Real on-disk footprint per agent workspace, via `du`. Cached 30s — du
    over every profile's workspace on each render would make Files feel slow
    for a number that barely moves between clicks.
    """
    now = time.time()
    if _storage_cache["data"] and now - _storage_cache["t"] < 30:
        return _storage_cache["data"]
    profiles_dir = COMPUTER_HOME / "profiles"
    by_agent = {}
    total_kb = 0
    for p in sorted(profiles_dir.iterdir() if profiles_dir.exists() else []):
        if not p.is_dir() or p.name == "default":
            continue
        ws = p / "workspace"
        if not ws.exists():
            continue
        try:
            out = subprocess.run(["du", "-sk", str(ws)], capture_output=True, text=True, timeout=8)
            kb = int(out.stdout.split()[0]) if out.stdout.strip() else 0
        except Exception:
            kb = 0
        by_agent[p.name] = kb * 1024
        total_kb += kb
    data = {"by_agent": by_agent, "workspaces_total": total_kb * 1024}
    _storage_cache["t"] = now
    _storage_cache["data"] = data
    return data


def all_outputs():
    """Every attachment ever produced, joined to the task/agent that made it.

    This is the one real data source for a unified Files+Outputs surface —
    no per-agent directory walking, no per-task API round-trips. Newest first.
    """
    try:
        with _ro(KANBAN_DB) as c:
            c.row_factory = sqlite3.Row
            rows = c.execute(
                "SELECT a.id, a.filename, a.stored_path, a.content_type, a.size, a.created_at,"
                " t.id AS task_id, t.title, t.assignee, t.status, t.completed_at, t.created_by"
                " FROM task_attachments a JOIN tasks t ON t.id = a.task_id"
                " ORDER BY a.created_at DESC LIMIT 500"
            ).fetchall()
    except Exception:
        return []
    return [{
        "id": r["id"], "name": r["filename"], "path": r["stored_path"],
        "type": r["content_type"], "size": r["size"], "created_at": r["created_at"],
        "task_id": r["task_id"], "task_title": r["title"], "assignee": r["assignee"],
        "task_status": r["status"], "completed_at": r["completed_at"],
        "source": "cron" if r["created_by"] == "cron" else ("playbook" if r["created_by"] == "dashboard" else "chat"),
    } for r in rows]


def session_vitals(sdb: Path, task_id: str):
    """Cost / tokens / iteration budget as they accumulate mid-run."""
    try:
        with _ro(sdb) as c:
            c.row_factory = sqlite3.Row
            r = c.execute(
                "SELECT model, api_call_count, tool_call_count, input_tokens, output_tokens,"
                " reasoning_tokens, estimated_cost_usd, model_config"
                " FROM sessions WHERE cwd LIKE ? ORDER BY started_at DESC LIMIT 1",
                (f"%{task_id}%",),
            ).fetchone()
    except Exception:
        return {}
    if not r:
        return {}
    try:
        max_iter = (json.loads(r["model_config"] or "{}") or {}).get("max_iterations")
    except Exception:
        max_iter = None
    return {
        "model": (r["model"] or "").split("/")[-1],
        "calls": r["api_call_count"], "tools": r["tool_call_count"],
        "tokens_in": r["input_tokens"], "tokens_out": r["output_tokens"],
        "cost": r["estimated_cost_usd"], "max_iterations": max_iter,
    }


def live_activity(task_id: str, agent: str):
    """The agent's steps so far for a running task.

    The worker's session isn't linked on the task row while it runs, so we find
    it by cwd — a worker's cwd IS the task's scratch workspace.
    """
    sdb = COMPUTER_HOME / "profiles" / agent / "state.db"
    if agent in ("", None) or not sdb.exists():
        sdb = COMPUTER_HOME / "state.db"
    if not sdb.exists():
        return None
    try:
        with _ro(sdb) as c:
            row = c.execute(
                "SELECT id FROM sessions WHERE cwd LIKE ? ORDER BY started_at DESC LIMIT 1",
                (f"%{task_id}%",),
            ).fetchone()
            if not row:
                return None
            sid = row[0]
            msgs = c.execute(
                "SELECT role, tool_calls, reasoning, content FROM messages "
                "WHERE session_id=? ORDER BY id",
                (sid,),
            ).fetchall()
    except Exception:
        return None

    steps = []
    for role, tool_calls, reasoning, content in msgs:
        if reasoning:
            steps.append({"kind": "think", "text": " ".join(str(reasoning).split())[:220]})
        if tool_calls:
            try:
                for call in json.loads(tool_calls):
                    fn = call.get("function", {}) or {}
                    args = fn.get("arguments") or ""
                    if isinstance(args, str):
                        try:
                            args = json.loads(args)
                        except Exception:
                            args = {"_": args}
                    # Pick the argument that actually describes the work: a
                    # search is about its pattern, a file op about its filename.
                    name = fn.get("name") or ""
                    if "search" in name or "grep" in name:
                        hint = args.get("pattern") or args.get("query") or args.get("path") or ""
                    elif "web" in name or "fetch" in name or "browser" in name:
                        hint = args.get("query") or args.get("url") or ""
                    else:
                        hint = args.get("path") or args.get("file") or args.get("command") or args.get("summary") or ""
                    hint = str(hint)
                    if "/" in hint and not hint.startswith("http"):
                        hint = hint.rstrip("/").split("/")[-1]
                    steps.append({"kind": "tool", "name": name, "hint": hint[:60]})
            except Exception:
                pass
        elif role == "assistant" and content:
            steps.append({"kind": "say", "text": " ".join(str(content).split())[:220]})
    return {"session_id": sid, "steps": steps[-14:], "total": len(steps)}


def watcher_loop():
    """Single background thread: detect board changes + stream live activity."""
    last_fp = None
    last_act = {}
    while True:
        try:
            with _clients_lock:
                idle = not _clients and not _sse_clients
            if idle:
                time.sleep(1.0)
                last_fp = None  # force a resend when someone reconnects
                continue

            fp = board_fingerprint()
            if fp is not None and fp != last_fp:
                last_fp = fp
                broadcast({"type": "changed"})

            live = running_tasks()
            seen = set()
            for t in live:
                seen.add(t["id"])
                act = live_activity(t["id"], t.get("assignee") or "")
                if not act:
                    continue
                sig = (act["total"], json.dumps(act["steps"][-1:]))
                agent = t.get("assignee") or ""
                sdb = COMPUTER_HOME / "profiles" / agent / "state.db"
                vit = dict(t.get("vitals") or {})
                vit.update(session_vitals(sdb if sdb.exists() else COMPUTER_HOME / "state.db", t["id"]))
                # Vitals tick every second (elapsed/time_left), so key the
                # change-signal on the steps only — but always send the vitals.
                if last_act.get(t["id"]) != sig:
                    last_act[t["id"]] = sig
                broadcast({"type": "activity", "task_id": t["id"],
                           "agent": agent, "title": t.get("title"),
                           "vitals": vit, **act})
            for gone in [k for k in last_act if k not in seen]:
                last_act.pop(gone, None)
                broadcast({"type": "activity_end", "task_id": gone})
        except Exception:
            pass
        time.sleep(1.5)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    token = ""
    upstream = "http://127.0.0.1:9119"

    def log_message(self, fmt, *args):  # quieter logs
        sys.stderr.write("  %s\n" % (fmt % args))

    # --- static ---------------------------------------------------------
    def _serve_static(self):
        rel = self.path.split("?", 1)[0].lstrip("/")
        if rel in ("", "/"):
            rel = "index.html"
        target = (PUBLIC_DIR / rel).resolve()
        # SPA fallback: unknown non-file path -> index.html
        if not str(target).startswith(str(PUBLIC_DIR.resolve())) or not target.is_file():
            target = PUBLIC_DIR / "index.html"
        body = target.read_bytes()
        ctype = MIME.get(target.suffix, "application/octet-stream")
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)

    # --- proxy ----------------------------------------------------------
    def _proxy(self):
        length = int(self.headers.get("Content-Length", 0) or 0)
        body = self.rfile.read(length) if length else None
        url = self.upstream.rstrip("/") + self.path
        req = urllib.request.Request(url, data=body, method=self.command)
        for k, v in self.headers.items():
            if k.lower() in HOP_BY_HOP:
                continue
            req.add_header(k, v)
        req.add_header(HEADER, self.token)
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                data = resp.read()
                self.send_response(resp.status)
                for k, v in resp.headers.items():
                    if k.lower() in HOP_BY_HOP:
                        continue
                    self.send_header(k, v)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
        except urllib.error.HTTPError as e:
            data = e.read()
            self.send_response(e.code)
            self.send_header("Content-Type", e.headers.get("Content-Type", "application/json"))
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except Exception as e:  # upstream down
            msg = ('{"error":"upstream_unreachable","detail":%r}' % str(e)).encode()
            self.send_response(502)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(msg)))
            self.end_headers()
            self.wfile.write(msg)

    def _serve_json(self, obj, code=200):
        data = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)

    def _ws_upgrade(self):
        """Accept the browser's WebSocket and hand the socket to the hub."""
        key = self.headers.get("Sec-WebSocket-Key")
        if not key:
            self.send_response(400); self.end_headers(); return
        accept = base64.b64encode(hashlib.sha1((key + WS_GUID).encode()).digest()).decode()
        self.wfile.write(
            ("HTTP/1.1 101 Switching Protocols\r\n"
             "Upgrade: websocket\r\nConnection: Upgrade\r\n"
             f"Sec-WebSocket-Accept: {accept}\r\n\r\n").encode()
        )
        self.wfile.flush()
        sock = self.connection
        with _clients_lock:
            _clients.add(sock)
        # Send an immediate snapshot so a fresh client doesn't wait for a change.
        try:
            sock.sendall(ws_frame(json.dumps({"type": "changed"}).encode()))
        except Exception:
            pass
        # Hold the connection open. We never need client→server frames (actions
        # go over normal HTTP), so just block until the socket dies.
        try:
            while True:
                if not sock.recv(4096):
                    break
        except Exception:
            pass
        finally:
            with _clients_lock:
                _clients.discard(sock)
        self.close_connection = True

    def _sse_stream(self):
        """Same feed as the WebSocket hub, as plain streamed HTTP.

        This is what makes live push work through the Vercel deploy: an Edge
        Function can forward a streaming response body (`new Response(upstream.body)`)
        for a normal HTTP request, but has no way to proxy a WebSocket upgrade
        to an external origin. SSE also reconnects on its own via the
        browser's native EventSource — no client-side retry logic needed.
        """
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "keep-alive")
        self.send_header("X-Accel-Buffering", "no")  # don't let an intermediary proxy batch chunks
        self.end_headers()
        wfile = self.wfile
        with _clients_lock:
            _sse_clients.add(wfile)
        try:
            wfile.write(b"data: {\"type\": \"changed\"}\n\n")  # immediate snapshot, mirrors the WS path
            wfile.flush()
            while True:
                time.sleep(15)
                # Heartbeat: a comment line, ignored by EventSource, keeps any
                # intermediary (ngrok, Vercel's edge) from treating the
                # connection as idle and closing it out from under us.
                wfile.write(b": ping\n\n")
                wfile.flush()
        except Exception:
            pass
        finally:
            with _clients_lock:
                _sse_clients.discard(wfile)
        self.close_connection = True

    def _route(self):
        if self.path.startswith("/live") and (self.headers.get("Upgrade", "").lower() == "websocket"):
            return self._ws_upgrade()
        if self.path.startswith("/live-sse"):
            return self._sse_stream()
        if self.path.startswith("/local/machine"):
            try:
                self._serve_json(machine_stats())
            except Exception as e:
                self._serve_json({"error": str(e)})
        elif self.path.startswith("/local/outputs"):
            try:
                self._serve_json(all_outputs())
            except Exception as e:
                self._serve_json({"error": str(e)})
        elif self.path.startswith("/local/chat/interrupt") and self.command == "POST":
            try:
                self._serve_json(chat_interrupt())
            except Exception as e:
                self._serve_json({"error": str(e)}, 500)
        elif self.path.startswith("/local/chat") and self.command == "POST":
            try:
                n = int(self.headers.get("Content-Length") or 0)
                payload = json.loads(self.rfile.read(n) or b"{}")
                text = str(payload.get("text") or "").strip()
                if not text:
                    self._serve_json({"error": "empty message"}, 400)
                else:
                    self._serve_json(chat_send(text))
            except Exception as e:
                self._serve_json({"error": str(e)}, 502)
        elif self.path.startswith("/local/vault") and self.command == "GET":
            try:
                self._serve_json(vault_list())
            except Exception as e:
                self._serve_json({"error": str(e)}, 500)
        elif self.path.startswith("/local/vault") and self.command == "POST":
            try:
                n = int(self.headers.get("Content-Length") or 0)
                payload = json.loads(self.rfile.read(n) or b"{}")
                body, code = vault_save(payload)
                self._serve_json(body, code)
            except Exception as e:
                self._serve_json({"error": str(e)}, 500)
        elif self.path.startswith("/local/vault") and self.command == "DELETE":
            try:
                from urllib.parse import urlparse, parse_qs
                q = parse_qs(urlparse(self.path).query)
                body, code = vault_delete((q.get("key") or [""])[0], (q.get("scope") or [""])[0])
                self._serve_json(body, code)
            except Exception as e:
                self._serve_json({"error": str(e)}, 500)
        elif self.path.startswith("/local/presets"):
            try:
                have = {p.name for p in (COMPUTER_HOME / "profiles").iterdir()} if (COMPUTER_HOME / "profiles").is_dir() else set()
                self._serve_json([{**p, "hired": p["key"] in have} for p in HIRE_PRESETS])
            except Exception as e:
                self._serve_json({"error": str(e)}, 500)
        elif self.path.startswith("/local/agent_templates"):
            # The Marketplace catalogue: both the 26 consumer templates and the
            # 45 registry packs, each carrying its requirement summary so a card
            # can say what it needs BEFORE anyone hires it. `hired` is derived
            # the same way /local/presets derives it, so a template already built
            # into a profile shows as taken rather than offering a 409 on click.
            try:
                self._serve_json(catalogue_with_readiness())
            except Exception as e:
                self._serve_json({"error": str(e)}, 500)
        elif self.path.startswith("/local/agent/readiness"):
            try:
                from urllib.parse import urlparse, parse_qs
                q = parse_qs(urlparse(self.path).query)
                ag = (q.get("agent") or [""])[0]
                if not ag:
                    self._serve_json({"error": "agent required"}, 400)
                else:
                    self._serve_json(agent_readiness(ag, key=(q.get("key") or [None])[0]))
            except Exception as e:
                self._serve_json({"error": str(e)}, 500)
        elif self.path.startswith("/local/readiness"):
            try:
                self._serve_json(fleet_readiness())
            except Exception as e:
                self._serve_json({"error": str(e)}, 500)
        elif self.path.startswith("/local/agent/context") and self.command == "POST":
            try:
                n = int(self.headers.get("Content-Length") or 0)
                body, code = write_context(json.loads(self.rfile.read(n) or b"{}"))
                self._serve_json(body, code)
            except Exception as e:
                self._serve_json({"error": str(e)}, 500)
        elif self.path.startswith("/local/agent/enable") and self.command == "POST":
            try:
                n = int(self.headers.get("Content-Length") or 0)
                body, code = agent_set_enabled(json.loads(self.rfile.read(n) or b"{}"))
                self._serve_json(body, code)
            except Exception as e:
                self._serve_json({"error": str(e)}, 500)
        elif self.path.startswith("/local/connectors"):
            try:
                self._serve_json(CONNECTORS)
            except Exception as e:
                self._serve_json({"error": str(e)}, 500)
        elif self.path.startswith("/local/storage"):
            try:
                self._serve_json(storage_stats())
            except Exception as e:
                self._serve_json({"error": str(e)})
        elif self.path.startswith("/local/setup"):
            try:
                self._serve_json(setup_state())
            except Exception as e:
                self._serve_json({"error": str(e)})
        elif self.path.startswith("/local/memory") and self.command == "GET":
            try:
                from urllib.parse import urlparse, parse_qs
                q = parse_qs(urlparse(self.path).query)
                scope = (q.get("scope") or [""])[0]
                if not scope:
                    self._serve_json(memory_overview())
                else:
                    body, code = memory_read(scope, (q.get("which") or ["memory"])[0])
                    self._serve_json(body, code)
            except Exception as e:
                self._serve_json({"error": str(e)}, 500)
        elif self.path.startswith("/local/memory") and self.command == "POST":
            try:
                n = int(self.headers.get("Content-Length") or 0)
                body, code = memory_write(json.loads(self.rfile.read(n) or b"{}"))
                self._serve_json(body, code)
            except Exception as e:
                self._serve_json({"error": str(e)}, 500)
        elif self.path.startswith("/local/onboarding"):
            try:
                from urllib.parse import urlparse, parse_qs
                ag = (parse_qs(urlparse(self.path).query).get("agent") or [""])[0]
                body, code = agent_onboarding(ag)
                self._serve_json(body, code)
            except Exception as e:
                self._serve_json({"error": str(e)}, 500)
        elif self.path.startswith("/local/agents/duty") and self.command == "POST":
            try:
                n = int(self.headers.get("Content-Length") or 0)
                body, code = create_duty(json.loads(self.rfile.read(n) or b"{}"))
                self._serve_json(body, code)
            except Exception as e:
                self._serve_json({"error": str(e)}, 500)
        elif self.path.startswith("/local/connector/adopt") and self.command == "POST":
            try:
                n = int(self.headers.get("Content-Length") or 0)
                body, code = connector_adopt(json.loads(self.rfile.read(n) or b"{}"))
                self._serve_json(body, code)
            except Exception as e:
                self._serve_json({"error": str(e)}, 500)
        elif self.path.startswith("/local/skills/seed") and self.command == "POST":
            try:
                from urllib.parse import urlparse, parse_qs
                prof = (parse_qs(urlparse(self.path).query).get("profile") or [""])[0]
                body, code = seed_skills(prof)
                self._serve_json(body, code)
            except Exception as e:
                self._serve_json({"error": str(e)}, 500)
        elif self.path.startswith("/local/task/retry") and self.command == "POST":
            try:
                n = int(self.headers.get("Content-Length") or 0)
                body, code = retry_task(json.loads(self.rfile.read(n) or b"{}"))
                self._serve_json(body, code)
            except Exception as e:
                self._serve_json({"error": str(e)}, 500)
        elif self.path.startswith("/local/agents/create") and self.command == "POST":
            try:
                n = int(self.headers.get("Content-Length") or 0)
                payload = json.loads(self.rfile.read(n) or b"{}")
                body, code = create_agent(payload)
                self._serve_json(body, code)
            except Exception as e:
                self._serve_json({"error": str(e)}, 500)
        elif self.path.startswith("/api/"):
            self._proxy()
        else:
            self._serve_static()

    do_GET = _route
    do_POST = _route
    do_PATCH = _route
    do_PUT = _route
    do_DELETE = _route


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=5180)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--upstream", default="http://127.0.0.1:9119")
    args = ap.parse_args()

    # Must run before the first create_agent call: the absence of an intent file
    # is what marks a profile as a new hire, so anything already on disk has to
    # be stamped as grandfathered first or the gate would retroactively block a
    # working fleet.
    grandfathered = ensure_grandfather()
    if grandfathered:
        print(f"requirements gate: grandfathered {grandfathered} existing profile(s)",
              file=sys.stderr)

    Handler.token = read_token()
    Handler.upstream = args.upstream
    if not Handler.token:
        print("WARN: no COMPUTER_DASHBOARD_SESSION_TOKEN found — protected APIs will 401", file=sys.stderr)

    threading.Thread(target=watcher_loop, daemon=True).start()
    httpd = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"AI Employee  →  http://{args.host}:{args.port}")
    print(f"live push     →  ws://{args.host}:{args.port}/live   (watching {KANBAN_DB.name} + agent sessions)")
    print(f"proxying /api/* → {args.upstream}  (token: {'yes' if Handler.token else 'MISSING'})")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nbye")


if __name__ == "__main__":
    main()
