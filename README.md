# AI Employee

A consumer-facing frontend for the cloud-computer (hermes) agent, in the imagine
design theme. Reskins the raw hermes primitives into an "AI Employee" product:

| Product surface | Backed by (live hermes API) |
|---|---|
| **Home** — greeting, "Needs a yes", your team, reach-me, hire | `kanban/board` (blocked·needs_input), `profiles`, `status.gateway_platforms` |
| **Tasks — Board** — Coming up / Working now / Needs a yes / Finished today | `kanban/board` (8 columns → 4) |
| **Tasks — Calendar** — month work-log | `cron/jobs` + completed tasks by date |
| **Tasks — List** | flattened board |
| **Files** — workspace browser | `files` / `files/read` |
| **Settings** — machine, memory, employee, health | `status`, `memory`, `profiles` |

Column mapping (hermes → product):
`triage+todo+scheduled → Coming up` · `ready+running → Working now` ·
`blocked+review → Needs a yes` · `done (today) → Finished today`.

## Run

The dashboard (upstream) must be running on :9119:

```bash
computer dashboard --port 9119 --no-open      # if not already up
```

Then start the AI Employee app (stdlib-only, no build step):

```bash
cd ~/cloud-computer-hermes/apps/ai-employee
./start.sh                                    # → http://127.0.0.1:5180
```

`start.sh` reads `COMPUTER_DASHBOARD_SESSION_TOKEN` from `~/.computer/.env` and
runs a same-origin reverse proxy: the browser calls `/api/*`, the proxy forwards
to :9119 and injects the token server-side (the token never reaches the browser,
and there's no CORS).

Deep links: `#home`, `#tasks`, `#tasks/calendar`, `#tasks/list`, `#files`, `#settings`.

## Seed a demo scenario

```bash
python3 seed_demo.py     # creates the wireframe's team + jobs on the kanban board
```

## Files

- `proxy_server.py` — dev server + authenticating reverse proxy
- `public/index.html`, `public/styles.css`, `public/app.js` — the SPA
- `seed_demo.py` — demo data
