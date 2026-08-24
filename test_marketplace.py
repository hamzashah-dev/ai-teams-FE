"""Smoke test for the AI Agents Marketplace creation path.

Builds a template into a real profile under a TEMP COMPUTER_HOME — never the
user's own — and asserts that every claim in the creation receipt corresponds to
something actually on disk.

The interesting assertion is the connector one. gmail is labelled `wired` in
connectors.json, but it only gets an MCP block when the shared connector script
exists. This temp home has no such script, so gmail MUST come back as pending:
a connector that is asked for and not written has to be recorded, never silently
dropped, or a card promises a capability the agent does not have.

Run: python3 test_marketplace.py     (exit 1 on any failure)
"""
import json, os, sys, tempfile
from pathlib import Path

tmp = Path(tempfile.mkdtemp(prefix="aiemp-smoke-"))
(tmp / "profiles").mkdir()
(tmp / "skills" / "demo").mkdir(parents=True)
(tmp / "skills" / "demo" / "SKILL.md").write_text("---\nname: demo\n---\n")
(tmp / ".env").write_text("OPENROUTER_API_KEY=sk-test-not-real\n")
(tmp / "config.yaml").write_text("model:\n  default: some/expensive-model\n")

os.environ["COMPUTER_HOME"] = str(tmp)
sys.path.insert(0, str(Path(__file__).parent))
import proxy_server as P
P.COMPUTER_HOME = tmp                      # module-level constant, set at import

KEY = "inbox-triage"                       # a template, NOT a preset
assert KEY in P.AGENT_TEMPLATES, "template registry missing the key"
assert KEY not in P.ROLE_PRESETS, "template leaked into the Hire tab registry"

body, code = P.create_agent({"role": KEY, "name": KEY,
                             "company": "Imagine", "owner": "Hamza"})
assert code == 200, (code, body)

p = tmp / "profiles" / KEY
checks = {
    "SOUL.md written":            (p / "SOUL.md").is_file(),
    "MEMORY.md seeded":           (p / "memories" / "MEMORY.md").is_file(),
    "config.yaml written":        (p / "config.yaml").is_file(),
    ".env written":               (p / ".env").is_file(),
    ".env mode is 0600":          oct((p / ".env").stat().st_mode)[-3:] == "600",
    "workspace created":          (p / "workspace").is_dir(),
    "skills copied":              (p / "skills").is_dir(),
    "profile.yaml written":       (p / "profile.yaml").is_file(),
}
soul = (p / "SOUL.md").read_text()
cfg = (p / "config.yaml").read_text()
env = (p / ".env").read_text()
prof = (p / "profile.yaml").read_text()

checks["{owner} interpolated"] = "Hamza" in soul and "{owner}" not in soul
checks["{company} interpolated"] = "Imagine" in soul and "{company}" not in soul
checks["attach-on-complete rule appended"] = "kanban_complete" in soul
checks["model pinned, not inherited"] = P.DEFAULT_HIRE_MODEL in cfg and "expensive-model" not in cfg
checks["model key copied"] = "OPENROUTER_API_KEY=sk-test-not-real" in env
checks["env stub for declared key"] = "# SLACK_BOT_TOKEN=" in env
# gmail is declared `wired` but its script is absent in a temp home, so it must
# be reported as pending rather than silently skipped. drive+slack do wire.
checks["gmail recorded pending when script absent"] = "pending_connectors" in prof and "gmail" in prof
checks["wired connectors got MCP blocks"] = "mcp_servers" in cfg and "slack" in cfg and "drive" in cfg
checks["receipt pending == gmail only"] = body.get("pending_connectors") == ["gmail"]
checks["receipt wired == drive+slack"] = sorted(body.get("wired_connectors") or []) == ["drive", "slack"]
checks["duty is creatable"] = bool(body.get("suggested_duty"))

bad = [k for k, v in checks.items() if not v]
for k, v in checks.items():
    print(("  ok   " if v else "  FAIL ") + k)
print("\nreceipt:", json.dumps({k: body[k] for k in
      ("name","model","seeded_memory","connectors","wired_connectors","pending_connectors","env_needed","skills")}, indent=1))
print(f"\n{len(checks)-len(bad)}/{len(checks)} passed")
sys.exit(1 if bad else 0)
