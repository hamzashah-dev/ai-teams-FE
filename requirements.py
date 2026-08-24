"""Agent requirement contract and readiness engine.

The problem this solves: an agent can be created, look finished, and be
completely unable to do its job. `committee-agent` is the honest example — it
needs an openInvest MCP server plus five environment variables, and nothing in
the product ever said so. It would be created, sit on the board, accept a task
and fail at step one.

So requirements become a *contract* rather than prose in an INSTALL.md:

  - Declared in one machine-readable shape, normalised from BOTH catalogues
    (`agent_templates.json`'s 26 consumer templates and `agent-profiles/
    agents.json`'s 45 packs), so one UI can render either.
  - Resolvable BEFORE the agent exists on disk, so the user sees what an agent
    will demand while deciding whether to hire it — not after.
  - Evaluated against real files, never guessed, and never against a redacted
    API response.

Everything here is pure: callers pass in the env dicts and config they read.
That keeps the engine testable and keeps file layout knowledge in proxy_server.
"""

from __future__ import annotations

import os
import re
import shutil

# ---------------------------------------------------------------- kinds
# `kind` decides how a requirement is satisfied, how it is rendered, and
# whether its value may ever be echoed back to the browser.
SECRET = "secret"        # a credential. Write-only; only ever read back as a hint.
CONFIG = "config"        # a path, mode or model id. Not sensitive, safe to show.
CONNECTOR = "connector"  # an account (Gmail, Slack) satisfied via CONNECTOR_DEFS.
MCP = "mcp"              # an MCP server that must be declared and resolvable.
HOST = "host"            # a binary that must exist on PATH (uvx, npx, docker).
PLATFORM = "platform"    # model access. Ours to supply, never the user's.

VISIBLE_KINDS = (CONFIG,)  # kinds whose current value may be sent to the FE

# Model/inference credentials are supplied by the platform in the root `.env`,
# so they must never appear as something the user has to go and get. Asking a
# founder for an LLM key to hire an employee is the developer-tool framing this
# product is trying to leave behind.
#
# The list is explicit rather than a pattern, because a pattern would catch the
# service credentials that genuinely ARE the user's job: STRIPE_API_KEY,
# ZENDESK_API_TOKEN and NOTION_API_KEY all look identical to a regex.
_MODEL_PROVIDERS = (
    "OPENROUTER", "ANTHROPIC", "OPENAI", "DEEPSEEK", "GEMINI", "GOOGLE_AI",
    "GROQ", "MISTRAL", "XAI", "TOGETHER", "FIREWORKS", "MOONSHOT", "KIMI",
    "ZHIPU", "GLM", "QWEN", "DASHSCOPE", "MINIMAX", "CEREBRAS", "PERPLEXITY",
)
PLATFORM_PROVIDED = (
    {f"{p}_API_KEY" for p in _MODEL_PROVIDERS}
    | {f"{p}_BASE_URL" for p in _MODEL_PROVIDERS}
    | {"LLM_API_KEY", "LLM_BASE_URL", "LLM_MODEL", "LLM_PROVIDER", "LLM_API_BASE"}
)


def is_platform_provided(name: str) -> bool:
    """True for model access the platform supplies. `LLM_*` is generic by
    design — openInvest and several packs use it as the provider-agnostic
    inference trio — so the whole prefix belongs to us, not the user."""
    up = str(name or "").upper()
    return up in PLATFORM_PROVIDED or up.startswith("LLM_")


# ── Who provides it ─────────────────────────────────────────────────────────
# The axis that actually decides what a user sees. Sensitivity only decides
# whether a value is masked; it does not decide whose job the value is.
#
# We ship ready-made agents, so a founder should only ever be asked for things
# that require an external account. A filesystem path, a state directory, a
# region flag or a debug toggle is ours to set before the agent is ever offered.
# Auditing the 48 packs found 108 declared variables of which only 34 are
# genuinely external — the rest were being demanded from the user.
BY_USER = "user"          # an external account. The only thing we ever ask for.
BY_US = "auto"            # a path/dir/mode we provision. Never shown as a task.
BY_PLATFORM = "platform"  # model access.

# Names that are a location on this machine, not a credential.
_PATHISH_SUFFIXES = ("_HOME", "_DIR", "_PATH", "_ROOT", "_VAULT", "_BIN",
                     "_RUNTIME", "_STATE_DIR", "_CONFIG_DIR")
# Names that select behaviour rather than identify an account.
_SETTINGISH_SUFFIXES = ("_MODE", "_ENABLED", "_REGION", "_ENV", "_LOCALE",
                        "_TIMEZONE", "_PROFILE", "_BACKEND", "_CHAIN",
                        "_TIMEOUT", "_LIFETIME_SECONDS", "_MAX_AGE_SECONDS",
                        "_SOURCE_ORDER", "_ACTIVITY", "_SITE", "_DEVICE")

# The packs state optionality in prose, and they are the best signal there is —
# better than any name heuristic, because the pack author read the upstream
# source. `from_registry` ignored it, which is why the engine asked for
# TWELVE_DATA_KEY ("OPTIONAL and unset by design") and 43 others like it.
_PROSE_OPTIONAL = re.compile(
    r"\bOPTIONAL\b|\bunset by design\b|\bworks without\b|\bnot required\b"
    r"|\bonly needed\b|\bonly if\b|\bonly for\b|\bdefaults? to\b|\bleave unset\b",
    re.I)
_PROSE_REQUIRED = re.compile(r"\bREQUIRED\b", re.I)
_PROSE_NOT_CRED = re.compile(r"\bnot a credential\b|\bnot a secret\b", re.I)
# Prose that means a human has to install something before a path means anything.
_PROSE_INSTALL = re.compile(
    r"\bgit checkout\b|\bclone\b|\.venv\b|\bpip install\b|\bnpm install\b"
    r"|\bmust be materialised\b|\bmust contain\b|\bbuilt with\b|\bcargo build\b",
    re.I)


# Prose that says "this is one of several interchangeable providers". Without
# this, web-research-agent demands eight search API keys — Serper, You, Linkup,
# Tavily, Exa, Brave, Firecrawl and a self-hosted SearXNG — when its own hints
# say "one of the recommended trio" and "alternative extraction provider if you
# would rather not use Linkup". One is enough; asking for eight is a wall.
_PROSE_ALTERNATIVE = re.compile(
    r"\bone of the\b|\b(?:second|third|fourth) of the\b|\balternative\b"
    r"|\bwould rather not\b|\binstead of\b|\bkey-free\b|\banother routing\b"
    r"|\badds a second\b", re.I)
CHOICE = "choice"  # a synthetic requirement: any one member satisfies it
CONTEXT = "context"  # a business fact, asked as a plain question, not a credential


def is_alternative(hint) -> bool:
    return bool(_PROSE_ALTERNATIVE.search(str(hint or "")))


def apply_groups(reqs, label=None):
    """Collapse interchangeable providers into one requirement.

    Members stay in the list so the user can pick which one to connect, but they
    become optional individually and a single synthetic `choice` row carries the
    requirement. That row is what the gate counts, so "connect a search provider"
    is one task instead of eight.
    """
    members = [r for r in reqs if r.get("group")]
    if len(members) < 2:
        for r in members:
            r.pop("group", None)
        return reqs
    gid = members[0]["group"]
    if len(members) >= 3:
        for r in reqs:
            if (r.get("provider") == BY_USER and not r.get("group")
                    and r["kind"] in (SECRET, CONFIG) and r["id"].endswith(
                        ("_API_KEY", "_KEY", "_TOKEN", "_INSTANCE_URL"))):
                r["group"] = gid
        members = [r for r in reqs if r.get("group")]
    names = [m["id"] for m in members]
    for m in members:
        m["required"] = False
        m["in_group"] = gid
        m.pop("group", None)
    synthetic = _req(
        gid, CHOICE, provider=BY_USER, sensitive=False, required=True,
        label=label or "Any one of these providers",
        hint="Connect whichever one you already use — one is enough. "
             + ", ".join(names),
    )
    synthetic["members"] = names
    return [synthetic] + reqs


def from_context(fields) -> list:
    """Requirements for business context an agent cannot work without.

    Some agents need nothing secret and still cannot start. SEO Agent's whole
    free path runs on web search with zero API keys, but it cannot cluster
    keywords without knowing the site and roughly what the business sells. That
    is a question, not a credential, and modelling it as one keeps the honest
    answer — "this agent needs no keys, just tell it about your business" —
    representable instead of hidden behind an empty requirement list.
    """
    out = []
    for f in (fields or []):
        out.append(_req(
            f["id"], CONTEXT, provider=BY_USER, sensitive=False,
            required=bool(f.get("required", True)),
            label=f.get("label") or f["id"],
            hint=f.get("question") or "",
        ))
        out[-1]["placeholder"] = f.get("placeholder") or ""
        out[-1]["memory_line"] = f.get("memory_line") or ""
    return out


def is_pathish(name, hint="") -> bool:
    up = str(name or "").upper()
    if any(up.endswith(s) for s in _PATHISH_SUFFIXES):
        return True
    return bool(re.search(r"\babsolute path\b|\bdirectory\b", str(hint or ""), re.I))


# Prose saying the tool builds itself when the variable is absent. That is a
# working default, not a gap: weather-agent's RADAR_RENDER_PATH says "leave unset
# and the plugin compiles it into ~/.computer/weather/bin on the first use", so
# flagging it as an install we owe was over-reporting.
_PROSE_SELF_BUILD = re.compile(
    r"\bleave unset\b|\bskip the first-use\b|\bcompiles it\b|\btriggers a first-use\b",
    re.I)


def needs_install(hint) -> bool:
    h = str(hint or "")
    if _PROSE_SELF_BUILD.search(h):
        return False
    return bool(_PROSE_INSTALL.search(h))


def classify_provider(name, hint=""):
    """(provider, required, sensitive) for one declared variable.

    Prose wins over the name, because the pack author verified it against the
    upstream source and a suffix heuristic is only a guess. An explicit REQUIRED
    still cannot make something the user's job if it is plainly a local path —
    `WASL_HOME` is marked "REQUIRED, and not a credential… absolute path to the
    wasl git checkout", which is our install step, not a question for a founder.
    """
    up = str(name or "").upper()
    hint = str(hint or "")
    if is_platform_provided(up):
        return BY_PLATFORM, False, True
    if is_diagnostic(up):
        return BY_US, False, False

    optional = bool(_PROSE_OPTIONAL.search(hint))
    explicit_required = bool(_PROSE_REQUIRED.search(hint))

    if is_pathish(up, hint) or any(up.endswith(s) for s in _SETTINGISH_SUFFIXES):
        # Ours to set. Required only in the sense that WE must set it, which is
        # tracked separately from anything the user is asked to do.
        return BY_US, (explicit_required or not optional), False
    if _PROSE_NOT_CRED.search(hint):
        return BY_US, (explicit_required or not optional), False

    sensitive = any(w in up for w in _SECRET_WORDS)
    return BY_USER, (explicit_required or not optional), sensitive

# Suffixes that mark a variable as configuration rather than a credential.
# Mirrors proxy_server._NON_SECRET_SUFFIXES, extended with the shapes the
# registry packs actually use (INVEST_HOME, OBSIDIAN_VAULT, LLM_MODEL).
_CONFIG_SUFFIXES = (
    "_PREFIX", "_MODE", "_DEBUG", "_ENABLED", "_TIMEOUT", "_LIFETIME_SECONDS",
    "_STEALTH", "_PROXIES", "_BUCKET", "_BASE_URL", "_ENDPOINT_URL",
    "_HOME", "_VAULT", "_MODEL", "_PATH", "_DIR", "_URL", "_REGION",
    "_ADDRESS", "_USERNAME", "_USER", "_EMAIL", "_CHANNEL", "_ID",
    "_ROOT", "_ENV", "_PROFILE", "_RUNTIME", "_LOCALE", "_TIMEZONE",
)
_SECRET_WORDS = ("KEY", "TOKEN", "SECRET", "PASSWORD", "PASS", "CREDENTIAL", "AUTH")

# Diagnostic toggles. A pack may list one among its variables, but a debug flag
# is never a prerequisite for doing the job, and making the user fill in
# SOURCEVAULT_CODE_TOOLS_DEBUG before their agent will accept work would be an
# absurd gate. These stay visible and stay optional.
_DIAGNOSTIC_SUFFIXES = ("_DEBUG", "_VERBOSE", "_LOG_LEVEL", "_TELEMETRY",
                        "_TRACE", "_DRY_RUN")
_DIAGNOSTIC_NAMES = {"NO_TELEMETRY", "DEBUG", "VERBOSE", "DO_NOT_TRACK"}


def is_diagnostic(name: str) -> bool:
    up = str(name or "").upper()
    return up in _DIAGNOSTIC_NAMES or any(up.endswith(s) for s in _DIAGNOSTIC_SUFFIXES)


def classify_env(name: str) -> str:
    """SECRET or CONFIG for an environment variable name.

    Suffix wins over keyword: GOOGLE_OAUTH_CLIENT_ID is an identifier, not a
    secret, and LLM_BASE_URL is a URL even though neither contains a secret
    word. Anything with no signal at all is treated as a SECRET — the safe
    default, because mislabelling a credential as CONFIG would print it.
    """
    up = str(name or "").upper()
    if is_platform_provided(up):
        return PLATFORM
    if any(up.endswith(s) for s in _CONFIG_SUFFIXES):
        return CONFIG
    if any(w in up for w in _SECRET_WORDS):
        return SECRET
    return SECRET


# A hint that describes its own variable as skippable. The 26 consumer
# templates encode optionality in English only ("Only needed to post; drafting
# works without it"), so it has to be read out of the prose — but every
# requirement inferred this way is flagged `required_inferred` so the UI can
# say it was guessed, and an explicit `"required": false` always wins.
_OPTIONAL_PAT = re.compile(
    r"\bonly (?:needed|if|for|to)\b|\bworks without\b|\bif you (?:keep|have|want)\b"
    r"|\boptional\b|\bnot required\b",
    re.I,
)


def _hint_says_optional(hint: str) -> bool:
    return bool(_OPTIONAL_PAT.search(str(hint or "")))


def _req(rid, kind, *, required=True, label=None, hint="", scope="agent",
         default=None, required_inferred=False, server=None, probe=None,
         provider=None, sensitive=None, install=False, derived=False):
    if kind == PLATFORM:
        # Never a gate, whatever the catalogue claims, and never agent-scoped:
        # one key in the root .env serves the whole fleet.
        required, scope, provider = False, "global", BY_PLATFORM
    elif kind in (SECRET, CONFIG) and is_diagnostic(rid):
        required = False
    if provider is None:
        provider = {CONNECTOR: BY_USER, MCP: BY_US, HOST: BY_US}.get(kind, BY_USER)
    if sensitive is None:
        sensitive = kind == SECRET
    return {
        "id": rid,
        "kind": kind,
        # Whose job this is. `user` is the only value that may ever produce a
        # question for the person hiring the agent.
        "provider": provider,
        "sensitive": bool(sensitive),
        # True when a path only means something after a human has cloned or built
        # something — the path alone does not make the agent work.
        "install": bool(install),
        # True when this came from a config file rather than an authored pack —
        # a weaker source, and dedupe treats it as such.
        "derived": bool(derived),
        "required": bool(required),
        "required_inferred": bool(required_inferred),
        "label": label or rid,
        "hint": str(hint or ""),
        "scope": scope,          # "agent" (per-profile .env) or "global" (root .env)
        "default": default,
        "server": server,        # for MCP: which server needs it
        "probe": probe,          # for MCP/HOST: how to prove it really works
    }


# ------------------------------------------------------- normalisation
def from_template(tpl: dict, connector_defs: dict) -> list:
    """Requirements for one `agent_templates.json` entry (consumer catalogue)."""
    out = []
    for spec in (tpl.get("env") or []):
        name = str(spec.get("name", "")).strip()
        if not name:
            continue
        hint = spec.get("hint") or ""
        explicit = spec.get("required")
        provider, req, sensitive = classify_provider(name, hint)
        inferred = explicit is None and _hint_says_optional(hint)
        out.append(_req(
            name, classify_env(name), provider=provider, sensitive=sensitive,
            required=(bool(explicit) if explicit is not None else (req and not inferred)),
            hint=hint, required_inferred=inferred, install=needs_install(hint),
        ))
    for c in (tpl.get("connectors") or []):
        spec = connector_defs.get(c)
        if spec is None:
            # Declared on the card but nothing wires it. Surfacing it as an
            # unmet requirement would block on something the user cannot fix,
            # so it is recorded as satisfied-by-nature and flagged elsewhere.
            continue
        out.append(_req(c, CONNECTOR, label=spec.get("label") or c,
                        required=bool(spec.get("creds")),
                        hint=", ".join(spec.get("creds") or []) or
                             "Scoped to this agent's own workspace folder"))
    return out


def from_registry(entry: dict, pack: dict | None = None) -> list:
    """Requirements for one `agents.json` pack entry (the 45-pack registry).

    `pack` is the matching `agent-profiles/<key>/profile.json`, and it is worth
    reading: the registry flattens each variable to a bare name, while the pack
    carries the long hint that actually tells the user what to put there
    ("Set to 1. Guest/advisory mode: ... Required for any shared or marketplace
    deployment."). That prose is the whole point of showing requirements before
    hiring, so the pack wins wherever it has something to say.

    `classify_env` overrides the registry's secret/config split rather than
    trusting it. The split is hand-maintained and wrong in both directions —
    `committee-agent` files LLM_MODEL under `secrets_needed`, and a model id is
    not a credential; masking it would make the field impossible to fill in.
    """
    out = []
    pack = pack or {}
    creds = entry.get("credentials") or {}
    hints, which_server = {}, {}
    for e in (pack.get("env") or []):
        if isinstance(e, dict) and e.get("name"):
            hints[e["name"]] = e.get("hint", "")
    # Which server each variable belongs to, so the UI can group a wall of
    # variables under the one integration that needs them.
    for sv in (pack.get("mcp") or []):
        for var in (sv.get("env") or {}):
            which_server.setdefault(var, sv.get("name"))

    names = (list(creds.get("secrets_needed") or [])
             + list(creds.get("local_config") or [])
             # Already present on this machine, but still part of what the agent
             # depends on: listed so it renders as satisfied rather than vanishing.
             + list(creds.get("satisfied_on_host") or []))
    for name in names:
        hint = hints.get(name, "")
        provider, req, sensitive = classify_provider(name, hint)
        r = _req(name, classify_env(name), hint=hint,
                 provider=provider, sensitive=sensitive, required=req,
                 install=needs_install(hint),
                 server=which_server.get(name))
        if provider == BY_USER and is_alternative(hint):
            r["group"] = "any-provider"
        out.append(r)

    surface = re.sub(r"^(the|a|an)\s+", "",
                     (entry.get("surface") or "").strip().lower())
    out = apply_groups(out, label=f"A {surface} provider" if surface else None)

    for sv in (entry.get("mcp_servers") or []):
        sname = sv.get("name")
        if not sname:
            continue
        out.append(_req(sname, MCP, label=f"{sname} MCP server",
                        hint="Must be declared for this agent and resolve its variables",
                        server=sname))
        endpoint = str(sv.get("endpoint") or "").strip()
        if endpoint and sv.get("transport", "stdio") == "stdio" and "/" not in endpoint:
            out.append(_req(endpoint, HOST, label=f"`{endpoint}` on PATH",
                            hint=f"Runs the {sname} MCP server", server=sname))
    return dedupe(out)


def from_profile_config(cfg_doc: dict) -> list:
    """Requirements a live profile declares about itself, read from config.yaml.

    Needed because roughly a third of the profiles on disk were hand-written and
    appear in neither catalogue. Their `mcp_servers` blocks are still the truth
    about what they depend on, and a block whose `env` holds an unresolvable
    `${VAR}` is a real, invisible break — the server starts and then cannot
    authenticate. Deriving requirements from the profile's own config is the
    only way those agents get checked at all.
    """
    out = []
    for name, sv in ((cfg_doc or {}).get("mcp_servers") or {}).items():
        if isinstance(sv, dict) and sv.get("enabled") is False:
            continue
        out.append(_req(name, MCP, label=f"{name} MCP server",
                        hint="Declared by this agent's own config.yaml", server=name))
        for var, raw in ((sv or {}).get("env") or {}).items():
            # A literal value is already supplied. `ENABLED_MODULES:
            # SERP,KEYWORDS_DATA,...` is a static config string sitting in the
            # config file, and deriving a requirement from it asked the user for
            # a value they were already looking at.
            if not _ENV_REF.match(str(raw or "").strip()):
                continue
            provider, _req_flag, sensitive = classify_provider(var)
            # `derived=True` marks this as a mechanical inference from a config
            # file, with no prose behind it. The catalogue's own entry for the
            # same variable wins on requiredness — a config block cannot tell
            # that TWELVE_DATA_KEY is "OPTIONAL and unset by design", and reading
            # it as required is what made the engine demand a key the pack
            # explicitly says to leave unset.
            out.append(_req(var, classify_env(var), server=name,
                            provider=provider, sensitive=sensitive, derived=True,
                            hint=f"Read by the {name} MCP server"))
    return dedupe(out)


def dedupe(reqs: list) -> list:
    """One entry per id. The strictest wins, so an id that is required
    anywhere stays required, and a declared value beats an inferred one."""
    by_id = {}
    for r in reqs:
        cur = by_id.get(r["id"])
        if cur is None:
            by_id[r["id"]] = dict(r)
            continue
        # Strictest wins, EXCEPT that an authored entry outranks a derived one:
        # the pack author read the upstream source, a config block did not.
        if r["required"] and not cur["required"] and not (r.get("derived") and not cur.get("derived")):
            cur.update(required=True, required_inferred=r["required_inferred"])
        if cur.get("derived") and not r.get("derived"):
            cur["derived"] = False
            cur["required"] = r["required"]
        if not r["required_inferred"]:
            cur["required_inferred"] = False
        for f in ("hint", "server", "default", "provider"):
            if r.get(f) and not cur.get(f):
                cur[f] = r[f]
        # Sensitivity and install-needed are sticky: if any source says a value
        # must be masked, or that a human has to build something first, that
        # holds for the merged entry.
        cur["sensitive"] = cur.get("sensitive") or r.get("sensitive")
        cur["install"] = cur.get("install") or r.get("install")
    return list(by_id.values())


# ---------------------------------------------------------- evaluation
_ENV_REF = re.compile(r"^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$")


def resolve_ref(val, *lookups) -> str:
    """`${VAR}` is a reference, not a value. Resolve it or call it absent.

    This is the bug that made the dashboard report "Slack · Connected" for a
    profile whose MCP block said `SLACK_BOT_TOKEN: ${SLACK_BOT_TOKEN}` while no
    such variable existed anywhere.
    """
    v = str(val or "").strip()
    m = _ENV_REF.match(v)
    if not m:
        return v
    for src in lookups:
        got = (src or {}).get(m.group(1))
        if got:
            return str(got)
    return ""


def evaluate(reqs, *, agent_env=None, root_env=None, mcp_servers=None,
             inline_env=None, connector_defs=None, on_disk=True, plugins=None,
             context=None):
    """Decide, per requirement, whether it is actually satisfied.

    `root_env` counts. Gateway-spawned workers inherit the parent process
    environment — that is how profiles with an effectively empty `.env` still
    reached OPENROUTER_API_KEY — so a key present only at the machine root is
    genuinely usable by the agent. Ignoring it would falsely block ~14 of the
    existing profiles.

    `on_disk=False` evaluates a candidate that has no profile yet: only the
    root env can possibly be satisfied, and MCP/HOST are reported as pending
    rather than failed, since creation is what would write them.
    """
    agent_env = agent_env or {}
    root_env = root_env or {}
    inline_env = inline_env or {}
    connector_defs = connector_defs or {}
    declared = {s.get("name") for s in (mcp_servers or []) if isinstance(s, dict)}

    out = []
    for r in reqs:
        row = dict(r)
        kind = r["kind"]
        satisfied, where, detail = False, None, None

        if kind == CONTEXT:
            val = (context or {}).get(r["id"])
            satisfied = bool(val)
            if satisfied:
                row["value"] = val
        elif kind in (SECRET, CONFIG, PLATFORM):
            if agent_env.get(r["id"]):
                satisfied, where = True, "agent"
            elif root_env.get(r["id"]):
                satisfied, where = True, "global"
            # A path that is merely *present* proves nothing. `.env` files are
            # read without a shell, so a `~` is never expanded — an agent given
            # `INVEST_HOME=~/openInvest` silently works against a directory
            # literally named "~". Resolve it and require that it exist, or the
            # gate reports ready for an agent that cannot start.
            if satisfied and is_pathish(r["id"], r.get("hint", "")):
                raw = str(agent_env.get(r["id"]) or root_env.get(r["id"]))
                expanded = os.path.expanduser(os.path.expandvars(raw))
                exists = os.path.isdir(expanded) or os.path.isfile(expanded)
                row["detail"] = {"raw": raw, "expanded": expanded, "exists": exists,
                                 "unexpanded_home": raw.startswith("~")}
                if not exists or raw.startswith("~"):
                    satisfied = False
            if satisfied and kind in VISIBLE_KINDS:
                row["value"] = agent_env.get(r["id"]) or root_env.get(r["id"])
            elif satisfied:
                v = str(agent_env.get(r["id"]) or root_env.get(r["id"]))
                row["hint_tail"] = v[-4:] if len(v) >= 4 else "••"

        elif kind == CONNECTOR:
            spec = connector_defs.get(r["id"]) or {}
            creds = spec.get("creds") or []
            sv_env = {k: rv for k, v in (inline_env.get(r["id"]) or {}).items()
                      if (rv := resolve_ref(v, agent_env, root_env))}
            missing = [c for c in creds
                       if not (agent_env.get(c) or root_env.get(c) or sv_env.get(c))]
            satisfied = not missing
            detail = {"creds": creds, "missing": missing}
            if not creds:
                satisfied, detail = True, {"creds": [], "missing": [],
                                           "note": "no credentials needed"}

        elif kind == MCP:
            if not on_disk:
                satisfied, detail = False, {"pending_create": True}
            else:
                # A capability can arrive as a native plugin instead of an MCP
                # server. Spotify is the case in point: this fork ships it as a
                # backend plugin with 7 tools and PKCE OAuth, so the pack's MCP
                # block was both broken and the wrong mechanism. Counting only
                # MCP servers reported the working plugin as a missing server.
                if r["id"] in (plugins or ()):
                    satisfied, detail = True, {"native_plugin": True}
                elif r["id"] not in declared:
                    detail = {"declared": False}
                else:
                    missing_vars = [k for k, v in (inline_env.get(r["id"]) or {}).items()
                                    if not resolve_ref(v, agent_env, root_env)]
                    # A model key the platform owes this server is not something
                    # the user is waiting on. Listing it here contradicted the
                    # "we provide this" label three rows below and made the
                    # server look blocked on the user when it was not.
                    plat = [k for k in missing_vars if is_platform_provided(k)]
                    rest = [k for k in missing_vars if not is_platform_provided(k)]
                    # Whose fault the server can't start. A declared server whose
                    # only gap is a user credential is NOT something we owe —
                    # listing it as ours double-counted the user's missing key as
                    # a second, phantom provisioning task.
                    from_user = [k for k in rest
                                 if classify_provider(k)[0] == BY_USER]
                    from_us = [k for k in rest if k not in from_user]
                    satisfied = not rest
                    detail = {"declared": True, "unresolved": rest,
                              "unresolved_platform": plat,
                              "blame": "us" if from_us else ("user" if from_user else None)}

        elif kind == HOST:
            path = shutil.which(r["id"])
            satisfied = bool(path)
            detail = {"path": path}

        if kind == CHOICE:
            hit = [m for m in (r.get("members") or [])
                   if agent_env.get(m) or root_env.get(m)]
            satisfied = bool(hit)
            detail = {"members": r.get("members") or [], "connected": hit}
        row["satisfied"] = bool(satisfied)
        row["where"] = where
        # A path check above already wrote a richer detail; don't clobber it.
        if detail is not None or "detail" not in row:
            row["detail"] = detail
        out.append(row)
    return out


# ------------------------------------------------------- state machine
NEEDS_SETUP = "needs_setup"  # created but gated: required things are missing
DEGRADED = "degraded"        # missing things, but grandfathered so it still runs
READY = "ready"              # everything required is satisfied
PAUSED = "paused"            # switched off by the user
CANDIDATE = "candidate"      # not hired yet

STATE_LABELS = {
    NEEDS_SETUP: "Needs setup",
    DEGRADED: "Missing credentials",
    READY: "Ready",
    PAUSED: "Paused",
    CANDIDATE: "Not hired",
}


def unmet_user(evaluated):
    """What the person hiring the agent still has to supply. Nothing else."""
    return [r for r in evaluated
            if r["required"] and not r["satisfied"] and r.get("provider") == BY_USER]


def unmet_ours(evaluated):
    """What WE still owe the agent — unprovisioned paths, missing MCP servers,
    absent binaries. This is a shipping defect, never a user-facing task."""
    out = []
    for r in evaluated:
        if r["satisfied"] or r.get("provider") not in (BY_US, None):
            continue
        # `install` counts even when the pack documents a default: openInvest
        # defaults INVEST_HOME to the operator's real portfolio ledger, so
        # "it has a default" is not the same as "it is fine unset".
        if not (r["required"] or r.get("install")):
            continue
        # A wired server waiting only on the user's own credential is the user's
        # gap, already reported once. Don't bill it to us as well.
        if r["kind"] == MCP and (r.get("detail") or {}).get("blame") == "user":
            continue
        out.append(r)
    return out


def compute_state(evaluated, intent=None, *, on_disk=True):
    """Derive the agent's state. Only NEEDS_SETUP actually blocks work.

    The gate keys on what the USER owes. An agent missing only things we were
    supposed to provision is broken on our side, and telling the founder to go
    and set `WASL_HOME` would be leaking our build process into their product.
    Those gaps surface through `provisioning` on the operator surfaces instead.

    DEGRADED is the grandfather case: an agent that predates this contract keeps
    running and merely warns, because retroactively gating a working fleet would
    break agents that have been doing their jobs for weeks.
    """
    intent = intent or {}
    unmet = unmet_user(evaluated)
    if not on_disk:
        return CANDIDATE, unmet
    if intent.get("enabled") is False:
        return PAUSED, unmet
    if unmet:
        return (DEGRADED if intent.get("grandfathered") else NEEDS_SETUP), unmet
    return READY, unmet


def blocks_work(state) -> bool:
    """The single authority on whether an agent may be given work."""
    return state in (NEEDS_SETUP, PAUSED)


def summarise(evaluated, state, unmet):
    """The compact shape the FE renders on a card."""
    # The user-facing counts describe only the user's own work. Counting our
    # provisioning in "2 of 7" would tell a founder they had five things to do
    # when they had none.
    mine = [r for r in evaluated if r["required"] and r.get("provider") == BY_USER]
    platform = [r for r in evaluated if r["kind"] == PLATFORM]
    ours = unmet_ours(evaluated)
    return {
        "state": state,
        "state_label": STATE_LABELS.get(state, state),
        "blocked": blocks_work(state),
        "required_total": len(mine),
        "required_met": len([r for r in mine if r["satisfied"]]),
        "missing": [{"id": r["id"], "kind": r["kind"], "label": r["label"]} for r in unmet],
        "optional_total": len([r for r in evaluated if not r["required"]
                               and r["kind"] != PLATFORM
                               and r.get("provider") == BY_USER]),
        # Model access the platform owes this agent. Never blocks the user, but
        # an operator needs to see it: if our key is absent from the root .env,
        # the agent is ready by every user-facing measure and still cannot think.
        "platform_missing": [r["id"] for r in platform if not r["satisfied"]],
        # Our side of the contract. Anything here means the agent should not have
        # shipped in this state; `install` marks the ones a path alone won't fix.
        "provisioning": [{"id": r["id"], "kind": r["kind"], "install": r.get("install", False)}
                         for r in ours],
    }
