/* Foreman — SPA wired live to the cloud-computer (hermes) dashboard via same-origin /api proxy. */
(() => {
  "use strict";

  // ---------------------------------------------------------------- state
  const S = {
    tab: "home",
    taskView: "board",
    board: null, profiles: [], cron: [], status: null,
    files: { path: null, parent: null, entries: [] },
    fileOpen: null, fileBody: "",
    memory: null,
    calMonth: null, // Date at first of month
    poll: null,
  };
  const USER = "Hamza";
  const USER_EMAIL = "hamza.shah@imagine.art";
  const DEFAULT_COMPANY = "ImagineArt (imagine.art)";

  // ---------------------------------------------------------------- utils
  const $ = (s, r = document) => r.querySelector(s);
  const view = $("#view");
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const toast = (m) => { const t = $("#toast"); t.textContent = m; t.classList.add("show"); clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove("show"), 2600); };

  async function api(path, opts) {
    const res = await fetch("/api" + path, opts);
    const ct = res.headers.get("content-type") || "";
    const data = ct.includes("json") ? await res.json().catch(() => null) : await res.text();
    if (!res.ok) throw Object.assign(new Error("HTTP " + res.status), { status: res.status, data });
    return data;
  }

  // employee palette — stable color per name
  // Per-name avatar colour. Anchored on the brand blue and walking the wheel so
  // the set reads as one family; the old ramp was five shades of the violet that
  // is not in the design system.
  const PALETTE = ["#0088ff", "#0062c6", "#0891b2", "#0d9488", "#16a34a",
                   "#65a30d", "#b28600", "#ea580c", "#dc2626", "#db2777"];
  const colorFor = (name) => { let h = 0; for (const c of String(name || "?")) h = (h * 31 + c.charCodeAt(0)) >>> 0; return PALETTE[h % PALETTE.length]; };
  const initials = (name) => String(name || "?").replace(/[^a-zA-Z0-9 ]/g, " ").trim().split(/\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase() || "?";
  const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
  const av = (name, cls = "") => `<div class="av ${cls}" style="background:${colorFor(name)}">${esc(initials(name))}</div>`;
  const dot = (name) => `<span class="cd" style="background:${colorFor(name)}"></span>`;

  const now = () => (S.board?.now ? S.board.now : Date.now() / 1000);
  function ago(ts) {
    if (!ts) return "";
    const s = now() - ts; if (s < 0) return "just now";
    if (s < 60) return "just now";
    if (s < 3600) return Math.floor(s / 60) + " min ago";
    if (s < 86400) return Math.floor(s / 3600) + "h ago";
    return Math.floor(s / 86400) + "d ago";
  }
  function clock(ts) { if (!ts) return ""; const d = new Date(ts * 1000); return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); }
  const sameDay = (ts, d) => { const x = new Date(ts * 1000); return x.getFullYear() === d.getFullYear() && x.getMonth() === d.getMonth() && x.getDate() === d.getDate(); };
  const isToday = (ts) => sameDay(ts, new Date());
  const toTs = (iso) => iso ? Math.floor(new Date(iso).getTime() / 1000) : null;
  function humanCron(j) {
    const disp = j.schedule_display || (j.schedule && j.schedule.expr) || "";
    const p = String(disp).trim().split(/\s+/);
    if (p.length === 5) {
      const [mi, ho, dom, mon, dow] = p;
      const fmtT = (h, m) => { h = +h; m = +m; const ap = h < 12 ? "AM" : "PM"; let hh = h % 12; if (hh === 0) hh = 12; return `${hh}:${String(m).padStart(2, "0")} ${ap}`; };
      if (ho.startsWith("*/")) return `Every ${ho.slice(2)}h`;
      if (mi.startsWith("*/")) return `Every ${mi.slice(2)} min`;
      if (dow !== "*") { const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]; return `${days[+dow] || dow} ${fmtT(ho, mi)}`; }
      if (dom === "*" && mon === "*") return `Daily ${fmtT(ho, mi)}`;
    }
    return disp || "Scheduled";
  }
  function fmtNext(ts) {
    if (!ts) return "";
    const d = new Date(ts * 1000); const nowd = new Date();
    const diffMin = (ts - Date.now() / 1000) / 60;
    if (diffMin < 60) return "in " + Math.max(1, Math.round(diffMin)) + " min";
    const t = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    const dayDiff = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(nowd.getFullYear(), nowd.getMonth(), nowd.getDate())) / 86400000);
    if (dayDiff === 0) return "today " + t;
    if (dayDiff === 1) return "tomorrow " + t;
    return d.toLocaleDateString([], { weekday: "short" }) + " " + t;
  }
  // ==================== LIVE PUSH (WebSocket) ====================
  // The proxy watches the harness DBs and pushes: "changed" (refetch the board)
  // and "activity" (an agent's thinking + tool calls, mid-run). Polling stays as
  // the fallback so the app still works if the socket can't open.
  S.activity = S.activity || {};
  S.liveExpanded = S.liveExpanded || {}; // per-task: has "What it's doing now" been expanded past the compact preview?
  S.recExpanded = S.recExpanded || {}; // per-task: has a FINISHED task's transcript been expanded past the compact preview?
  S.live = false;
  // SSE, not WebSocket — same feed (proxy_server.py's watcher_loop broadcasts
  // to both), but SSE is plain streamed HTTP. That's what lets it survive
  // being proxied through a Vercel Edge Function to a tunneled backend: the
  // Edge Function forwards a streaming response body for a normal request,
  // but there's no way to proxy a raw WebSocket upgrade to an external
  // origin on Vercel's serverless platform. EventSource also reconnects on
  // its own after a drop — no manual retry loop needed here.
  function connectLive() {
    let es;
    try { es = new EventSource("/live-sse"); } catch { return; }
    es.onopen = () => { S.live = true; setConn(true, `live · ${team().length} employee${team().length === 1 ? "" : "s"}`); };
    es.onmessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === "changed") return refresh(false);
      if (m.type === "activity") {
        S.activity[m.task_id] = { agent: m.agent, title: m.title, steps: m.steps || [],
          total: m.total, vitals: m.vitals || {}, at: Date.now() };
        paintActivity(m.task_id);
        if (S.tab === "tasks") renderTasks();
      }
      if (m.type === "activity_end") { delete S.activity[m.task_id]; if (S.tab === "tasks") renderTasks(); }
      if (m.type && m.type.startsWith("chat.")) onChatEvent(m);
    };
    es.onerror = () => { S.live = false; }; // EventSource retries the connection itself
  }
  // Human-readable line for one agent step.
  const TOOL_VERB = { read_file: "Reading", write_file: "Writing", search_files: "Searching",
    kanban_show: "Reading its brief", kanban_complete: "Wrapping up", kanban_attachments: "Fetching earlier work",
    // The chat agent's own delegation tools. Unmapped they rendered as the raw
    // "kanban create" / "kanban link", which reads like plumbing to a founder.
    kanban_create: "Filing work on the board", kanban_link: "Chaining the steps",
    kanban_comment: "Leaving a note on the task", kanban_list: "Checking the board",
    terminal: "Running a command", web_search: "Searching the web", fetch_url: "Opening a page",
    browser: "Using a browser", code_exec: "Running code" };
  // Render an MCP call as "<Connector> · <tool>" instead of the raw namespace.
  function prettyTool(name) {
    const m = MCP_RE.exec(name || "");
    if (m) { const meta = connMeta(m[1]); return `${meta.icon} ${meta.label} · ${m[2].replace(/_/g, " ")}`; }
    return TOOL_VERB[name] || (name || "").replace(/_/g, " ");
  }
  function stepLine(s) {
    if (s.kind === "think") return `<div class="lv think">💭 <span>${esc(s.text)}</span></div>`;
    if (s.kind === "say") return `<div class="lv say">💬 <span>${esc(s.text)}</span></div>`;
    const verb = prettyTool(s.name);
    return `<div class="lv tool">🔧 <span><b>${esc(verb)}</b>${s.hint ? ` · ${esc(s.hint)}` : ""}</span></div>`;
  }
  function activityHTML(a, opts = {}) {
    if (!a || !a.steps?.length) return `<div class="lv-empty"><span class="spin" style="width:12px;height:12px;border-width:1.5px"></span> Starting up…</div>`;
    const steps = opts.limit ? a.steps.slice(-opts.limit) : a.steps;
    return `<div class="lv-feed">${steps.map((s, i) => stepLine(s) .replace('class="lv', i === steps.length - 1 ? 'class="lv now' : 'class="lv')).join("")}</div>`;
  }
  // Reasoning steps can run long — collapsed to the last few by default so the
  // box reads as a status line, not a wall of chain-of-thought. The toggle
  // reveals the full feed for anyone who wants to see how it got there.
  const LIVE_COMPACT_STEPS = 3;
  function liveBoxHTML(taskId) {
    return activityHTML(S.activity[taskId], S.liveExpanded[taskId] ? {} : { limit: LIVE_COMPACT_STEPS });
  }
  function liveToggleHTML(taskId) {
    const n = S.activity[taskId]?.steps?.length || 0;
    if (n <= LIVE_COMPACT_STEPS) return "";
    const expanded = !!S.liveExpanded[taskId];
    return `<button class="lv-toggle" data-live-toggle="${esc(taskId)}">${
      expanded ? "Show less ▴" : `Show full thinking · ${n} steps ▾`}</button>`;
  }
  // Live vitals: elapsed / time-left / cost / liveness — all derived from data
  // the harness already records, framed as what a person wants to know.
  const mmss = (s) => s == null ? "" : s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
  function vitalsChips(taskId) {
    const v = (S.activity[taskId] || {}).vitals || {};
    const out = [];
    if (v.elapsed != null) out.push(`<span class="vt">${mmss(v.elapsed)} in</span>`);
    if (v.time_left != null) out.push(`<span class="vt ${v.time_left < 60 ? "warn" : ""}">${mmss(Math.max(0, v.time_left))} left</span>`);
    if (v.cost) out.push(`<span class="vt">$${(+v.cost).toFixed(4)}</span>`);
    if (v.calls && v.max_iterations) out.push(`<span class="vt">step ${v.calls}/${v.max_iterations}</span>`);
    // A heartbeat older than a minute means the worker may be wedged.
    if (v.heartbeat_age != null && v.heartbeat_age > 60) out.push(`<span class="vt err">no signal ${mmss(v.heartbeat_age)}</span>`);
    if (v.model) out.push(`<span class="vt dim">${esc(v.model)}</span>`);
    return out.length ? `<div class="vitals">${out.join("")}</div>` : "";
  }

  // Patch just the feed in an open drawer, without rebuilding it (keeps scroll).
  function paintActivity(taskId) {
    const box = document.querySelector(`[data-live-for="${taskId}"]`);
    if (box) { box.innerHTML = liveBoxHTML(taskId); box.classList.toggle("expanded", !!S.liveExpanded[taskId]); }
    const tg = document.querySelector(`[data-live-toggle-for="${taskId}"]`);
    if (tg) tg.innerHTML = liveToggleHTML(taskId);
    const vb = document.querySelector(`[data-vitals-for="${taskId}"]`);
    if (vb) vb.innerHTML = vitalsChips(taskId);
    // One-line "what it's doing right now" — the Flow view's collapsed step
    // rows use this instead of the full activityHTML feed box, so a running
    // DAG step shows live thinking without the user having to drill into it.
    const hb = document.querySelector(`[data-live-hint-for="${taskId}"]`);
    if (hb) { const h = activityHint(taskId); hb.innerHTML = h ? `🔧 ${esc(h)}` : ""; }
  }
  // Rebuild the same {kind, text/name/hint} step feed the live view gets from
  // proxy_server.py's live_activity(), but from a FINISHED session's raw
  // messages — so a completed task's drawer can show the same thinking/tool
  // trail after the fact, not just a "×37" count. Mirrors live_activity()'s
  // hint-picking exactly so the two views read the same way.
  function extractSteps(arr) {
    const steps = [];
    for (const m of arr || []) {
      if (m.reasoning) steps.push({ kind: "think", text: String(m.reasoning).replace(/\s+/g, " ").slice(0, 220) });
      let tc = m.tool_calls;
      if (typeof tc === "string") { try { tc = JSON.parse(tc); } catch { tc = []; } }
      if (Array.isArray(tc) && tc.length) {
        for (const call of tc) {
          const fn = call?.function || {};
          let args = fn.arguments ?? "";
          if (typeof args === "string") { try { args = JSON.parse(args); } catch { args = { _: args }; } }
          args = args || {};
          const name = fn.name || call?.name || "";
          let hint;
          if (/search|grep/.test(name)) hint = args.pattern || args.query || args.path || "";
          else if (/web|fetch|browser/.test(name)) hint = args.query || args.url || "";
          else hint = args.path || args.file || args.command || args.summary || "";
          hint = String(hint || "");
          if (hint.includes("/") && !hint.startsWith("http")) hint = hint.replace(/\/+$/, "").split("/").pop();
          steps.push({ kind: "tool", name, hint: hint.slice(0, 60) });
        }
      } else if (m.role === "assistant" && m.content) {
        const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
        steps.push({ kind: "say", text: text.replace(/\s+/g, " ").slice(0, 220) });
      }
    }
    return steps;
  }
  // A finished run's transcript box reuses the live feed's box/toggle
  // mechanics (activityHTML + the .lv-box CSS) — same look, static data.
  function recBoxHTML(taskId) {
    return activityHTML({ steps: (S.records[taskId] || {}).steps || [] },
      S.recExpanded[taskId] ? {} : { limit: LIVE_COMPACT_STEPS });
  }
  function recToggleHTML(taskId) {
    const n = (S.records[taskId] || {}).steps?.length || 0;
    if (n <= LIVE_COMPACT_STEPS) return "";
    const expanded = !!S.recExpanded[taskId];
    return `<button class="lv-toggle" data-rec-toggle="${esc(taskId)}">${
      expanded ? "Show less ▴" : `Show full run · ${n} steps ▾`}</button>`;
  }
  function paintRecBox(taskId) {
    const box = document.querySelector(`[data-rec-for="${taskId}"]`);
    if (box) { box.innerHTML = recBoxHTML(taskId); box.classList.toggle("expanded", !!S.recExpanded[taskId]); }
    const tg = document.querySelector(`[data-rec-toggle-for="${taskId}"]`);
    if (tg) tg.innerHTML = recToggleHTML(taskId);
  }
  const fmtTok = (n) => (n == null ? null : n >= 1000 ? (n / 1000).toFixed(1).replace(/\.0$/, "") + "k" : String(n));
  // What the whole run cost, once it's over — the live "step 41/90" chip's
  // after-the-fact counterpart. Mirrors vitalsChips' chip styling so the two
  // read as the same kind of fact, just pulled from the session's final row
  // (sessions table) instead of the live SSE feed.
  function finishedVitalsChips(rec) {
    const v = rec.vitals; if (!v) return "";
    const out = [];
    const dur = fmtDur(rec.started, rec.ended);
    if (dur) out.push(`<span class="vt">${esc(dur)}</span>`);
    if (v.cost) out.push(`<span class="vt">$${(+v.cost).toFixed(4)}</span>`);
    if (v.tokens_in != null || v.tokens_out != null) out.push(`<span class="vt dim">${fmtTok(v.tokens_in) ?? 0} in · ${fmtTok(v.tokens_out) ?? 0} out</span>`);
    if (v.calls != null) out.push(`<span class="vt dim">${v.calls} call${v.calls === 1 ? "" : "s"}</span>`);
    if (v.model) out.push(`<span class="vt dim">${esc(v.model)}</span>`);
    return out.length ? `<div class="vitals">${out.join("")}</div>` : "";
  }
  // The newest step, for the card ("Reading its brief · SOUL.md").
  function activityHint(taskId) {
    const a = S.activity[taskId]; if (!a || !a.steps?.length) return null;
    const s = a.steps[a.steps.length - 1];
    if (s.kind === "tool") return (TOOL_VERB[s.name] || s.name) + (s.hint ? ` · ${s.hint}` : "");
    return s.text ? s.text.slice(0, 60) : null;
  }

  // ---------------- JOBS (multi-step: pipeline / DAG) ----------------
  // A job = a connected component of linked tasks. Steps may be one agent or
  // many — same UI either way. Single tasks (incl. batch / subagent-spawning)
  // stay plain task cards; subagents are implementation detail, never cards.
  S.links = S.links || {};
  async function hydrateLinks() {
    const board = (S.board?.columns || []).flatMap((c) => c.tasks || []);
    const linked = board.filter((t) => t.link_counts && (t.link_counts.parents || t.link_counts.children));
    // Refetch when link_counts disagree with the cache — an agent can add edges
    // to an EXISTING task mid-run (the decomposer does), and a stale cache makes
    // BFS split one job into two.
    const missing = linked.filter((t) => {
      const c = S.links[t.id];
      if (!c) return true;
      return (c.parents || []).length + (c.children || []).length !==
             (t.link_counts.parents || 0) + (t.link_counts.children || 0);
    });
    if (!missing.length) return false;
    await Promise.all(missing.map(async (t) => {
      try {
        const d = await api(`/plugins/kanban/tasks/${encodeURIComponent(t.id)}`);
        S.links[t.id] = d.links || { parents: [], children: [] };
      } catch { S.links[t.id] = { parents: [], children: [] }; }
    }));
    return true;
  }
  function buildJobs() {
    const byId = {}; (S.board?.columns || []).forEach((c) => (c.tasks || []).forEach((t) => (byId[t.id] = { ...t, _col: c.name })));
    const isLinked = (t) => t.link_counts && (t.link_counts.parents || t.link_counts.children);
    // An agent may split its own step into sub-tasks mid-run (the decomposer).
    // Those run in the PARENT task's workspace — that's the tell. They fold
    // into the parent step and never appear as spine steps or board cards:
    // the plan the user approved must not grow rows while they watch.
    S._foldedSubs = new Set();
    Object.values(byId).forEach((t) => {
      const m = /\/workspaces\/(t_[a-z0-9]+)$/.exec(t.workspace_path || "");
      if (m && m[1] !== t.id && byId[m[1]]) {
        t._sub = m[1]; S._foldedSubs.add(t.id);
        (byId[m[1]]._subs = byId[m[1]]._subs || []).push(t);
      }
    });
    Object.values(byId).forEach((t) => { if (t._subs) t._subs.sort((a, b) => (a.created_at || 0) - (b.created_at || 0)); });
    const seen = new Set(), jobs = [];
    Object.values(byId).forEach((t) => {
      if (!isLinked(t) || seen.has(t.id) || t._sub) return;
      // BFS the component through cached edges
      const comp = [], queue = [t.id];
      while (queue.length) {
        const id = queue.shift();
        if (seen.has(id) || !byId[id]) continue;
        seen.add(id);
        if (byId[id]._sub) continue; // reachable via links, but folded — not spine
        comp.push(byId[id]);
        const L = S.links[id] || { parents: [], children: [] };
        [...(L.parents || []), ...(L.children || [])].forEach((n) => { if (!seen.has(n)) queue.push(n); });
      }
      if (comp.length < 2) return; // not a real multi-step job
      jobs.push(makeJob(comp));
    });
    return jobs;
  }
  const FAILURE_LIMIT = 2; // hermes DEFAULT_FAILURE_LIMIT; per-task max_retries wins
  const gaveUp = (t) => (t.consecutive_failures || 0) >= (t.max_retries || FAILURE_LIMIT);
  // A task the dispatcher's circuit breaker parked. It sits in `blocked` like an
  // approval does, but nobody asked for a yes — there's no draft to send. It
  // needs a retry decision instead, so it must never render as an approval.
  const stoppedShort = (t) => !t._cron && !t._job
    && (t._col || t.status) === "blocked" && t.block_kind !== "needs_input" && gaveUp(t);

  // ── What a block actually means ─────────────────────────────────────────
  // `block_kind` is written by the agent's kanban_block tool and says what it
  // is waiting for. All four kinds used to render one "Approve" button, which
  // was correct for none of them: needs_input is a question (consent answers
  // nothing), dependency resumes on its own with no human involved, and
  // transient / capability want a retry or a fix. The answer channel is
  // task_comments — build_worker_context injects the comment thread into the
  // next worker's system prompt, so what you type here is what the agent reads
  // when it picks the task back up.
  const BLOCK_KINDS = {
    needs_input: { lbl: "asked you a question", act: "answer", chip: "Question",
      hint: "Your answer goes to the agent when it resumes." },
    capability: { lbl: "hit a wall it can't pass", act: "fix", chip: "Needs access",
      hint: "It needs access, a credential, or something no agent can do." },
    transient: { lbl: "hit a flaky failure", act: "retry", chip: "Failed once",
      hint: "Failed in a way that may clear on a second run." },
    dependency: { lbl: "waiting on another task", act: "none", chip: "Waiting",
      hint: "Resumes by itself when the task it needs finishes." },
  };
  const blockKind = (t) => {
    if ((t._col || t.status) !== "blocked") return null;
    return BLOCK_KINDS[String(t.block_kind || "").trim()] ? String(t.block_kind).trim() : "legacy";
  };
  const blockMeta = (t) => BLOCK_KINDS[blockKind(t)]
    || { lbl: "needs your go-ahead", act: "approve", chip: "Needs a yes", hint: "" };
  // The reason the agent gave. block_task stores it as the run summary, which
  // the board payload already surfaces as latest_summary — no extra fetch.
  const blockWhy = (t) => String(t.latest_summary || "").trim();
  // The backend auto-escalates a task that keeps getting unblocked and
  // re-blocked for the same reason, so say so before it happens again.
  const blockRepeat = (t) => Number(t.block_recurrences || 0) > 1;
  // One place that decides the primary button for a blocked task, because five
  // separate surfaces render one and they had all hardcoded "Yes, send it".
  function blockBtn(t, cls = "btn primary sm", stopProp = false) {
    if (!t || !t.id) return "";
    const stop = stopProp ? ` onclick="event.stopPropagation()"` : "";
    const act = blockMeta(t).act;
    if (act === "answer") return `<button class="${cls}" data-answer="${esc(t.id)}"${stop}>Answer</button>`;
    if (act === "retry") return `<button class="${cls}" data-retry="${esc(t.id)}"${stop}>Run it again</button>`;
    if (act === "fix") return `<button class="${cls}" data-open-task="${esc(t.id)}"${stop}>See what it needs</button>`;
    if (act === "none") return "";
    return `<button class="${cls}" data-approve="${esc(t.id)}"${stop}>Yes, send it</button>`;
  }
  // A multi-step job whose chain is broken by a step that gave up. It reports as
  // "stalled" — technically true, it is waiting on a dependency — but that
  // dependency is never arriving, so it isn't waiting, it's stuck. Same class of
  // problem as a stopped task, and the same fix: retry the step that died.
  const jobStuckOnDead = (j) => j._job && j.state === "stalled"
    && j.steps.some((s) => STEP_STATE(s) === "failed");
  function STEP_STATE(t) {
    if (t._col === "done") return "done";
    if (t._col === "blocked") {
      if (t.block_kind === "needs_input") return "needs_you";
      if (gaveUp(t)) return "failed";                 // circuit breaker tripped
      if (t.block_kind === "capability") return "stalled";
      return "waiting_on";
    }
    if ((t.consecutive_failures || 0) > 0 && ["todo", "ready", "running"].includes(t._col)) return "retrying";
    if (t._col === "running") return "working";
    if (t._col === "ready") return "ready";
    if (t._col === "review") return "review";
    // todo/triage with parents that aren't done yet = gated on a dependency
    const deps = (S.links[t.id] || {}).parents || [];
    if (deps.length) {
      const byId = {}; (S.board?.columns || []).forEach((c) => (c.tasks || []).forEach((x) => (byId[x.id] = c.name)));
      if (deps.some((d) => byId[d] && byId[d] !== "done")) return "waiting_on";
    }
    return "queued";
  }
  function makeJob(comp) {
    // Terminal step (nothing depends on it) names the job — it's the goal.
    const terminal = comp.find((t) => !((S.links[t.id] || {}).children || []).length) || comp[comp.length - 1];
    const steps = comp.slice().sort((a, b) => ((S.links[a.id]?.parents || []).length) - ((S.links[b.id]?.parents || []).length));
    const st = steps.map(STEP_STATE);
    const done = st.filter((s) => s === "done").length;
    const failed = st.filter((x) => x === "failed").length;
    const allTerminal = st.every((x) => x === "done" || x === "failed");
    // A job never moves backwards: once ANY step has started (done/ready/running)
    // and the job isn't finished, it stays "working" — even in the gap between a
    // parent completing and the dependent step being claimed.
    const started = st.some((x) => ["done", "ready", "working", "review"].includes(x));
    let state = "queued";
    if (allTerminal) state = failed ? "partial" : "done";
    else if (st.includes("needs_you")) state = "needs_you";
    else if (started) state = "working";
    else if (st.includes("retrying")) state = "working";
    else if (st.includes("stalled") || st.includes("waiting_on")) state = "stalled";
    const agents = [...new Set(steps.map((s) => s.assignee).filter(Boolean))];
    return { _job: true, id: "job_" + terminal.id, title: terminal.title, steps, states: st,
      done, total: steps.length, failed, state, agents,
      last_ts: Math.max(...steps.map((s) => s.completed_at || 0), 0) || null };
  }
  const jobMemberIds = () => new Set(buildJobs().flatMap((j) => j.steps.map((s) => s.id)));

  const cronRunningTask = (j) => Object.keys(S.activity).find((k) => S.activity[k].agent === j._profile) || j.id;
  const cronCard = (j) => ({ id: j.id, assignee: j._profile, title: j.name, _cron: true, schedule: humanCron(j), next_ts: j.next_ts, last_ts: j.last_ts, last_status: j.last_status });
  const cronCards = () => (S.cron || []).map(cronCard);
  // Split cron jobs by real execution state so runs visibly move across columns.
  function cronByState() {
    const up = [], now = [], done = [];
    (S.cron || []).forEach((j) => {
      const c = cronCard(j);
      const st = j.latest_execution && j.latest_execution.status;
      if (st === "running" || st === "claimed") { c._running = true; now.push(c); }
      else if (j.last_ts && isToday(j.last_ts)) { c._done = true; done.push(c); }
      else up.push(c);
    });
    return { up, now, done };
  }

  // ---------------------------------------------------------- data mapping
  // 8 hermes columns -> 4 product columns
  function columns() {
    const cols = {}; (S.board?.columns || []).forEach((c) => (cols[c.name] = c.tasks || []));
    const cr = cronByState();
    const jobs = buildJobs();
    const inJob = new Set(jobs.flatMap((j) => j.steps.map((s) => s.id)));
    // Individual steps of a multi-step job never appear as their own cards.
    // `_col` is stamped on so downstream renderers can tell a blocked task that
    // gave up from one that's genuinely waiting on the owner.
    const pick = (...names) => names.flatMap((n) => (cols[n] || [])
      .filter((t) => !inJob.has(t.id) && !S._foldedSubs.has(t.id))
      .map((t) => ({ ...t, _col: n })));
    const jobsIn = (...states) => jobs.filter((j) => states.includes(j.state));
    // Split the blocked column: gave-up tasks are failures, not approvals.
    const blocked = pick("blocked");
    // A dependency block is not a request. recompute_ready() promotes it the
    // moment its parent finishes, with no human in the loop — listing it under
    // "need you" invented work for the owner that did not exist.
    const live = blocked.filter((t) => !stoppedShort(t));
    const waitingOnDep = live.filter((t) => blockKind(t) === "dependency");
    const awaitingYes = live.filter((t) => blockKind(t) !== "dependency");
    const stalled = jobsIn("stalled");
    const stopped = [...stalled.filter(jobStuckOnDead), ...blocked.filter(stoppedShort)];
    return {
      comingUp: [...cr.up, ...jobsIn("queued"), ...pick("triage", "todo", "scheduled"), ...waitingOnDep],
      workingNow: [...cr.now, ...jobsIn("working"), ...pick("ready", "running")],
      // Only genuine requests. A job stalled behind a step that's still alive
      // stays here (its dependency really is coming); one behind a dead step
      // does not, because no amount of waiting resolves it.
      needsYes: [...jobsIn("needs_you"), ...stalled.filter((j) => !jobStuckOnDead(j)),
        ...awaitingYes, ...pick("review")],
      // Stopped runs are terminal for today, so they land beside the day's other
      // outcomes — same place a failed multi-step job already goes.
      stopped,
      // A "(files a task)" cron and the task it filed are ONE piece of work. The
      // column used to show both, so three daily runs plus the four tasks they
      // produced read as seven things done today when four happened. Verified on
      // real data: t_4ca90c93 / t_c9c9c27a / t_40b49dc4 all carry
      // created_by='cron' and belong to the three cron cards beside them. The
      // task wins — it holds the actual output and opens to it.
      finished: [...cr.done.filter((cj) => !(cols.done || []).some((t) =>
        t.created_by === "cron" && t.assignee === cj.assignee
        && t.completed_at && isToday(t.completed_at))),
        ...jobsIn("done", "partial", "failed").filter((j) => !j.last_ts || isToday(j.last_ts)),
        ...stopped,
        ...pick("done").filter((t) => !t.completed_at || isToday(t.completed_at))],
    };
  }
  // Team = the real hermes sub-profiles (the agents). `default` is the owner, not
  // a team member, so it's excluded. Each agent's "current" line is its next
  // scheduled duty (real cron), else its role description.
  function team() {
    return (S.profiles || []).filter((p) => !p.is_default).map((p) => {
      const job = (S.cron || []).find((j) => j._profile === p.name);
      return { name: p.name, description: p.description || roleGuess(p.name),
        line: job ? `${job.name} · ${fmtNext(job.next_ts)}` : (p.description || roleGuess(p.name)),
        running: p.gateway_running };
    });
  }
  const teamCount = () => { const t = team(); return { running: t.filter((x) => x.running).length, resting: t.filter((x) => !x.running).length }; };

  // ---------------------------------------------------------------- shell
  function setConn(ok, label) {
    // The label is wrapped so a narrow panel can drop the words and keep the
    // dot — the tab strip is navigation and outranks a status caption.
    const c = $("#conn"); if (c) c.innerHTML = `<span class="cdot ${ok ? "" : "off"}"></span><i class="conn-t">${esc(label)}</i>`;
  }
  // Single-chrome OS: when the app is open, the OS menubar IS the app bar
  // (icon + name + tabs + status) — no window-inside-a-window.
  function applyAppChrome(open) {
    const nav = $("#nav"), conn = $("#conn"), title = $("#os-title");
    if (nav) nav.hidden = !open;
    if (conn) conn.hidden = !open;
    if (title) title.innerHTML = open
      ? `<span class="oa-ico"><svg viewBox="0 0 24 24" fill="none"><line x1="12" y1="10.2" x2="5.5" y2="15.9" stroke="#fff" stroke-width="1.5" stroke-linecap="round"/><line x1="12" y1="10.2" x2="12" y2="15.9" stroke="#fff" stroke-width="1.5" stroke-linecap="round"/><line x1="12" y1="10.2" x2="18.5" y2="15.9" stroke="#fff" stroke-width="1.5" stroke-linecap="round"/><circle cx="12" cy="7" r="3" fill="#fff"/><circle cx="5.5" cy="18" r="2.2" fill="#fff"/><circle cx="12" cy="18" r="2.2" fill="#fff"/><circle cx="18.5" cy="18" r="2.2" fill="#fff"/></svg></span> Foreman <span class="caret">▾</span>`
      : `Computer OS`;
    // Home = chatly dark-mode window (wallpaper, dark bar); app = light content.
    const card = document.querySelector(".os-card");
    if (card) card.classList.toggle("is-home", !open);
    // Only the Foreman tile carries the active dot — the Files tile shares
    // data-app='ai', so matching the attribute would light both.
    document.querySelectorAll(".dock-app.dock-foreman").forEach((b) => b.classList.toggle("open", open));
    // Replay the home stagger whenever that surface comes back into view — a CSS
    // animation only re-runs if the class is dropped and re-added after a reflow.
    if (!open) {
      const h = $("#oshome");
      if (h) { h.classList.remove("stagger"); void h.offsetWidth; h.classList.add("stagger"); }
    }
  }
  // chatly genie: the app layer scales out of, and back into, the dock tile
  // registered for that app (dock-anchors-context.getAnchorOrigin). The origin
  // is a px pair measured against the animated element's own box, since that is
  // what transform-origin resolves against.
  function genieOrigin() {
    const win = $("#appwin"); if (!win) return;
    const tile = document.querySelector(".dock-app.dock-foreman");
    const w = win.getBoundingClientRect();
    if (!tile || tile.offsetParent === null || !w.width) { win.style.transformOrigin = "50% 100%"; return; }
    const a = tile.getBoundingClientRect();
    win.style.transformOrigin =
      `${a.left + a.width / 2 - w.left}px ${a.top + a.height / 2 - w.top}px`;
  }
  function genie(dir) {
    const win = $("#appwin"); if (!win) return;
    win.classList.remove("genie-in", "genie-out");
    genieOrigin();
    void win.offsetWidth;
    win.classList.add(dir === "out" ? "genie-out" : "genie-in");
  }
  // ── Persisted client state ───────────────────────────────────────────
  // One versioned blob instead of a dozen loose keys. Everything the user has
  // *chosen* lives here (who they are, how far through setup they got, which
  // panels they opened, UI preferences). Everything that is a *fact about the
  // machine* — profiles, skills, connectors, memory — is never cached here;
  // that always comes from the BE, so the two can't disagree.
  const STORE_KEY = "foreman.v1";
  const STORE_DEFAULTS = () => ({
    identity: { owner: "", company: "" },
    onboarding: { done: false, step: 0, roles: [], skipped: false, completedAt: null },
    configure: { openConnector: null, acked: [], hiddenHints: [], lastTab: null },
    ui: { theme: "light", homeVariant: 1, teamCollapsed: false, boardCollapsed: false,
          approvalVariant: 1, obVariant: 1, obExperiment: false, skillOpen: null },
  });
  const Store = (() => {
    let data = STORE_DEFAULTS();
    const deepMerge = (base, over) => {
      for (const k of Object.keys(over || {})) {
        if (over[k] && typeof over[k] === "object" && !Array.isArray(over[k]) && base[k]) deepMerge(base[k], over[k]);
        else if (over[k] !== undefined) base[k] = over[k];
      }
      return base;
    };
    try { deepMerge(data, JSON.parse(localStorage.getItem(STORE_KEY) || "{}")); } catch {}
    // One-time migration off the old loose keys, then clear them so there is
    // exactly one source of persisted truth.
    const LEGACY = { onb_owner: ["identity", "owner"], onb_company: ["identity", "company"],
      ai_theme: ["ui", "theme"], hv: ["ui", "homeVariant"],
      apv: ["ui", "approvalVariant"], ob_variant: ["ui", "obVariant"] };
    let migrated = false;
    try {
      if (!localStorage.getItem(STORE_KEY)) {
        for (const [old, [a, b]] of Object.entries(LEGACY)) {
          const v = localStorage.getItem(old);
          if (v == null) continue;
          data[a][b] = typeof STORE_DEFAULTS()[a][b] === "number" ? (+v || data[a][b]) : v;
          migrated = true;
        }
        if (localStorage.getItem("onb_done")) { data.onboarding.done = true; migrated = true; }
        if (localStorage.getItem("tmc") === "1") { data.ui.teamCollapsed = true; migrated = true; }
        if (localStorage.getItem("ob_experiment") === "1") { data.ui.obExperiment = true; migrated = true; }
      }
    } catch {}
    let t = null;
    const flush = () => { try { localStorage.setItem(STORE_KEY, JSON.stringify(data)); } catch {} };
    if (migrated) {
      flush();
      for (const k of [...Object.keys(LEGACY), "onb_done", "tmc", "ob_experiment"]) {
        try { localStorage.removeItem(k); } catch {}
      }
    }
    return {
      get: () => data,
      // Debounced: setup screens fire a lot of small updates.
      set(section, patch) {
        Object.assign(data[section], patch);
        clearTimeout(t); t = setTimeout(flush, 120);
        return data[section];
      },
      flush,
      reset() { data = STORE_DEFAULTS(); flush(); },
    };
  })();
  const ST = Store.get();
  S.memBody = {};

  // theme: light default (matches the OS shell), dark is a token swap
  // Memory textareas mark themselves dirty as you type; repainting on every
  // keystroke would fight the cursor, so only the Save button is flipped.

  // Theme is no longer something the user manages — the toggle is gone. It is a
  // token swap on <html>[data-theme], so this still has to run at startup or the
  // dark palette can never apply. Precedence: an explicitly stored choice (from
  // the old toggle, or migrated from the legacy `ai_theme` key) wins forever;
  // otherwise follow the OS, live. Deliberately does NOT persist — persisting
  // the OS-derived value would freeze the first paint and stop it following.
  const themeMQ = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  const themeChosen = (() => {
    try { return (JSON.parse(localStorage.getItem(STORE_KEY) || "{}").ui || {}).theme || null; }
    catch { return null; }
  })();
  const applyTheme = (t) => document.documentElement.setAttribute("data-theme", t);
  applyTheme(themeChosen || (themeMQ && themeMQ.matches ? "dark" : "light"));
  if (themeMQ && !themeChosen) {
    const onScheme = (e) => applyTheme(e.matches ? "dark" : "light");
    themeMQ.addEventListener ? themeMQ.addEventListener("change", onScheme) : themeMQ.addListener(onScheme);
  }
  // The five tabs the chrome actually offers. "states" is not one of them — it
  // is a deep-link-only design mock (#states) — so it is allowed through but
  // never navigable.
  const TABS = ["home", "tasks", "files", "hire", "agents", "configure"];
  // Skills and Settings were folded into Configure. Their names survive in
  // bookmarks, in chat cards this session already rendered, and in the
  // "Raise budget" / "Manage" buttons — so alias them rather than blank the view.
  // Skills folded into Configure, so its name aliases there. Settings did NOT:
  // its Vault/Memory/Health screens are reached from inside Configure via
  // data-tab-go="settings", so aliasing it would make them unreachable. It stays
  // a real route that simply isn't offered in the nav.
  const TAB_ALIAS = { skills: "configure" };
  const ROUTABLE = [...TABS, "settings", "states"];
  function setTab(tab) {
    tab = TAB_ALIAS[tab] || tab;
    if (!ROUTABLE.includes(tab)) tab = "home";
    S.tab = tab;
    Store.set("configure", { lastTab: tab });
    // No longer nulled on entry: the refresh loop keeps connector state current,
    // so blanking it here only produced a "Checking your setup…" flash.
    const w = $("#appwin");
    if (w && w.hidden) {
      w.hidden = false;
      const as = $("#appstore"); if (as) as.hidden = true;
      const card0 = document.querySelector(".os-card"); if (card0) card0.classList.remove("store-open");
      applyAppChrome(true); genie("in");
    }
    document.querySelectorAll("#nav button").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
    render();
  }
  // chatly's openToolsModal also sets interfaceView: HOME — every window docks
  // and the launcher floats over the bare wallpaper, never over app content.
  // The home suggestion cards hide too, so the modal is the only thing to click.
  function setStore(open) {
    const as = $("#appstore"); if (as) as.hidden = !open;
    const card = document.querySelector(".os-card");
    if (card) card.classList.toggle("store-open", open);
    if (!open) return;
    if (!$("#appwin").hidden) closeApp();
    const q = $("#as-q");
    if (q) { q.value = ""; q.dispatchEvent(new Event("input")); setTimeout(() => q.focus(), 30); }
  }
  function openApp(name, tab) {
    if (name === "store") { setStore(true); return; }
    setStore(false);
    setTab(tab || S.tab);
  }
  function closeApp() {
    const w = $("#appwin");
    // The chrome flips first so the app shrinks back into the dock over the home
    // surface, the way chatly's exit variant reads; the layer hides once the
    // 250ms genie-out has finished.
    applyAppChrome(false);
    if (!w || w.hidden) { if (w) w.hidden = true; return; }
    genie("out");
    clearTimeout(closeApp._t);
    closeApp._t = setTimeout(() => {
      w.hidden = true; w.classList.remove("genie-out");
    }, 250);
  }

  // ---------------------------------------------------------------- HOME (5 UX variants)
  const HV_NAMES = ["Brief", "Team", "Today", "Board", "Inbox"];
  const CONN_LABEL = { local: "Files", origin: "Chat", telegram: "Telegram", discord: "Discord", slack: "Slack", whatsapp: "WhatsApp", signal: "Signal", all: "Everywhere" };
  const agentJob = (name) => (S.cron || []).find((j) => j._profile === name);
  const greet = () => { const h = new Date().getHours(); return h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening"; };
  // Design exploration is settled on Brief — no switcher UI. Other layouts
  // stay reachable via deep-link (#home/2..5) for internal review only.
  const hvSwitch = () => "";
  // A teammate waiting on an answer is a request, not an alarm — so this reads
  // as a list of messages from people, on a neutral surface. The old warning
  // colour and single-line layout let one long body text swamp the whole card.
  const approvalCards = (needsYes) => !needsYes.length ? "" : `
    <div class="card apv-card">
      <div class="apv-head">
        <b>Waiting on you</b>
        <span>${needsYes.length} ${needsYes.length === 1 ? "thing" : "things"}</span>
      </div>
      ${needsYes.map((t) => {
        const when = ago(t.blocked_at || t.updated_at || t.created_at);
        const m = blockMeta(t), why = blockWhy(t);
        // The reason the agent gave IS the request. Showing only the task title
        // hid the actual question behind a button that couldn't answer it.
        const ask = why || t.body || "";
        return `<div class="apv-item" data-open-task="${esc(t.id)}">
          <span class="apv-av">${mascot(t.assignee, 32)}</span>
          <div class="apv-body">
            <div class="apv-meta">
              <b>${esc(cap(t.assignee || "team"))}</b>
              <span>${esc(m.lbl)}</span>
              ${when ? `<i>${esc(when)}</i>` : ""}
              ${blockRepeat(t) ? `<i class="apv-again" title="Blocked for this reason more than once — the board escalates repeats to triage">asked before</i>` : ""}
            </div>
            <div class="apv-title">${esc(t.title || "Untitled")}</div>
            ${ask ? `<p class="apv-sum">${esc(ask)}</p>` : ""}
          </div>
          <div class="apv-act">${
            m.act === "answer"
              ? `<button class="btn primary sm" data-answer="${esc(t.id)}">Answer</button>`
            : m.act === "retry"
              ? `<button class="btn primary sm" data-retry="${esc(t.id)}">Run it again</button>`
            : m.act === "fix"
              ? `<button class="btn primary sm" data-open-task="${esc(t.id)}">See what it needs</button>`
              : `<button class="btn primary sm" data-approve="${esc(t.id)}">Approve</button>`
          }<button class="btn sm ghost" data-open-task="${esc(t.id)}">Open</button>
          </div>
        </div>`;
      }).join("")}
    </div>`;

  // Same shape as the approvals card, deliberately: both are "your move". The
  // difference is what the move is — a yes there, a retry decision here. These
  // used to be mixed into the approvals list, where an Approve button implied a
  // draft was waiting to go out when in fact nothing had been produced at all.
  const stoppedCards = (stopped) => !stopped.length ? "" : `
    <div class="card apv-card stop-card">
      <div class="apv-head">
        <b>Couldn't finish</b>
        <span>${stopped.length} stopped</span>
      </div>
      ${stopped.map((x) => {
        const i = stoppedInfo(x);
        return `<div class="apv-item" data-${i.isJob ? "open-job" : "open-task"}="${esc(x.id)}">
          <span class="apv-av">${mascot(i.who, 32)}</span>
          <div class="apv-body">
            <div class="apv-meta">
              <b>${esc(cap(i.who || "team"))}</b>
              <span>stopped after ${i.n} attempt${i.n === 1 ? "" : "s"}</span>
              ${i.when ? `<i>${esc(i.when)}</i>` : ""}
            </div>
            <div class="apv-title">${esc(i.title || "Untitled")}</div>
            <p class="apv-sum">${esc(i.lead)}${
              i.waiting ? ` ${i.waiting} later step${i.waiting === 1 ? "" : "s"} ${i.waiting === 1 ? "is" : "are"} still waiting on it.` : ""}</p>
          </div>
          <div class="apv-act">
            <button class="btn sm ghost" data-${i.isJob ? "open-job" : "open-task"}="${esc(x.id)}">What happened</button>
            <button class="btn primary sm" data-retry="${esc(i.id)}" data-mins="${i.give}">Give it ${i.give} min</button>
          </div>
        </div>`;
      }).join("")}
    </div>`;
  // Every Home layout renders both blocks through this, so a stopped run can
  // never be visible in one view and invisible in another.
  // Accounts an agent's role needs that nobody has connected yet. Grouped by
  // connector, not by agent, because that's the shape of the fix: one credential
  // pasted once clears every agent waiting on it.
  function connectorGaps() {
    const cs = (S.setup || {}).connectors;
    if (!cs) return null;                       // not loaded — claim nothing
    return Object.keys(cs)
      .map((k) => ({ key: k, label: cs[k].label || k, agents: cs[k].broken_on || [],
                     held: (cs[k].agents || []).length }))
      .filter((g) => g.agents.length)
      .sort((a, b) => b.agents.length - a.agents.length);
  }
  // Deliberately quieter than the approvals and stopped cards. Nothing is broken
  // and nothing is waiting on a decision — this is work the agents can't do yet,
  // a different urgency. A full card here would cry wolf on every fresh install.
  function gapStrip() {
    const gaps = connectorGaps();
    if (!gaps || !gaps.length) return "";
    const n = gaps.reduce((a, g) => a + g.agents.length, 0);
    return `<div class="gap-strip">
      <span class="gap-ico">${ic("plug", 16)}</span>
      <div class="gap-txt">
        <b>${gaps.length} account${gaps.length === 1 ? "" : "s"} still to connect</b>
        <em>${gaps.map((g) => `${esc(g.label)} — ${g.agents.length} agent${g.agents.length === 1 ? "" : "s"} waiting${
          g.held ? "" : ", nobody has it yet"}`).join(" · ")}</em>
      </div>
      <span class="gap-avs">${gaps[0].agents.slice(0, 4).map((a) => mascot(a, 22)).join("")}${
        n > 4 ? `<i>+${n - 4}</i>` : ""}</span>
      <button class="btn sm" data-tab-go="configure">Connect</button>
    </div>`;
  }
  const attentionCards = (c) => approvalCards(c.needsYes) + stoppedCards(c.stopped) + gapStrip();

  function renderHome() {
    const v = S.homeVariant || 1;
    if (v === 2) return renderHomeTeam();
    if (v === 3) return renderHomeToday();
    if (v === 4) return renderHomeBoard();
    if (v === 5) return renderHomeInbox();
    return renderHomeBrief();
  }

  // Blob mascots: gradient gem, shape picked by name. See mascot() below.
  const BLOBS = [
    "M12 2.2c2.6 0 3.3 1.8 5.3 2.4 2 .6 3.5 1.5 3.2 3.9-.3 2.2 1 3.1.6 5.2-.4 2.3-2.3 2.5-3.4 4.2-1.1 1.7-2.4 3-5 3s-4.2-1.1-5.5-2.8c-1.2-1.6-3.2-2-3.6-4.3-.3-2 .9-3.1.7-5.1-.2-2.3 1-3.4 3-4C9.2 4.1 9.5 2.2 12 2.2Z",
    "M12 2.6c1.4 0 2.2 1 3 2.2l5.6 8.6c.8 1.2 1.2 2.3.6 3.6-.7 1.5-2 2-3.5 2.2-3.8.5-7.6.5-11.4 0-1.5-.2-2.8-.7-3.5-2.2-.6-1.3-.2-2.4.6-3.6L9 4.8c.8-1.2 1.6-2.2 3-2.2Z",
    "M12 2c1.7 0 2.2 1.6 3.7 2 1.5.3 3-.5 4 .8s.2 2.7.9 4.1c.7 1.3 2.2 2 2.2 3.6s-1.5 2.3-2.2 3.6c-.7 1.4.2 2.9-.9 4.1-1 1.3-2.5.5-4 .9-1.5.3-2 1.9-3.7 1.9s-2.2-1.6-3.7-2c-1.5-.3-3 .5-4-.8s-.2-2.7-.9-4.1C2.7 14.8 1.2 14.1 1.2 12.5S2.7 10.2 3.4 8.9c.7-1.4-.2-2.9.9-4.1 1-1.3 2.5-.5 4-.9C9.8 3.6 10.3 2 12 2Z",
    "M12 2.4c3.2 0 5.5.3 7 1.8s1.8 3.8 1.8 7.8-.3 6.3-1.8 7.8-3.8 1.8-7 1.8-5.5-.3-7-1.8-1.8-3.8-1.8-7.8.3-6.3 1.8-7.8 3.8-1.8 7-1.8Z",
    "M12 2.3c1.9-.4 2.9 1.2 4.6 1.7 1.7.4 3.5-.2 4.4 1.4.9 1.5-.3 2.9-.2 4.6.1 1.7 1.5 3 .8 4.6-.7 1.6-2.5 1.7-3.8 2.8-1.3 1.1-1.8 2.9-3.5 3.2-1.7.3-2.8-1.2-4.5-1.5-1.7-.3-3.4.5-4.5-.9-1.1-1.4-.1-3-.5-4.6C4 12 2.5 11 2.7 9.3 3 7.6 4.7 7.2 5.8 6c1.1-1.3 1.2-3.1 2.9-3.6 1.2-.3 2.2.2 3.3-.1Z",
  ];
  // Each teammate reads as its own gem: a bright core falling off to a saturated
  // rim, so 50+ agents stay tellable apart at 20px. Shape and colour are picked
  // independently, which gives shapes × gems distinct identities rather than 5.
  const GEMS = [
    ["#DDD6FE", "#A78BFA", "#6D28D9"],  // violet
    ["#A7F3D0", "#34D399", "#0D9488"],  // spring
    ["#FBCFE8", "#F472B6", "#A21CAF"],  // magenta
    ["#C7D2FE", "#818CF8", "#4338CA"],  // indigo
    ["#A5F3FC", "#22D3EE", "#0E7490"],  // cyan
    ["#E9D5FF", "#C084FC", "#7E22CE"],  // purple
    ["#FECDD3", "#FB7185", "#BE123C"],  // rose
    ["#FDE68A", "#FBBF24", "#D97706"],  // amber
  ];
  // SVG gradient ids are document-global, so a per-render counter is the only
  // way two avatars on one screen don't collapse onto the first one's fill.
  let _gemSeq = 0;
  function mascot(name, size) {
    // Unique blob per teammate: position in the roster wins (no collisions),
    // hash only as fallback for names outside the current team.
    const idx = (S.profiles || []).filter((p) => !p.is_default).findIndex((p) => p.name === name);
    let h = 0; for (const ch of String(name || "?")) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    const seed = idx >= 0 ? idx : h;
    const d = BLOBS[seed % BLOBS.length];
    // Offset the gem ramp off the shape index so neighbours in the roster differ
    // in colour as well as silhouette.
    const [c0, c1, c2] = GEMS[(seed * 3 + (h % 3)) % GEMS.length];
    const id = `gem${++_gemSeq}`;
    const inner = Math.round(size * 0.58);
    return `<span class="tm-ava" style="width:${size}px;height:${size}px">
      <svg viewBox="0 0 24 24" style="width:${inner}px;height:${inner}px">
        <defs><radialGradient id="${id}" cx="34%" cy="26%" r="82%">
          <stop offset="0%" stop-color="${c0}"/>
          <stop offset="48%" stop-color="${c1}"/>
          <stop offset="100%" stop-color="${c2}"/>
        </radialGradient></defs>
        <path d="${d}" fill="url(#${id})"/>
      </svg></span>`;
  }

  // "Reach me at" (Image #14): dot · channel · value · toggle / Set up pill.
  // Real brand marks, inline so they work offline and in both themes.
  const CH_LOGO = {
    whatsapp: `<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="#25D366" d="M12 2a10 10 0 0 0-8.6 15L2 22l5.2-1.4A10 10 0 1 0 12 2Z"/><path fill="#fff" d="M9.2 7.4c-.2-.5-.4-.5-.6-.5h-.5c-.2 0-.5.1-.700.35-.25.25-.9.85-.9 2.1s.9 2.45 1.05 2.6c.15.2 1.8 2.85 4.45 3.9 2.2.85 2.65.7 3.15.65.5-.05 1.55-.63 1.75-1.25.2-.6.2-1.15.15-1.25-.05-.1-.2-.15-.45-.28-.25-.12-1.55-.76-1.78-.85-.24-.09-.42-.13-.6.13-.17.25-.67.85-.82 1.02-.15.18-.3.2-.55.07-.25-.13-1.1-.4-2.1-1.29-.78-.69-1.3-1.55-1.45-1.8-.15-.26-.02-.4.11-.52.11-.11.25-.3.37-.44.13-.15.17-.25.25-.42.09-.17.04-.32-.02-.45-.06-.12-.55-1.37-.78-1.87Z"/></svg>`,
    email: `<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><rect x="2" y="4.5" width="20" height="15" rx="2.5" fill="#EA4335"/><path d="M2.6 6.2 12 13l9.4-6.8" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
    telegram: `<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><circle cx="12" cy="12" r="10" fill="#2AABEE"/><path fill="#fff" d="M17.5 7.6 15.6 17c-.14.63-.52.78-1.05.49l-2.9-2.14-1.4 1.35c-.16.15-.29.29-.58.29l.2-2.96 5.4-4.88c.24-.2-.05-.32-.36-.12l-6.68 4.2-2.88-.9c-.63-.2-.64-.63.13-.93l11.25-4.34c.52-.19.98.12.81.94Z"/></svg>`,
  };
  // Replaces the old "Work log" (which just repeated the task titles already
  // shown above it). This shows what the team actually PRODUCED — the real
  // files, from the same feed the Files tab reads — because a finished task
  // you can't open is not an outcome.
  function deliverablesSection() {
    const outs = (S.allOutputs || []).slice(0, 6);
    if (!S.allOutputs) loadOutputs().then(() => { if (S.tab === "home") render(); });
    return `
      <div class="section-label">Latest deliverables <span class="right" data-tab-go="files">Open ›</span></div>
      <div class="card list-rows">${outs.length ? outs.map((o) => `
        <div class="row" data-fv-open="${esc(o.id)}">
          <span class="dl-ico">${ic("file", 13)}</span>
          <div class="desc"><b>${esc(o.name)}</b><em>${esc(cap(o.assignee || "team"))} · ${esc(o.task_title || "")}</em></div>
          <div class="when">${esc(ago(o.created_at))}</div><div class="chev">›</div>
        </div>`).join("")
        : `<div class="empty" style="border:0">${S.allOutputs ? "Files your team produces will land here." : "Loading…"}</div>`}</div>`;
  }
  function reachSection() {
    const platforms = S.status?.gateway_platforms || {};
    const chans = [
      { key: "whatsapp", name: "WhatsApp", val: platforms.whatsapp ? "Connected" : "Not set up yet" },
      { key: "email", name: "Email", val: platforms.email ? "Connected" : (USER_EMAIL || "Not set up yet") },
      { key: "telegram", name: "Telegram", val: platforms.telegram ? "Connected" : "Not set up yet" },
    ].map((c) => ({ ...c, on: !!platforms[c.key] }));
    const n = chans.filter((c) => c.on).length;
    return `
      <div class="section-label">Reach me at <span class="muted">${n} of ${chans.length} on</span><span class="right" data-tab-go="settings">Manage</span></div>
      <div class="card rm-card">${chans.map((c) => `
        <div class="reach-row">
          <span class="ch-logo ${c.on ? "" : "off"}">${CH_LOGO[c.key] || ""}</span>
          <div class="ch">${esc(c.name)}</div>
          <div class="val">${esc(c.val)}</div>
          ${c.on ? `<span class="pill ok">On</span>` : `<button class="btn sm" data-setup-ch="${esc(c.key)}">Set up</button>`}
        </div>`).join("")}</div>`;
  }

  // Tool chips: white squircles with recognizable product-style icons (like the
  // reference cards), derived from what each agent's duty actually uses.
  function toolChip(kind) {
    const G = {
      Files: '<path d="M3.5 8c0-1.1.9-2 2-2h4.2l1.8 1.8h7c1.1 0 2 .9 2 2V17c0 1.1-.9 2-2 2h-13c-1.1 0-2-.9-2-2V8Z" fill="#5AA7F7"/><path d="M3.5 10h17V9h-17v1Z" fill="#4285F4" opacity=".5"/>',
      GitHub: '<path d="M12 2.8a9.2 9.2 0 0 0-2.9 17.9c.5.1.6-.2.6-.4v-1.7c-2.5.6-3-1.1-3-1.1-.4-1-1-1.3-1-1.3-.9-.6.1-.6.1-.6.9.1 1.4 1 1.4 1 .8 1.4 2.2 1 2.7.8.1-.6.3-1 .6-1.2-2.1-.3-4.2-1.1-4.2-4.6 0-1 .3-1.8.9-2.5-.1-.2-.4-1.2.1-2.4 0 0 .8-.3 2.5 1a8.7 8.7 0 0 1 4.6 0c1.7-1.3 2.5-1 2.5-1 .5 1.2.2 2.2.1 2.4.6.7.9 1.5.9 2.5 0 3.5-2.1 4.3-4.2 4.5.3.3.6.9.6 1.7v2.5c0 .3.2.5.6.4A9.2 9.2 0 0 0 12 2.8Z" fill="#171717"/>',
      Browser: '<circle cx="12" cy="12" r="8.6" fill="#EA4335"/><path d="M12 12 5 7.4a8.6 8.6 0 0 0 2 12.3l5-7.7Z" fill="#34A853"/><path d="M12 12l8.3-2.4a8.6 8.6 0 0 1-8.6 11L12 12Z" fill="#FBBC05"/><circle cx="12" cy="12" r="4.4" fill="#fff"/><circle cx="12" cy="12" r="3.4" fill="#4285F4"/>',
      Web: '<circle cx="12" cy="12" r="8" fill="none" stroke="#3b82f6" stroke-width="1.7"/><path d="M4 12h16M12 4c-3 2.5-3 13.5 0 16M12 4c3 2.5 3 13.5 0 16" stroke="#3b82f6" stroke-width="1.3" fill="none"/>',
      Sheets: '<rect x="6" y="3.4" width="12" height="17.2" rx="2" fill="#0F9D58"/><path d="M8.6 10.2h6.8v6.4H8.6v-6.4Zm0 2.1h6.8M8.6 14.5h6.8M11 10.2v6.4" stroke="#fff" stroke-width="1" fill="none"/>',
      Docs: '<rect x="6" y="3.4" width="12" height="17.2" rx="2" fill="#4285F4"/><path d="M8.8 9.5h6.4M8.8 12h6.4M8.8 14.5h6.4M8.8 17h4" stroke="#fff" stroke-width="1.2"/>',
      Slack: '<rect x="11" y="4" width="2.4" height="6" rx="1.2" fill="#36C5F0"/><rect x="14.2" y="11" width="6" height="2.4" rx="1.2" fill="#2EB67D"/><rect x="10.6" y="14" width="2.4" height="6" rx="1.2" fill="#ECB22E"/><rect x="3.8" y="10.6" width="6" height="2.4" rx="1.2" fill="#E01E5A"/>',
      Telegram: '<circle cx="12" cy="12" r="8.6" fill="#229ED9"/><path d="M17 8 6.9 11.9c-.6.2-.6.7 0 .9l2.5.8.9 2.9c.2.6.6.7 1 .3l1.4-1.6 2.6 1.9c.5.3.9.1 1-.5l1.4-7.9c.1-.7-.2-1-.7-.7Z" fill="#fff"/>',
      WhatsApp: '<circle cx="12" cy="12" r="8.6" fill="#25D366"/><path d="M12 6.6a5.3 5.3 0 0 0-4.5 8.1L6.7 17l2.4-.7A5.3 5.3 0 1 0 12 6.6Z" fill="#fff"/>',
      Discord: '<circle cx="12" cy="12" r="8.6" fill="#5865F2"/><ellipse cx="9.6" cy="12.4" rx="1.1" ry="1.3" fill="#fff"/><ellipse cx="14.4" cy="12.4" rx="1.1" ry="1.3" fill="#fff"/><path d="M8 8.3c2.6-1 5.4-1 8 0l1.2 6.9-2.4 2-.8-1.3c-1.4.3-2.8.3-4.2 0L9 17.2l-2.4-2L8 8.3Z" fill="none" stroke="#fff" stroke-width="1.2"/>',
    };
    return `<span class="chip-sq" title="${esc(kind)}"><svg viewBox="0 0 24 24">${G[kind] || G.Files}</svg></span>`;
  }
  // The accounts this agent can actually reach. Read from the real MCP servers
  // registered on its profile (/local/setup), plus whether the credentials for
  // each are actually present. Previously this guessed from the description
  // text and always appended "Files", which showed accounts that didn't exist.
  function agentConnectors(name) {
    const su = S.setup;
    if (!su || !su.agents) return null;              // not loaded yet -> render nothing
    const row = su.agents.find((a) => a.name === name);
    if (!row) return [];
    return (row.connectors || []).map((k) => ({
      key: k,
      ready: !((su.connectors && su.connectors[k] && su.connectors[k].broken_on) || []).includes(name),
    }));
  }
  // Delivery targets are separate from accounts: where the OUTPUT goes.
  function agentDelivery(j) {
    return String((j && j.deliver) || "").split(",").map((d) => d.trim())
      .filter((d) => d && d !== "local");
  }

  // Team cards (Image #16, compact): collapsible section, capped grid for big teams.
  const TEAM_LIMIT = 6;
  function teamCards() {
    const c = columns();
    const busy = new Set(c.workingNow.map((t) => t.assignee));
    const crew = team();
    const head = `
      <div class="section-label">Your team <span class="muted">${busy.size} working, ${crew.length - busy.size} idle</span>
        <span class="right" data-hire>Hire someone ›</span>
        <button class="tm-fold" data-team-collapse title="${S.teamCollapsed ? "Expand" : "Collapse"}">${S.teamCollapsed ? "▸" : "▾"}</button></div>`;
    if (S.teamCollapsed) {
      return head + `<div class="card tm-strip" data-team-collapse>
        <div class="tm-stack">${crew.slice(0, 10).map((p) => mascot(p.name, 32)).join("")}</div>
        <span class="muted" style="font-size:13px">${crew.length} employee${crew.length === 1 ? "" : "s"} · ${busy.size} working</span>
        <span class="chev" style="margin-left:auto;color:var(--text-3)">›</span>
      </div>`;
    }
    const shown = S.teamAll ? crew : crew.slice(0, TEAM_LIMIT);
    return head + `
      <div class="tm-grid">
        ${shown.map((p) => {
          const prof = (S.profiles || []).find((x) => x.name === p.name) || {};
          const j = agentJob(p.name);
          const working = busy.has(p.name) || (j && j.latest_execution && ["running", "claimed"].includes(j.latest_execution.status));
          const when = j && j.last_ts ? ago(j.last_ts) : "not run yet";
          // The gate, on the team grid. Readiness comes from the fleet summary
          // already loaded for the vault page, so this costs no extra request.
          const rd = (S.readiness && S.readiness.byAgent && S.readiness.byAgent[p.name]) || null;
          const gated = rd && rd.state !== "ready";
          return `<div class="tm-card card ${gated ? (rd.blocked ? "held" : "incomplete") : ""}" data-agent="${esc(p.name)}">
            ${mascot(p.name, 52)}
            <button class="tm-menu" data-agent="${esc(p.name)}" title="Preferences">⋮</button>
            ${working ? `<span class="tm-live"><span class="spin" style="width:9px;height:9px;border-width:1.5px"></span>working</span>` : ""}
            <div class="tm-name">${esc(cap(p.name))}</div>
            ${gated ? `<div class="tm-gate">${reqPill(rd)}</div>` : ""}
            <div class="tm-desc">${esc(prof.description || p.description || "")}</div>
            <div class="tm-foot">
              <div class="tm-chips">${(() => {
                const cs = agentConnectors(p.name);
                if (cs === null) return "";                    // still loading — claim nothing
                if (!cs.length) return `<span class="tm-noconn">no accounts</span>`;
                return cs.map((c) => `<span class="tm-conn ${c.ready ? "" : "off"}"
                  title="${esc(connMeta(c.key).label)}${c.ready ? "" : " — credentials missing"}">${connIcon(c.key, 17)}</span>`).join("")
                  + agentDelivery(j).map((d) => `<span class="tm-conn" title="Delivers to ${esc(d)}">${connIcon(d, 17)}</span>`).join("");
              })()}</div>
              <div class="tm-meta">${esc(USER)} · ${esc(when)}</div>
            </div>
          </div>`;
        }).join("")}
      </div>
      ${crew.length > TEAM_LIMIT ? `<div style="text-align:center;margin:-16px 0 26px"><button class="btn sm ghost" data-team-all>${S.teamAll ? "Show less" : `Show all ${crew.length} ›`}</button></div>` : ""}`;
  }

  // V1 — BRIEF: narrative + approvals + team cards + reach-me. The rich default.
  // ---- Home header: minimal + expandable. One line by default, full
  // narrative tucked behind a disclosure for anyone who wants it.
  function briefHeaderHTML(c, crew, running, doneToday, nexts) {
    const next = nexts[0];
    const nextLine = next ? `<b>${esc(cap(next._profile))}</b>'s ${esc(next.name)} ${esc(fmtNext(next.next_ts))}` : "nothing scheduled";
    // Each clause counts a different thing, so none of them may double-count:
    // a run that couldn't finish is not "done", and it isn't a request either.
    const bits = [`${doneToday.length} done`];
    if (c.needsYes.length) bits.push(`${c.needsYes.length} need${c.needsYes.length === 1 ? "s" : ""} you`);
    if (c.stopped.length) bits.push(`${c.stopped.length} couldn't finish`);
    const oneLiner = `${bits.join(", ")}, next up ${nextLine}.`;
    const parts = [];
    if (running.length) parts.push(`${running.map((t) => `<b>${esc(cap(t.assignee))}</b>`).join(" and ")} ${running.length === 1 ? "is" : "are"} working right now — ${running.map((t) => esc(t.title)).join("; ")}.`);
    if (doneToday.length) parts.push(`So far today: ${doneToday.slice(0, 3).map((t) => `<b>${esc(cap(t.assignee))}</b> finished <span class="lnk" data-open-task="${esc(t.id)}">${esc(t.title)}</span>`).join(", ")}${doneToday.length > 3 ? ` and ${doneToday.length - 3} more` : ""}.`);
    return `
      <h1>${greet()}, ${esc(USER)}</h1>
      <p class="sub">${oneLiner}</p>
      ${attentionCards(c)}
      <details class="bh-more"><summary>Show today's work in full ›</summary>
        <p class="brief-p">${parts.join(" ") || "Nothing to add yet."}</p>
      </details>`;
  }
  // ---- Home task board (the design's four columns) -------------------------
  // Deliberately thinner than the Tasks-tab board: title, one line, and who is
  // on it. Anything more and Home stops being scannable, which is the whole
  // point of putting it under the team row.
  const KB_ICONS = {
    up: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M4 7h10M4 12h13M4 17h7"/></svg>`,
    work: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>`,
    needs: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="3.5" width="14" height="17" rx="2.5"/><path d="M9 9h6M9 13h6"/></svg>`,
    done: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>`,
  };
  // A finished-work column grows without bound — 78 done tasks turned this board
  // into an 8000px scroll. Home shows the top of each pile; Tasks holds the rest.
  const KB_MAX = 4;
  function kbCard(t) {
    // taskInput is what the person actually asked for — the right second line.
    let d = "";
    try { d = String(taskInput(t) || "").replace(/\s+/g, " ").trim(); } catch (_) { d = ""; }
    return `<div class="kb-card" data-open-task="${esc(t.id)}">
      <div class="kb-t">${esc(t.title || "Untitled")}</div>
      ${d ? `<div class="kb-d">${esc(d)}</div>` : ""}
      <div class="kb-who">${mascot(t.assignee, 22)}</div>
    </div>`;
  }
  function boardSection() {
    const c = columns();
    const cols = [
      { k: "up", label: "Upcoming", items: c.comingUp, empty: "Nothing scheduled" },
      { k: "work", label: "In progress", items: c.workingNow, empty: "Nothing running" },
      { k: "needs", label: "Awaiting approval", items: c.needsYes, empty: "Nothing waiting on you" },
      { k: "done", label: "Done", items: c.finished.filter((t) => !c.stopped.some((x) => x.id === t.id)), empty: "Nothing finished yet" },
    ];
    const head = `<div class="section-label">Task board
      <button class="tm-fold" data-board-collapse title="${S.boardCollapsed ? "Expand" : "Collapse"}">${S.boardCollapsed ? "▸" : "▾"}</button></div>`;
    if (S.boardCollapsed) return head;
    return head + `<div class="kb">
      ${cols.map((col) => `<div class="kb-col">
        <div class="kb-head">
          <span class="kb-ico ${col.k}">${KB_ICONS[col.k]}</span>
          <span class="kb-lbl">${col.label}</span>
          <span class="kb-n">${col.items.length}</span>
          <button class="kb-add" data-new-job title="Give your team something to do">+</button>
        </div>
        <div class="kb-list">${col.items.length
          ? col.items.slice(0, KB_MAX).map(kbCard).join("")
            + (col.items.length > KB_MAX
              ? `<button class="kb-more" data-tab="tasks">${col.items.length - KB_MAX} more in Tasks ›</button>`
              : "")
          : `<div class="kb-empty">${esc(col.empty)}</div>`}</div>
      </div>`).join("")}
    </div>`;
  }

  function renderHomeBrief() {
    // Home shows each agent's real accounts, so it needs the same live setup
    // state Configure uses. Until it lands the chips render nothing rather
    // than guessing.
    if (!S.setup) loadSetup().then(() => { if (S.tab === "home") render(); });
    if (!S.presets) loadPresets().then(() => { if (S.tab === "home") render(); });
    // Whether each employee can actually work is a Home-page fact, not a
    // Configure-page one — it is the first thing you want to know each morning.
    if (!S.readiness) loadReadiness().then(() => { if (S.tab === "home") render(); });
    const c = columns();
    const crew = team();
    const running = c.workingNow;
    const doneToday = c.finished.filter((t) => !c.stopped.some((x) => x.id === t.id));
    const nexts = (S.cron || []).filter((j) => j.next_ts).sort((a, b) => a.next_ts - b.next_ts);
    // Three things, each full width: what needs you (inside the header block),
    // who you have, what they produced. "Reach me at" moved to Configure — it is
    // setup, and setup does not belong on a page you open every morning.
    view.innerHTML = `${hvSwitch()}
      <div class="brief">
        ${briefHeaderHTML(c, crew, running, doneToday, nexts)}
        ${teamCards()}
        ${boardSection()}
        ${deliverablesSection()}
      </div>`;
  }

  // V2 — TEAM: people-first roster. You manage employees, not tasks.
  function renderHomeTeam() {
    const c = columns();
    const crew = team();
    const busy = new Set(c.workingNow.map((t) => t.assignee));
    view.innerHTML = `${hvSwitch()}
      <h1>${greet()}, ${esc(USER)}</h1>
      <p class="sub">Your team — ${crew.filter((p) => busy.has(p.name)).length} working, ${crew.length - crew.filter((p) => busy.has(p.name)).length} idle. <span class="lnk" data-hire style="color:var(--brand-ink);cursor:pointer">Hire someone ›</span></p>
      ${attentionCards(c)}
      <div class="roster" style="margin-top:${c.needsYes.length || c.stopped.length ? "20px" : "4px"}">
        ${crew.map((p) => {
          const j = agentJob(p.name);
          const working = busy.has(p.name) || (j && j.latest_execution && ["running", "claimed"].includes(j.latest_execution.status));
          const prof = (S.profiles || []).find((x) => x.name === p.name) || {};
          return `<div class="card ag-card">
            <div class="ag-top">${av(p.name)}<span class="ag-name">${esc(cap(p.name))}</span>
              <span class="ag-status ${working ? "on" : ""}">${working ? "● working" : "○ idle"}</span></div>
            <div class="ag-line">${esc(prof.description || p.description || "")}</div>
            ${j ? `<div class="ag-duty">↻ ${esc(j.name)} · ${esc(humanCron(j))}</div>` : `<div class="ag-duty muted">No scheduled duty yet</div>`}
            <div class="ag-conn">${j ? String(j.deliver || "local").split(",").map((d) => `<span class="conn-chip">${esc(CONN_LABEL[d.trim()] || d)}</span>`).join("") : ""}<span class="conn-chip">${esc((prof.model || "").split("/").pop() || "")}</span></div>
            <div class="ag-actions">
              ${j ? (working ? `<button class="btn sm" disabled><span class="spin"></span>Working…</button>` : `<button class="btn sm" data-run="${esc(j.id)}" data-prof="${esc(p.name)}">Run now</button>`) : ""}
              ${j ? `<button class="btn sm ghost" data-open-task="${esc(j.id)}">Details</button>` : ""}
            </div>
          </div>`;
        }).join("")}
      </div>`;
  }

  // V3 — TODAY: a calendar-day timeline. "What does my day look like?"
  function renderHomeToday() {
    const c = columns();
    const past = [];
    c.finished.forEach((t) => past.push({ ts: t.last_ts || t.completed_at, t,
      state: c.stopped.some((x) => x.id === t.id) ? "fail" : "done" }));
    const nowItems = c.workingNow.map((t) => ({ t, state: "run" }));
    const future = (S.cron || []).filter((j) => j.next_ts).sort((a, b) => a.next_ts - b.next_ts)
      .map((j) => ({ ts: j.next_ts, t: cronCard(j), state: "next" }));
    past.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    const today = future.filter((f) => isToday(f.ts)), later = future.filter((f) => !isToday(f.ts));
    const item = (e) => `<div class="tl-item ${e.state}" data-open-task="${esc(e.t.id)}">
        <span class="tl-time">${e.state === "run" ? "now" : e.ts ? clock(e.ts) : ""}</span>
        ${av(e.t.assignee, "sm")}<span class="tl-title">${esc(e.t.title)}</span>
        ${e.state === "run" ? `<span class="badge brand"><span class="spin" style="width:9px;height:9px;border-width:1.5px"></span>working</span>`
          : e.state === "fail" ? `<span class="badge err">couldn't finish</span>`
          : e.state === "done" ? `<span class="badge ok">done</span>` : `<span class="tl-eta">${esc(fmtNext(e.ts))}</span>`}
      </div>`;
    view.innerHTML = `${hvSwitch()}
      <h1>${greet()}, ${esc(USER)}</h1>
      <p class="sub">${c.needsYes.length ? `<b>${c.needsYes.length} waiting on you</b> · ` : ""}Your team's day, in order.</p>
      ${attentionCards(c)}
      <div class="tl" style="margin-top:${c.needsYes.length || c.stopped.length ? "22px" : "6px"}">
        ${past.length ? `<div class="tl-sec">Earlier today</div>${past.map(item).join("")}` : ""}
        <div class="tl-now"><span>now</span></div>
        ${nowItems.length ? nowItems.map(item).join("") : `<div class="tl-item quiet"><span class="tl-time"></span><span class="tl-title muted">Nothing running this minute</span></div>`}
        ${today.length ? `<div class="tl-sec">Later today</div>${today.map(item).join("")}` : ""}
        ${later.length ? `<div class="tl-sec">Coming up</div>${later.slice(0, 5).map(item).join("")}` : ""}
      </div>`;
  }

  // V4 — BOARD: mission control. Three numbers, everything else on demand.
  function renderHomeBoard() {
    const c = columns();
    if (!S.mcSel) S.mcSel = c.needsYes.length ? "needs" : c.stopped.length ? "stop" : c.workingNow.length ? "work" : "done";
    const tiles = [
      { k: "needs", n: c.needsYes.length, lbl: "Waiting on you", cls: "warn" },
      { k: "work", n: c.workingNow.length, lbl: "Working now", cls: "brand" },
      { k: "done", n: c.finished.length - c.stopped.length, lbl: "Done today", cls: "ok" },
      // Only shown when there's something to show — an ever-present "0 stopped"
      // tile turns a healthy board into a permanent reminder of failure.
      ...(c.stopped.length ? [{ k: "stop", n: c.stopped.length, lbl: "Couldn't finish", cls: "err" }] : []),
      { k: "up", n: c.comingUp.length, lbl: "Scheduled", cls: "" },
    ];
    const list = { needs: c.needsYes, work: c.workingNow, stop: c.stopped,
      done: c.finished.filter((t) => !c.stopped.some((x) => x.id === t.id)), up: c.comingUp }[S.mcSel] || [];
    view.innerHTML = `${hvSwitch()}
      <h1>${greet()}, ${esc(USER)}</h1>
      <p class="sub">Tap a number. That's the whole interface.</p>
      <div class="mc">${tiles.map((t) => `
        <button class="mc-tile ${t.cls} ${S.mcSel === t.k ? "on" : ""}" data-mc="${t.k}">
          <div class="n">${t.n}</div><div class="lbl">${t.lbl}</div>
        </button>`).join("")}</div>
      ${S.mcSel === "needs" && list.length ? approvalCards(list)
        : S.mcSel === "stop" && list.length ? stoppedCards(list)
        : `<div class="card list-rows">${list.length ? list.map((t) => `
        <div class="row" data-open-task="${esc(t.id)}">
          ${av(t.assignee, "sm")}<div class="name">${esc(cap(t.assignee || "team"))}</div>
          <div class="desc">${esc(t.title)}</div>
          <div class="when">${t._cron && S.mcSel === "up" ? esc(fmtNext(t.next_ts)) : S.mcSel === "done" ? clock(t.last_ts || t.completed_at) : ""}</div><div class="chev">›</div>
        </div>`).join("") : `<div class="empty">Nothing here right now.</div>`}</div>`}`;
  }

  // V5 — INBOX: a feed of messages from your employees, attention-sorted.
  function renderHomeInbox() {
    const c = columns();
    const items = [];
    c.needsYes.forEach((t) => items.push(`
      <div class="feed-item">${av(t.assignee)}<div class="fi-body">
        <div class="fi-head"><span class="fi-name">${esc(cap(t.assignee))}</span><span class="fi-time">waiting</span></div>
        <div class="fi-text">Wants your OK: <b>${esc(t.title)}</b>${t.body ? ` — ${esc(t.body)}` : ""}</div>
        <div class="actions" style="margin-top:9px">${blockBtn(t)}<button class="btn sm" data-open-task="${esc(t.id)}">Read first</button></div>
      </div></div>`));
    c.workingNow.forEach((t) => items.push(`
      <div class="feed-item" data-open-task="${esc(t.id)}">${av(t.assignee)}<div class="fi-body">
        <div class="fi-head"><span class="fi-name">${esc(cap(t.assignee))}</span><span class="fi-time"><span class="spin" style="width:10px;height:10px;border-width:1.5px"></span></span></div>
        <div class="fi-text">Working on <b>${esc(t.title)}</b> right now.</div>
      </div></div>`));
    c.stopped.forEach((x) => {
      const i = stoppedInfo(x);
      items.push(`
      <div class="feed-item">${av(i.who)}<div class="fi-body">
        <div class="fi-head"><span class="fi-name">${esc(cap(i.who))}</span><span class="fi-time">stopped</span></div>
        <div class="fi-text">Couldn't finish <b>${esc(i.title)}</b> — ${esc(i.lead)}</div>
        <div class="actions" style="margin-top:9px"><button class="btn primary sm" data-retry="${esc(i.id)}" data-mins="${i.give}">Give it ${i.give} min</button><button class="btn sm" data-${i.isJob ? "open-job" : "open-task"}="${esc(x.id)}">What happened</button></div>
      </div></div>`);
    });
    const stoppedIds = new Set(c.stopped.map((x) => x.id));
    c.finished.filter((t) => !stoppedIds.has(t.id)).forEach((t) => items.push(`
      <div class="feed-item" data-open-task="${esc(t.id)}">${av(t.assignee)}<div class="fi-body">
        <div class="fi-head"><span class="fi-name">${esc(cap(t.assignee))}</span><span class="fi-time">${clock(t.last_ts || t.completed_at)}</span></div>
        <div class="fi-text">Finished <b>${esc(t.title)}</b>. <span class="lnk" style="color:var(--brand-ink)">See what happened ›</span></div>
      </div></div>`));
    const nexts = (S.cron || []).filter((j) => j.next_ts).sort((a, b) => a.next_ts - b.next_ts);
    view.innerHTML = `${hvSwitch()}
      <h1>${greet()}, ${esc(USER)}</h1>
      <p class="sub">${c.needsYes.length ? `<b>${c.needsYes.length} waiting on you.</b>`
        : c.stopped.length ? `<b>${c.stopped.length} run${c.stopped.length === 1 ? "" : "s"} couldn't finish.</b>`
        : "You're all caught up."}</p>
      <div class="card feed">${items.length ? items.join("") : `<div class="empty" style="border:0">No messages yet — your team reports here as they work.</div>`}</div>
      ${nexts.length ? `<p class="sub" style="margin-top:14px">${nexts.length} scheduled — next: <b>${esc(cap(nexts[0]._profile))}</b> ${esc(fmtNext(nexts[0].next_ts))}</p>` : ""}`;
  }

  function renderHomeLegacy() {
    const { needsYes } = columns();
    const crew = team();
    const tc = teamCount();
    const platforms = S.status?.gateway_platforms || {};
    const channels = [
      { ch: "WhatsApp", on: !!platforms.whatsapp, val: platforms.whatsapp ? "connected" : "+92 3XX XXX XXXX" },
      { ch: "Email", on: !!platforms.email, val: "hamza.shah@imagine.art" },
      { ch: "Telegram", on: !!platforms.telegram, val: platforms.telegram ? "connected" : "Not set up yet" },
    ];
    const chOn = channels.filter((c) => c.on).length;

    const hour = new Date().getHours();
    const greet = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";

    const approvalsHtml = needsYes.length
      ? `<div class="card approvals">${needsYes.map((t) => `
          <div class="approval">
            <span>${dot(t.assignee)}</span>
            <div class="txt"><b>${esc(t.title || "Untitled")}</b>${t.body ? " — " + esc(t.body) : ""}</div>
            <div class="actions">
              ${blockBtn(t)}
              <button class="btn sm" data-open-task="${esc(t.id)}">Read first</button>
            </div>
          </div>`).join("")}</div>`
      : `<div class="empty">Nothing needs your approval. Everything's running. ✨</div>`;

    const teamHtml = crew.length
      ? `<div class="card list-rows">${crew.map((p) => `
          <div class="row">
            ${av(p.name)}
            <div class="name">${esc(cap(p.name))}</div>
            <div class="desc">${esc(p.line)}</div>
            <div class="when">${p.running ? "now" : "idle"}</div>
            <div class="chev">›</div>
          </div>`).join("")}</div>`
      : `<div class="empty">No employees hired yet.</div>`;

    view.innerHTML = `
      <h1>${greet}, ${esc(USER)}</h1>
      <p class="sub">${needsYes.length ? `<b>${needsYes.length} ${needsYes.length === 1 ? "thing" : "things"}</b> ${needsYes.length === 1 ? "is" : "are"} waiting on you.` : "Nothing needs you right now."} Everything else is running.</p>

      <div class="section-label">Waiting on you ${needsYes.length ? `<span class="count">${needsYes.length} to sort out</span>` : ""}</div>
      ${approvalsHtml}

      <div class="section-label">Your team <span class="muted">${tc.running} working, ${tc.resting} resting</span><span class="right" data-hire>Hire someone</span></div>
      ${teamHtml}

      <div class="grid-2" style="margin-top:26px">
        <div>
          <div class="section-label">Hire someone new <span class="muted">${(S.presets || []).length} ready-made roles</span></div>
          <div class="hire-grid">
            ${(S.presets || []).filter((c) => !c.hired).slice(0, 3).map((c) => `
              <div class="card hire-card">
                <span class="mk-ico">${c.icon}</span>
                <h4>${mkT(c.title)}</h4>
                <p>${mkT(c.tagline)}</p>
                <button class="btn sm" data-mk-hire="${esc(c.key)}">Hire</button>
              </div>`).join("") || `<div class="ph-sub">Everyone in the marketplace is already on your team.</div>`}
          </div>
        </div>
        <div>
          <div class="section-label">Reach me at <span class="muted">${chOn} of ${channels.length} on</span></div>
          <div class="card panel">
            ${channels.map((c) => `
              <div class="reach-row">
                <span class="dot ${c.on ? "" : "off"}"></span>
                <div class="ch">${esc(c.ch)}</div>
                <div class="val">${esc(c.val)}</div>
                ${c.on ? "" : `<button class="btn sm ghost">Set up</button>`}
              </div>`).join("")}
          </div>
        </div>
      </div>`;
  }
  // No invented descriptions. Profiles carry a real one from the BE; a hired
  // marketplace agent also has its tagline. Anything else says nothing.
  const roleGuess = (n) => {
    const pr = (S.presets || []).find((x) => x.key === String(n).toLowerCase());
    return (pr && pr.tagline) || "";
  };

  // ---------------------------------------------------------------- TASKS
  function renderTasks() {
    if (S.taskView === "list") S.taskView = "board";
    const sub = `
      <div class="tasks-head">
        <div class="tabs" id="taskTabs">
          <button data-tv="board" class="${S.taskView === "board" ? "active" : ""}">Board</button>
          <button data-tv="calendar" class="${S.taskView === "calendar" ? "active" : ""}">Calendar</button>
        </div>
        <div class="spacer" style="flex:1"></div>
        <button class="btn sm" data-playbooks>${ic("play", 14)} Playbooks</button>
      </div>`;
    view.innerHTML = sub + (S.taskView === "calendar" ? calendarHtml() : boardHtml());
    hydrateOutputs();
  }

  // ---------- MOCK DETAIL DRAWERS (design surface for task/job detail) ------
  // Anatomy we're designing: ASKED (input) → DID (activity) → PRODUCED (output)
  // → WHY (only when it went wrong) → meta chips → state-dependent actions.
  S.mocks = S.mocks || {};
  const chip = (t, cls = "") => `<span class="dw-tag ${cls}">${esc(t)}</span>`;
  const sect = (k, body) => `<div class="dsec"><div class="dsec-k">${esc(k)}</div>${body}</div>`;
  const actLine = (a) => `<div class="act ${a[0]}">${a[0] === "done" ? "✓" : a[0] === "fail" ? "✕" : `<span class="spin" style="width:11px;height:11px;border-width:1.5px"></span>`}<span>${esc(a[1])}</span>${a[2] ? `<em>${esc(a[2])}</em>` : ""}</div>`;
  const fileBtn = (f, pending) => `<button class="artifact${pending ? " pending" : ""}" ${pending ? "disabled" : `data-artifact="${esc(f)}"`}>${ic("file", 13)} ${esc(f)}${pending ? " · pending" : ""}</button>`;

  function openMockTask(id) {
    const t = S.mocks[id]; if (!t) return;
    const st = t._state || "done";
    const stateChip = { working: ["Working now", "run"], done: ["Done", "ok"], failed: ["Couldn't finish", "err"],
      needs_you: ["Needs your yes", "warn"], over_budget: ["Paused — budget", "warn"], retrying: ["Retrying", "warn"],
      waiting_on: ["Waiting", ""], queued: ["Queued", ""], scheduled: ["Scheduled", ""], cancelled: ["Cancelled", ""] }[st] || [st, ""];
    const m = t._meta || {};
    drawer.className = "drawer";
    drawerShow(`
      <div class="dw-head">
        <span class="mascot-wrap">${mascot(t.assignee, 40)}<span class="ci-badge">${connIcons(S.records[t.id], { size: 16 })}</span></span>
        <div><div class="who">${esc(cap(t.assignee))}</div>
          <div class="role">${esc(t._sub || t.title)}</div></div>
        <button class="dw-close" data-dw-close style="margin-left:auto">×</button></div>
      <div class="dw-body">
        <h3 class="dw-title">${esc(t.title)}</h3>
        <div class="dw-meta">${chip(stateChip[0], stateChip[1])}${m.dur ? chip(m.dur) : ""}${m.cost ? chip(m.cost) : ""}${m.model ? chip(m.model) : ""}${t._retrying ? chip(`Attempt ${t._retrying.n} of ${t._retrying.max}`, "warn") : ""}${t._goal ? chip(`Attempt ${t._goal.n} of ${t._goal.max}`) : ""}</div>

        ${sect("What it was asked", `
          <div class="dbody">${esc(t._in?.brief || t.body || "—")}</div>
          <div class="dkv"><span>From</span><b>${esc(t._in?.from || "You, in chat")}</b></div>
          ${t._in?.files?.length ? `<div class="dkv"><span>Files given</span><b>${t._in.files.map((f) => fileBtn(f)).join(" ")}</b></div>` : ""}
          ${t._in?.received ? `<div class="dkv"><span>Received from earlier steps</span><b>${t._in.received.map((f) => fileBtn(f)).join(" ")}</b></div>` : ""}`)}

        ${t._did?.length ? sect(st === "working" ? "What it's doing" : "What it did", t._did.map(actLine).join("")) : ""}

        ${t._batch ? sect("Items", t._batch.items.map((it, i) => `<div class="act ${i < t._batch.done ? "done" : i === t._batch.done ? "run" : "wait"}">${i < t._batch.done ? "✓" : i === t._batch.done ? `<span class="spin" style="width:11px;height:11px;border-width:1.5px"></span>` : "○"}<span>${esc(it)}</span></div>`).join("")) : ""}

        ${t._out ? sect("What it produced", `
          ${t._out.text ? `<div class="dout">${esc(t._out.text)}</div>` : ""}
          ${t._out.silent ? `<div class="dbody muted">Nothing new to report — it checked and there was no change.</div>` : ""}
          ${t._out.files?.length ? `<div class="dfiles">${t._out.files.map((f) => fileBtn(f, t._out.pending)).join("")}</div>` : ""}
          ${t._out.where ? `<div class="dkv"><span>Saved to</span><b>${esc(t._out.where)}</b></div>` : ""}`) : ""}

        ${t._why ? sect("Why it stopped", `<div class="dwhy">${esc(t._why)}</div>${t._whyHint ? `<div class="dbody muted">${esc(t._whyHint)}</div>` : ""}`) : ""}

        ${t._draft ? sect("What it wants to send", `<div class="ap-frame"><div class="ap-frame-b">${esc(t._draft)}</div></div>${t._risky ? `<div class="ap-warn">⚠ This goes out to real people and can't be unsent.</div>` : ""}`) : ""}
      </div>
      <div class="dw-foot">
        ${st === "needs_you" ? `<button class="btn primary sm">Yes, send it</button><button class="btn sm">Edit first</button>` : ""}
        ${st === "working" ? `<button class="btn sm">Stop</button>` : ""}
        ${["failed", "retrying"].includes(st) ? `<button class="btn brand sm">Try again</button>` : ""}
        ${st === "over_budget" ? `<button class="btn brand sm">Raise budget</button>` : ""}
        ${st === "done" ? `<button class="btn sm">Run again</button>` : ""}
        <button class="btn sm ghost" data-dw-close style="margin-left:auto">Close</button>
      </div>`);
  }

  function openMockJob(id) {
    const j = S.mocks[id]; if (!j) return;
    const label = { planning: ["Planning", ""], queued: ["Queued", ""], working: ["Working", "run"], review: ["Checking the work", "run"],
      needs_you: ["Needs your yes", "warn"], done: ["Done", "ok"], partial: ["Partly done", "err"], failed: ["Couldn't finish", "err"],
      stalled: ["Stalled", "warn"], over_budget: ["Paused — budget", "warn"], cancelled: ["Cancelled", ""] }[j.state] || [j.state, ""];
    const m = j._meta || {};
    const steps = (j._steps || []).map((s) => `
      <div class="jstep ${s.st}" ${s.mock ? `data-open-mock="${esc(s.mock)}"` : ""}>
        <span class="jstep-i">${s.st === "done" ? "✓" : s.st === "fail" ? "✕" : s.st === "working" ? `<span class="spin" style="width:11px;height:11px;border-width:1.5px"></span>` : s.st === "needs_you" ? "!" : s.st === "waiting_on" ? "⋯" : "○"}</span>
        ${mascot(s.who, 22)}
        <div class="jstep-t"><b>${esc(s.title)}</b><span>${esc(cap(s.who))} · ${esc(s.note)}</span>
          ${s.got ? `<span class="handoff">↳ received ${s.got.map((f) => fileBtn(f)).join(" ")}</span>` : ""}</div>
        ${s.mock ? `<span class="chev">›</span>` : ""}</div>`).join("");
    drawer.className = "drawer";
    drawerShow(`
      <div class="dw-head"><div><div class="who">${esc(j.title)}</div>
        <div class="role">${j.total} steps · ${j.agents.map(cap).join(", ")}</div></div>
        <button class="dw-close" data-dw-close style="margin-left:auto">×</button></div>
      <div class="dw-body">
        <div class="dw-meta">${chip(label[0], label[1])}${chip(`${j.done} of ${j.total} done`)}${j.failed ? chip(`${j.failed} failed`, "err") : ""}${m.dur ? chip(m.dur) : ""}${m.cost ? chip(m.cost) : ""}</div>
        ${j._goal ? sect("The goal", `<div class="dbody">${esc(j._goal)}</div><div class="dkv"><span>Asked by</span><b>${esc(j._from || "You, in chat")}</b></div>`) : ""}
        ${sect("Steps", `<div class="jsteps">${steps || `<div class="dbody muted">Still working out the steps…</div>`}</div>`)}
        ${j._out ? sect(j.state === "done" ? "What you got" : "What you'll get", `
          ${j._out.text ? `<div class="dout">${esc(j._out.text)}</div>` : ""}
          ${j._out.files?.length ? `<div class="dfiles">${j._out.files.map((f) => fileBtn(f, j._out.pending)).join("")}</div>` : ""}`) : ""}
        ${j._why ? sect("What went wrong", `<div class="dwhy">${esc(j._why)}</div>`) : ""}
        <div class="ph-sub" style="margin-top:12px">Steps run in parallel unless they depend on an earlier one. Tap a step to see its input and output.</div>
      </div>
      <div class="dw-foot">
        ${j.state === "needs_you" ? `<button class="btn primary sm">Yes, send it</button>` : ""}
        ${["failed", "partial"].includes(j.state) ? `<button class="btn brand sm">Retry what failed</button>` : ""}
        ${j.state === "over_budget" ? `<button class="btn brand sm">Raise budget</button>` : ""}
        ${j.state === "working" ? `<button class="btn sm">Stop the job</button>` : ""}
        <button class="btn sm ghost" data-dw-close style="margin-left:auto">Close</button>
      </div>`);
  }

  // ================= STATES GALLERY (design mock, #states) =================
  // Renders EVERY defined state through the REAL card components, so design
  // changes propagate here automatically. Mock data only — never live.
  function renderStates() {
    const A = "researcher", B = "support", C = "social";
    const mj = (k, o) => ({ _job: true, id: "mj_" + k, steps: [{ id: "ms_" + k, assignee: C, _col: "blocked", block_kind: "needs_input" }], failed: 0, done: 0, total: 3, agents: [A, B, C], states: ["queued", "queued", "queued"], title: o.title, ...o });
    const mt = (k, o) => ({ id: "mt_" + k, assignee: o.assignee || C, title: o.title, ...o });

    const JOBS = [
      ["planning", "The manager is still working out the steps", mj("plan", { state: "planning", title: "Prepare the Q3 launch", states: ["queued", "queued", "queued"] })],
      ["queued", "Steps exist, nothing has started", mj("q", { state: "queued", title: "Refresh the pricing page copy", states: ["queued", "queued", "queued"] })],
      ["working · parallel", "Two agents running at once", mj("w2", { state: "working", title: "Write the launch blog intro", done: 0, states: ["working", "working", "waiting_on"] })],
      ["working · sequential", "One step at a time", mj("w1", { state: "working", title: "Publish the changelog", done: 1, states: ["done", "working", "waiting_on"] })],
      ["handing off", "Between steps — nothing running this second", mj("ho", { state: "working", title: "Competitor teardown", done: 2, states: ["done", "done", "ready"] })],
      ["needs a yes", "An agent paused for your approval", mj("ny", { state: "needs_you", title: "Send the outreach batch", done: 2, states: ["done", "done", "needs_you"] })],
      ["review", "Work done, orchestrator checking it", mj("rv", { state: "review", title: "Weekly market digest", done: 3, states: ["done", "done", "done"] })],
      ["done", "All steps complete", mj("dn", { state: "done", title: "Customer blurb from research", done: 3, states: ["done", "done", "done"] })],
      ["partial", "Finished, but something failed", mj("pt", { state: "partial", title: "Refresh all 3 landing pages", done: 2, failed: 1, states: ["done", "done", "done"] })],
      ["failed", "Critical path died", mj("fl", { state: "failed", title: "Migrate the docs site", done: 1, failed: 2, states: ["done", "done", "done"] })],
      ["stalled", "Blocked by something we can't do", mj("st", { state: "stalled", title: "Test checkout on mobile", done: 1, states: ["done", "waiting_on", "waiting_on"] })],
      ["over budget", "Spend cap hit mid-job", mj("ob", { state: "over_budget", title: "Deep research on 10 competitors", done: 4, total: 10, states: ["done", "done", "done", "done", "queued", "queued", "queued", "queued", "queued", "queued"] })],
      ["cancelled", "You stopped it", mj("cn", { state: "cancelled", title: "Draft the investor update", done: 1, states: ["done", "queued", "queued"] })],
    ];

    const TASKS = [
      ["scheduled", "A recurring duty, next run known", mt("sch", { assignee: A, _cron: true, title: "Daily ImagineArt briefing", schedule: "Daily 9:00 AM", next_ts: Math.floor(Date.now() / 1000) + 5400, body: "Research competitor moves, model releases, pricing changes." }), "coming"],
      ["queued", "Waiting for a free slot", mt("qd", { assignee: B, title: "Answer the 4 new support emails", body: "Draft replies for anything about refunds or billing." }), "coming"],
      ["working", "Running right now", mt("wk", { assignee: C, title: "Write one launch tweet", started_at: Math.floor(Date.now() / 1000) - 95, body: "Under 200 characters, save to tweet.md" }), "working"],
      ["waiting on", "Gated on an earlier step", mt("wt", { assignee: C, title: "Combine into a customer blurb", _waitingOn: "Waiting on 2 earlier steps" }), "coming"],
      ["retrying", "Failed once, trying again", mt("rt", { assignee: B, title: "Log this week's receipts", _retrying: { n: 2, max: 3 }, _failReason: "Timed out reading the spreadsheet" }), "working"],
      ["done · text", "Finished with a written answer", mt("dt", { assignee: A, _cron: true, title: "Daily ImagineArt briefing", last_ts: Math.floor(Date.now() / 1000) - 5400, last_status: "ok" }), "finished"],
      ["done · file", "Finished and produced an artifact", mt("df", { assignee: C, _cron: true, title: "Daily post drafts", last_ts: Math.floor(Date.now() / 1000) - 1800, last_status: "ok" }), "finished"],
      ["done · nothing new", "Ran, honestly had nothing to say", mt("ds", { assignee: A, _cron: true, title: "Competitor watch", last_ts: Math.floor(Date.now() / 1000) - 900, last_status: "ok" }), "finished"],
      ["failed", "Couldn't finish", mt("fl", { assignee: A, _cron: true, _failed: true, title: "Daily ImagineArt briefing", last_ts: Math.floor(Date.now() / 1000) - 600, last_status: "error", _failReason: "The research site blocked us. Nothing was lost." }), "finished"],
      ["over budget", "Stopped by the spend cap", mt("ob", { assignee: A, title: "Deep research on Krea", _over_budget: "Today's $2 budget is used up. Resumes at 9:00 AM." }), "finished"],
      ["batch", "One agent, many items", mt("bt", { assignee: A, title: "Research these 5 competitors", _batch: { done: 3, total: 5 }, body: "Krea, Runway, Pika, Luma, Higgsfield" }), "working"],
      ["goal loop", "Keeps going until it's good", mt("gl", { assignee: C, title: "Refine the landing headline", _goal: { n: 3, max: 8 }, body: "Keep iterating until it passes the clarity check." }), "working"],
      ["cancelled", "You stopped it", mt("cn", { assignee: B, title: "Send the winback campaign", _cancelled: true }), "finished"],
    ];

    const APPROVALS = [
      ["approval · plain", "Reversible action", { id: "ma1", assignee: C, title: "Publish the scheduled post", body: "Speed you can feel — and a bill you won't. imagine.art" }],
      ["approval · irreversible", "Adds a consequence line", { id: "ma2", assignee: B, title: "Send the refund reply to Ayesha", body: "Hi Ayesha — you're right, order #4412 was charged twice. I've started the refund for Rs 2,400; it lands in 3-5 working days." }],
    ];

    // ---- detail payloads: what each card contains when you open it ----
    const DET = {
      // JOBS
      mj_plan: { _goal: "Get everything ready for the Q3 launch — research, copy, and a checklist.", _steps: [], _meta: { dur: "12s" } },
      mj_q:    { _goal: "Rewrite the pricing page so the tiers are clearer.", _meta: { cost: "$0.00 so far" },
                 _steps: [{ who: A, title: "Pull competitor pricing", st: "queued", note: "queued" }, { who: C, title: "Rewrite the tiers", st: "waiting_on", note: "waiting on 1 step" }, { who: B, title: "Check FAQ still matches", st: "waiting_on", note: "waiting on 1 step" }] },
      mj_w2:   { _goal: "Write a blog intro for the new video model, grounded in the market and real customer questions.", _meta: { dur: "1m 20s", cost: "$0.006" },
                 _steps: [{ who: A, title: "Analyse the market", st: "working", note: "working now", mock: "mt_wk" }, { who: B, title: "Draft 8 FAQ entries", st: "working", note: "working now" }, { who: C, title: "Write the blog intro", st: "waiting_on", note: "waiting on 2 steps" }],
                 _out: { files: ["blog-intro.md"], pending: true } },
      mj_w1:   { _goal: "Publish this week's changelog.", _meta: { dur: "2m 05s", cost: "$0.009" },
                 _steps: [{ who: A, title: "Collect merged PRs", st: "done", note: "done · 48s", mock: "mt_dt" }, { who: C, title: "Write the changelog", st: "working", note: "working now", got: ["prs.md"] }, { who: B, title: "Post it to the docs site", st: "waiting_on", note: "waiting on 1 step" }] },
      mj_ho:   { _goal: "Full teardown of our closest competitor.", _meta: { dur: "3m 41s", cost: "$0.014" },
                 _steps: [{ who: A, title: "Feature comparison", st: "done", note: "done · 1m 50s" }, { who: B, title: "Pricing comparison", st: "done", note: "done · 1m 12s" }, { who: C, title: "Write the summary", st: "ready", note: "starting now", got: ["features.md", "pricing.md"] }] },
      mj_ny:   { _goal: "Send the outreach batch to the 40 leads from last week.", _meta: { dur: "4m 12s", cost: "$0.021" },
                 _steps: [{ who: A, title: "Score the 40 leads", st: "done", note: "done" }, { who: C, title: "Write the emails", st: "done", note: "done · 40 drafts" }, { who: B, title: "Send them", st: "needs_you", note: "needs your yes", got: ["emails.md"], mock: "ma2" }],
                 _out: { text: "40 emails are drafted and ready. Nothing sends until you say yes." } },
      mj_rv:   { _goal: "Weekly market digest for Monday.", _meta: { dur: "5m 02s", cost: "$0.018" },
                 _steps: [{ who: A, title: "Scan the week's news", st: "done", note: "done" }, { who: A, title: "Check pricing changes", st: "done", note: "done" }, { who: C, title: "Write the digest", st: "done", note: "done", got: ["news.md", "pricing.md"] }],
                 _out: { text: "Digest written — 6 items, 2 flagged as worth acting on.", files: ["digest.md"] } },
      mj_dn:   { _goal: "Turn our strengths and taglines into one customer-facing blurb.", _meta: { dur: "1m 45s", cost: "$0.004" },
                 _steps: [{ who: A, title: "List 3 strengths", st: "done", note: "done · 22s", mock: "mt_dt" }, { who: B, title: "Write 3 taglines", st: "done", note: "done · 18s" }, { who: C, title: "Combine into a blurb", st: "done", note: "done · 25s", got: ["strengths.md", "taglines.md"] }],
                 _out: { text: "ImagineArt turns an idea into finished video without the studio. Vertical studios, a built-in audio suite, and a plugin ecosystem mean you go from prompt to publish in one place. Dream it. ImagineArt makes it real.", files: ["blurb.md"] } },
      mj_pt:   { _goal: "Refresh the copy on all 3 landing pages.", _meta: { dur: "6m 30s", cost: "$0.022" },
                 _steps: [{ who: C, title: "Refresh /video", st: "done", note: "done" }, { who: C, title: "Refresh /images", st: "done", note: "done" }, { who: C, title: "Refresh /enterprise", st: "fail", note: "failed" }],
                 _out: { text: "2 of 3 pages refreshed. /enterprise still has the old copy.", files: ["video.md", "images.md"] },
                 _why: "The /enterprise page needs a login we don't have. The other two are done and safe to publish." },
      mj_fl:   { _goal: "Migrate the docs site to the new template.", _meta: { dur: "8m 10s", cost: "$0.031" },
                 _steps: [{ who: A, title: "Inventory the pages", st: "done", note: "done" }, { who: C, title: "Convert the templates", st: "fail", note: "failed after 3 tries" }, { who: B, title: "Verify every link", st: "queued", note: "skipped" }],
                 _why: "Converting the templates failed 3 times in a row, so the job stopped rather than keep burning your budget. Nothing was published." },
      mj_st:   { _goal: "Test the checkout flow on a real mobile browser.", _meta: { dur: "40s" },
                 _steps: [{ who: A, title: "List the test cases", st: "done", note: "done" }, { who: B, title: "Run checkout on mobile", st: "waiting_on", note: "needs browser access" }, { who: C, title: "Write the report", st: "waiting_on", note: "waiting on 1 step" }],
                 _why: "Browser testing isn't available on your current plan, so this step can't run." },
      mj_ob:   { _goal: "Deep research on our 10 closest competitors.", _meta: { dur: "22m", cost: "$2.00 of $2.00" },
                 _steps: [{ who: A, title: "Krea", st: "done", note: "done" }, { who: A, title: "Runway", st: "done", note: "done" }, { who: A, title: "Pika", st: "done", note: "done" }, { who: A, title: "Luma", st: "done", note: "done" }, { who: A, title: "6 more competitors", st: "queued", note: "paused until tomorrow" }],
                 _out: { text: "4 of 10 done. The finished research is saved and safe.", files: ["krea.md", "runway.md", "pika.md", "luma.md"] },
                 _why: "Today's $2 budget is used up. The remaining 6 resume automatically at 9:00 AM, or raise the budget to continue now." },
      mj_cn:   { _goal: "Draft the monthly investor update.", _meta: { dur: "50s", cost: "$0.002" },
                 _steps: [{ who: A, title: "Pull last month's metrics", st: "done", note: "done before you stopped it" }, { who: C, title: "Write the update", st: "queued", note: "cancelled" }, { who: B, title: "Proofread", st: "queued", note: "cancelled" }] },

      // TASKS
      mt_sch: { _state: "scheduled", _sub: "Every day at 9:00 AM", _in: { brief: "Research competitor moves, new model releases, and pricing changes since the last briefing.", from: "Daily schedule · next run in 1h 30m" }, _meta: { model: "deepseek-v4-flash" } },
      mt_qd:  { _state: "queued", _in: { brief: "Draft replies for anything about refunds or billing. Leave the rest for me.", from: "You, in chat · 4 min ago" }, _meta: { model: "minimax-m2.5" }, _did: [["wait", "Waiting for a free slot — 1 other job is running"]] },
      mt_wk:  { _state: "working", _in: { brief: "Under 200 characters, save to tweet.md", from: "You, in chat · 1 min ago" }, _meta: { dur: "1m 35s", cost: "$0.001", model: "qwen3.7-flash" },
                _did: [["done", "Read the product notes", "notes.md"], ["done", "Drafted 3 options"], ["run", "Picking the strongest one"]] },
      mt_wt:  { _state: "waiting_on", _in: { brief: "Using only the strengths and taglines from the earlier steps, write one short paragraph.", from: "Part of a 3-step job", received: ["strengths.md", "taglines.md"] }, _did: [["wait", "Waiting on 2 earlier steps to finish"]] },
      mt_rt:  { _state: "retrying", _retrying: { n: 2, max: 3 }, _in: { brief: "Log this week's receipts into the ledger and total them.", from: "Weekly schedule" }, _meta: { model: "deepseek-v4-flash" },
                _did: [["fail", "Attempt 1 — timed out reading the spreadsheet", "after 5m"], ["run", "Attempt 2 — reading it in smaller chunks"]],
                _why: "Timed out reading the spreadsheet. It's trying a different approach." },
      mt_dt:  { _state: "done", _sub: "Every day at 9:00 AM", _in: { brief: "Research competitor moves, new model releases, and pricing changes since the last briefing.", from: "Daily schedule" }, _meta: { dur: "42s", cost: "$0.004", model: "deepseek-v4-flash" },
                _did: [["done", "Searched the web", "3 queries"], ["done", "Compared against yesterday's notes"], ["done", "Wrote the briefing"]],
                _out: { text: "3 things moved today: Krea shipped a 4-step model, Runway cut Pro pricing 20%, and Pika opened an API waitlist. The Runway cut is the one worth watching — it puts them under us on the mid tier.", files: ["imagineart-research.md"], where: "Researcher's workspace" } },
      mt_df:  { _state: "done", _sub: "Every day at 11:00 AM", _in: { brief: "Check workspace notes for anything shippable; draft 2 post variants (safe + spicy).", from: "Daily schedule" }, _meta: { dur: "31s", cost: "$0.002", model: "qwen3.7-flash" },
                _did: [["done", "Read this week's notes"], ["done", "Wrote 2 variants"], ["done", "Saved the file"]],
                _out: { text: "2 drafts ready — one safe, one spicier. The spicy one leads with the price comparison.", files: ["social-drafts.md"], where: "Social's workspace" } },
      mt_ds:  { _state: "done", _sub: "Every 6 hours", _in: { brief: "Check for competitor changes since the last run.", from: "Schedule" }, _meta: { dur: "18s", cost: "$0.001", model: "deepseek-v4-flash" },
                _did: [["done", "Checked 5 sources"], ["done", "Compared to last run"]], _out: { silent: true } },
      mt_fl:  { _state: "failed", _sub: "Every day at 9:00 AM", _in: { brief: "Research competitor moves and pricing changes.", from: "Daily schedule" }, _meta: { dur: "2m 10s", cost: "$0.003", model: "deepseek-v4-flash" },
                _did: [["done", "Searched the web"], ["fail", "Blocked opening the research site", "403"]],
                _why: "The research site blocked us.", _whyHint: "Nothing was lost — no notes were overwritten. It will try again on the next run, or you can retry now." },
      mt_ob:  { _state: "over_budget", _in: { brief: "Deep research on Krea — model, pricing, positioning.", from: "You, in chat" }, _meta: { dur: "6m", cost: "$2.00 of $2.00", model: "deepseek-v4-flash" },
                _did: [["done", "Gathered the model specs"], ["done", "Gathered pricing"], ["fail", "Stopped — daily budget reached"]],
                _out: { text: "Partial research saved before it stopped.", files: ["krea-partial.md"] },
                _why: "Today's $2 budget is used up.", _whyHint: "It resumes automatically at 9:00 AM. Raise the budget to continue now." },
      mt_bt:  { _state: "working", _batch: { done: 3, total: 5, items: ["Krea — done", "Runway — done", "Pika — done", "Luma — researching now", "Higgsfield — queued"] },
                _in: { brief: "Research each of these 5 competitors: model, pricing, positioning.", from: "You, in chat" }, _meta: { dur: "8m 20s", cost: "$0.012", model: "deepseek-v4-flash" },
                _out: { text: "3 of 5 written so far.", files: ["krea.md", "runway.md", "pika.md"] } },
      mt_gl:  { _state: "working", _goal: { n: 3, max: 8 }, _in: { brief: "Keep rewriting the landing headline until it passes the clarity check.", from: "You, in chat" }, _meta: { dur: "2m 40s", cost: "$0.005", model: "qwen3.7-flash" },
                _did: [["fail", "Attempt 1 — too vague", "rejected"], ["fail", "Attempt 2 — too long", "rejected"], ["run", "Attempt 3 — shorter, more concrete"]] },
      mt_cn:  { _state: "cancelled", _in: { brief: "Send the winback campaign to the 120 churned users.", from: "You, in chat" }, _meta: { dur: "12s" },
                _did: [["done", "Loaded the list"], ["fail", "You stopped it before anything sent"]],
                _why: "You cancelled this. Nothing was sent." },

      // APPROVALS
      ma1: { _state: "needs_you", _in: { brief: "Publish the scheduled post for today.", from: "Daily schedule" }, _meta: { model: "qwen3.7-flash" },
             _did: [["done", "Wrote the post"], ["done", "Paused for your yes"]],
             _draft: "Speed you can feel — and a bill you won't. imagine.art" },
      ma2: { _state: "needs_you", _in: { brief: "Reply to Ayesha about the duplicate charge on order #4412.", from: "Support inbox" }, _meta: { model: "minimax-m2.5" },
             _did: [["done", "Read the ticket"], ["done", "Checked order #4412 — charged twice"], ["done", "Drafted the reply and paused"]],
             _draft: "Hi Ayesha — you're right, order #4412 was charged twice. I've started the refund for Rs 2,400; it lands in 3-5 working days. Sorry for the trouble.", _risky: true },
    };
    [...JOBS.map((r) => r[2]), ...TASKS.map((r) => r[2]), ...APPROVALS.map((r) => ({ ...r[2] }))].forEach((o) => {
      S.mocks[o.id] = Object.assign(o, DET[o.id] || {});
    });

    // pre-seed mock outputs so the OUT rows render
    S.outputs["mt_dt"] = { text: "3 things moved today: Krea shipped a 4-step model, Runway cut Pro pricing 20%, and Pika opened an API waitlist." };
    S.outputs["mt_df"] = { files: ["social-drafts.md"] };
    S.outputs["mt_ds"] = { silent: true };

    const cell = (label, note, html) => `<div class="gcell"><div class="glabel">${esc(label)}<span>${esc(note)}</span></div>${html}</div>`;
    view.innerHTML = `
      <div class="mockbar">Design mock — every state, rendered with the real components. Not live data.
        <button class="btn sm" data-tab-go="tasks" style="margin-left:auto">Back to live board</button></div>
      <h1 style="margin-top:18px">Job states <span class="muted" style="font-size:14px;font-weight:400">${JOBS.length}</span></h1>
      <p class="sub">Multi-step work — pipeline or DAG, one agent or many. Same card either way.</p>
      <div class="gallery">${JOBS.map(([l, n, j]) => cell(l, n, jobCard(j))).join("")}</div>

      <h1 style="margin-top:34px">Task states <span class="muted" style="font-size:14px;font-weight:400">${TASKS.length}</span></h1>
      <p class="sub">Single-step work — simple, recurring, batch, or goal-looping.</p>
      <div class="gallery">${TASKS.map(([l, n, t, kind]) => cell(l, n, taskCard(t, kind))).join("")}</div>

      <h1 style="margin-top:34px">Approvals <span class="muted" style="font-size:14px;font-weight:400">${APPROVALS.length}</span></h1>
      <p class="sub">Inline — the draft sits in the card. Irreversible actions get a warning line.</p>
      <div class="gallery">${APPROVALS.map(([l, n, t]) => cell(l, n, approvalCard(t))).join("")}</div>`;
  }

  // ---- inputs & outputs -------------------------------------------------
  const CRON_PREAMBLE = /\[IMPORTANT:[\s\S]*?\]\s*/g;
  function taskInput(t) {
    if (t._cron) {
      const j = (S.cron || []).find((x) => x.id === t.id);
      return (j?.prompt || "").replace(CRON_PREAMBLE, "").trim();
    }
    return t.body || "";
  }
  // Pull the real output of the last run (final assistant text + any file it wrote).
  S.outputs = S.outputs || {};
  function hydrateOutputs() {
    // Done kanban tasks: pull their recorded result + attachments.
    (S.board?.columns || []).forEach((c) => {
      if (c.name !== "done") return;
      (c.tasks || []).forEach((t) => {
        if (recFresh(t.id)) return;
        hydrateRecord(t.id, t.assignee).then(() => { if (S.tab === "tasks") renderTasks(); });
      });
    });
    (S.cron || []).filter((j) => j.last_ts && !S.outputs[j.id]).forEach(async (j) => {
      S.outputs[j.id] = { loading: true };
      try {
        const runs = await api(`/cron/jobs/${encodeURIComponent(j.id)}/runs?profile=${encodeURIComponent(j._profile)}`);
        const list = runs.runs || runs || [];
        if (!list.length) { S.outputs[j.id] = {}; return; }
        const msgs = await api(`/sessions/${encodeURIComponent(list[0].id)}/messages?profile=${encodeURIComponent(j._profile)}`);
        const arr = msgs.messages || msgs || [];
        const asst = arr.filter((m) => m.role === "assistant");
        let text = asst.length ? (asst[asst.length - 1].content || asst[asst.length - 1].text || "") : "";
        if (typeof text !== "string") text = JSON.stringify(text);
        const files = [...new Set((text.match(/[\w./-]+\.(md|pdf|csv|json|txt|png|docx?)/gi) || []))].slice(0, 3);
        S.outputs[j.id] = { text: text.trim(), files, silent: /^\s*\[SILENT\]/i.test(text) };
        if (S.tab === "tasks") renderTasks();
      } catch { S.outputs[j.id] = {}; }
    });
  }
  // ---- the completed-work record (kanban tasks) --------------------------
  // Everything an agent did IS recorded — task row + task_runs + attachments +
  // the worker session. This pulls it into one object the UI can render.
  S.records = S.records || {};
  // A record is only valid for the task-state it was fetched at. An agent
  // attaches its deliverables as part of completing, so a record fetched WHILE
  // the task was still running carries no attachments and no summary — and the
  // cache used to be write-once, so that empty snapshot outlived the run. The
  // board (fresh every 6s) then said "Done · 2 of 2 done" while "What it
  // produced" stayed empty until a full page reload. Stamp each record with the
  // task's status + completion time and refetch when either moves.
  const recGen = (id) => {
    const t = (S.board?.columns || []).flatMap((c) => c.tasks || []).find((x) => x.id === id);
    return t ? `${t.status}:${t.completed_at || 0}` : "";
  };
  const recFresh = (id) => !!S.records[id] && S.records[id]._gen === recGen(id);
  async function hydrateRecord(id, profile) {
    const gen = recGen(id);
    if (recFresh(id)) return S.records[id];
    // Keep whatever we already had visible while the refetch is in flight, and
    // stamp the new generation now so concurrent callers don't pile on.
    S.records[id] = { ...(S.records[id] || {}), loading: true, _gen: gen };
    try {
      const d = await api(`/plugins/kanban/tasks/${encodeURIComponent(id)}`);
      const runs = d.runs || [];
      const last = runs[runs.length - 1] || {};
      let meta = {};
      try { meta = typeof last.metadata === "string" ? JSON.parse(last.metadata.replace(/'/g, '"')) : (last.metadata || {}); } catch {}
      const rec = {
        outcome: last.outcome, summary: last.summary || d.task?.result || "",
        error: last.error || d.task?.last_failure_error || "",
        attachments: (d.attachments || []).map((a) => ({ name: a.filename, size: a.size, path: a.stored_path })),
        files: meta.changed_files || meta.artifacts || [],
        sources: meta.sources_used || [],
        started: +last.started_at || d.task?.started_at, ended: +last.ended_at || d.task?.completed_at,
        attempts: runs.length, session: meta.worker_session_id,
        events: (d.events || []).map((e) => e.kind),
      };
      // The transcript (tool calls + thinking) — the deepest layer of the record.
      if (rec.session && profile) {
        try {
          const m = await api(`/sessions/${encodeURIComponent(rec.session)}/messages?profile=${encodeURIComponent(profile)}`);
          const arr = m.messages || m || [];
          // tool_calls arrives already parsed on some builds and as a JSON
          // string on others — handle both.
          rec.tools = arr.flatMap((x) => {
            let tc = x.tool_calls;
            if (typeof tc === "string") { try { tc = JSON.parse(tc); } catch { tc = []; } }
            return Array.isArray(tc) ? tc.map((c) => c?.function?.name || c?.name) : [];
          }).filter(Boolean);
          rec.steps = extractSteps(arr);
        } catch {}
        // The bill — sessions.estimated_cost_usd etc. survive the run, so this
        // reads the same for a task finished a week ago as for one still live.
        try {
          const sd = await api(`/sessions/${encodeURIComponent(rec.session)}?profile=${encodeURIComponent(profile)}`);
          rec.vitals = {
            model: String(sd.model || "").split("/").pop(),
            calls: sd.api_call_count, tools: sd.tool_call_count,
            tokens_in: sd.input_tokens, tokens_out: sd.output_tokens,
            cost: sd.estimated_cost_usd,
          };
        } catch {}
      }
      rec._gen = gen;
      S.records[id] = rec;
    } catch (e) { S.records[id] = { error: String(e.status || e.message), _gen: gen }; }
    return S.records[id];
  }
  const MCP_RE = /^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/;
  const CONNECTOR_META = {
    // Not Google Drive: @modelcontextprotocol/server-filesystem on the agent's
    // own workspace. Naming it Drive implied a Google account that isn't there.
    drive: { label: "Files", icon: "folder", color: "#5b6b7c" },
    // Apple Notes is yellow, not violet. This colour is drawn as the glyph on a
    // color+14 (8%) tint, so pure #FFC300 would be illegible — this is the design
    // system's amber content colour, which reads as Notes and passes contrast.
    notes: { label: "Notes", icon: "🗂", color: "#b28600" },
    slack: { label: "Slack", icon: "💬", color: "#4a154b" },
    gmail: { label: "Gmail", icon: "✉️", color: "#ea4335" },
    github: { label: "GitHub", icon: "🐙", color: "#171717" },
    linear: { label: "Linear", icon: "◤", color: "#5e6ad2" },
  };
  const connMeta = (k) => CONNECTOR_META[k] || { label: cap(k), icon: "🔗", color: "#64748b" };
  // Group a run's tool calls by the connector they belong to.
  function connectorUsage(tools) {
    const by = {};
    (tools || []).forEach((t) => {
      const m = MCP_RE.exec(t || "");
      if (!m) return;
      const [, conn, tool] = m;
      (by[conn] ||= {})[tool] = (by[conn][tool] || 0) + 1;
    });
    return by;
  }
  const isWrite = (tool) => /write|create|send|post|update|delete|move|edit|reply/i.test(tool);

  // Where should connector icons appear? Four placements to compare.
  // One icon, sized for context.
  // Brand marks, on a neutral plate. A tinted circle behind a monochrome glyph
  // read as generic AI-app filler; Gmail's envelope and Slack's hash are
  // recognised instantly and carry the colour themselves.
  function connIcon(key, size = 20, title = "") {
    const m = connMeta(key);
    return `<span class="ci${BRAND[key] ? " brand" : ""}" title="${esc(title || m.label)}"
      style="width:${size}px;height:${size}px${BRAND[key] ? "" : `;background:${m.color}14;color:${m.color}`}">${
      BRAND[key] ? brandMark(key, Math.round(size * 0.72))
                 : ic(CONN_ICON[key] || "link", Math.round(size * 0.62))}</span>`;
  }
  const connKeys = (rec) => Object.keys(connectorUsage(rec?.tools));
  function connIcons(rec, { size = 20, labels = false } = {}) {
    const ks = connKeys(rec);
    if (!ks.length) return "";
    return ks.map((k) => {
      const m = connMeta(k), calls = connectorUsage(rec.tools)[k];
      const total = Object.values(calls).reduce((a, b) => a + b, 0);
      const wrote = Object.keys(calls).some(isWrite);
      const tip = `${m.label} — ${total} call${total === 1 ? "" : "s"}${wrote ? ", wrote" : ", read only"}`;
      return labels
        ? `<span class="ci-pill" title="${esc(tip)}" style="border-color:${m.color}33">${connIcon(k, size, tip)}<b>${esc(m.label)}</b>${wrote ? `<i class="ci-w" title="made changes">✎</i>` : ""}</span>`
        : connIcon(k, size, tip);
    }).join("");
  }

  const fmtDur = (a, b) => (!a || !b) ? "" : (b - a < 60 ? `${b - a}s` : `${Math.floor((b - a) / 60)}m ${(b - a) % 60}s`);

  const ioRow = (kind, label, extra = "") =>
    `<div class="io ${kind}"><span class="io-k">${kind === "in" ? "IN" : "OUT"}</span><span class="io-v">${label}</span>${extra}</div>`;
  // JOB CARD — the only extra card type. Least-with-most-value: who (avatar
  // stack), what (title), where (step rail + n of m), act (one button).
  function jobCard(j) {
    // Per-agent state so the card answers "who did / who's doing / who's next".
    const agentState = (who) => {
      const mine = j.steps.filter((x) => x.assignee === who).map(STEP_STATE);
      if (mine.includes("working")) return "run";
      if (mine.includes("needs_you")) return "warn";
      if (mine.includes("failed")) return "err";
      if (mine.length && mine.every((x) => x === "done")) return "done";
      return "wait";
    };
    const stack = j.agents.slice(0, 3).map((n, i) => {
      const as = agentState(n);
      return `<span class="js-av ${as}" style="z-index:${9 - i}" title="${esc(cap(n))} — ${
        { run: "working now", done: "finished", warn: "needs your yes", err: "couldn't finish", wait: "waiting" }[as]}">${mascot(n, 24)}</span>`;
    }).join("") + (j.agents.length > 3 ? `<span class="js-more">+${j.agents.length - 3}</span>` : "");
    const rail = j.states.map((s) => `<i class="sr ${s}"></i>`).join("");
    const running = j.states.filter((x) => x === "working").length;
    // "Waiting on a dependency" is true but useless when the dependency is dead.
    // Name the step that gave up, so the owner can act instead of waiting on
    // something that will never arrive on its own.
    const deadStep = j.state === "stalled" ? j.steps.find((s) => STEP_STATE(s) === "failed") : null;
    const label = { working: running > 1 ? `${running} running · ${j.done}/${j.total} done`
        : running === 1 ? `Step ${j.done + 1} of ${j.total}`
        : `Handing off · ${j.done}/${j.total} done`, needs_you: "Waiting on you",
      done: `Done · ${j.total} steps`, partial: `${j.failed} step${j.failed === 1 ? "" : "s"} failed`,
      stalled: deadStep ? "Stuck" : "Waiting on a dependency",
      queued: `${j.total} steps queued`,
      planning: "Planning the steps…", review: "Checking the work",
      failed: "Couldn't finish", over_budget: "Paused — budget reached",
      cancelled: "Cancelled" }[j.state] || j.state;
    const cls = j.state === "working" ? "tcard hl" : j.state === "needs_you" ? "tcard attn"
      : ["partial", "failed"].includes(j.state) ? "tcard err"
      : j.state === "over_budget" ? "tcard budget"
      : j.state === "cancelled" ? "tcard muted-card" : "tcard";
    const stateCls = { working: "run", needs_you: "warn", done: "ok", partial: "err", failed: "err",
      stalled: deadStep ? "err" : "warn", over_budget: "warn", review: "run", planning: "" }[j.state] || "";
    return `<div class="${cls}" data-open-job="${esc(j.id)}">
      <div class="tk-top"><span class="js-stack">${stack}</span><span class="js-tag">Job</span>
        <span class="st ${stateCls}">${["working","review","planning"].includes(j.state) ? `<span class="spin" style="width:9px;height:9px;border-width:1.5px"></span>` : ""}${esc(label)}</span></div>
      <div class="tk-title">${esc(j.title)}</div>
      ${(() => { const run = j.steps.find((x) => S.activity[x.id]); const h = run && activityHint(run.id);
        return h ? `<div class="lv-inline">🔧 ${esc(h)}</div>` : ""; })()}
      <div class="step-rail">${rail}</div>
      ${j.state === "needs_you" ? `<div class="actions">${blockBtn(j.steps.find((s) => STEP_STATE(s) === "needs_you"), "btn primary sm", true)}</div>` : ""}
      ${deadStep ? `<div class="sp-why">${esc(cap(deadStep.assignee || "A step"))} couldn't finish “${esc(deadStep.title || "an earlier step")}”, so the ${
          j.states.filter((x) => ["queued", "waiting_on"].includes(x)).length} step${
          j.states.filter((x) => ["queued", "waiting_on"].includes(x)).length === 1 ? "" : "s"} after it can't start.</div>
        <div class="actions">
          <button class="btn primary sm" data-retry="${esc(deadStep.id)}" data-mins="${retryMinutes(deadStep)}" onclick="event.stopPropagation()">Retry it · ${retryMinutes(deadStep)} min</button>
          <button class="btn sm" data-open-job="${esc(j.id)}">See the chain</button>
        </div>` : ""}
      ${j.state === "partial" ? `<div class="actions"><button class="btn sm" data-open-job="${esc(j.id)}">See what failed</button></div>` : ""}
      ${j.state === "failed" ? `<div class="actions"><button class="btn sm" data-open-job="${esc(j.id)}">Try again</button></div>` : ""}
      ${j.state === "over_budget" ? `<div class="ap-warn" style="margin:8px 0 10px">⚠ Today's budget is used up. It resumes tomorrow.</div><div class="actions"><button class="btn sm" data-tab-go="settings">Raise budget</button></div>` : ""}
    </div>`;
  }

  // How long to offer on a retry: 1.5x what the run actually needed, rounded up
  // to 5 minutes, so the extension is derived from the evidence rather than
  // guessed. Falls back to doubling the old cap when the error didn't say.
  function retryMinutes(t) {
    const h = humanError(t.last_failure_error);
    if (h.needed) return Math.min(120, Math.ceil((h.needed * 1.5) / 5) * 5);
    const cap = Math.round((t.max_runtime_seconds || 900) / 60);
    return Math.min(120, Math.max(cap * 2, 10));
  }
  // One shape for both things that can stop: a lone task that gave up, and a job
  // whose chain is broken by a step that gave up. Either way the retry has to
  // target the step that actually died, never the job wrapper.
  function stoppedInfo(x) {
    const step = x._job ? x.steps.find((s) => STEP_STATE(s) === "failed") : x;
    return {
      id: step.id, step: step.title || "that step", isJob: !!x._job,
      title: x.title, who: step.assignee, h: humanError(step.last_failure_error),
      n: step.consecutive_failures || 0, give: retryMinutes(step),
      when: ago(step.updated_at || step.created_at),
      // Built here rather than at each call site: gluing a job prefix onto a
      // sentence that already starts with "It" produced "Its X step it was...".
      lead: x._job
        ? `Its “${step.title || "first"}” step couldn't finish. ${humanError(step.last_failure_error).why}`
        : humanError(step.last_failure_error).why,
      waiting: x._job
        ? x.states.filter((s) => ["queued", "waiting_on"].includes(s)).length
        : (S.links[x.id]?.children || []).length,
    };
  }
  // A run the breaker gave up on. Two decisions, both retries — the important
  // one (more time) is primary, because re-running inside the same limit that
  // already failed twice is the one choice guaranteed not to work.
  function stoppedCard(t) {
    const h = humanError(t.last_failure_error);
    const n = t.consecutive_failures || 0;
    const give = retryMinutes(t);
    const strandedBy = (S.links[t.id]?.children || []).length;
    return `<div class="tcard stopped" data-open-task="${esc(t.id)}">
      <div class="tk-top">${mascot(t.assignee, 26)}<span class="who">${esc(cap(t.assignee || "team"))}</span>
        <span class="st err">Couldn't finish</span></div>
      <div class="tk-title">${esc(t.title || "Untitled")}</div>
      <div class="sp-why">${esc(h.why)}</div>
      <div class="sp-meta">${n} attempt${n === 1 ? "" : "s"} · stopped ${esc(ago(t.updated_at || t.created_at) || "earlier")}${
        strandedBy ? ` · ${strandedBy} later step${strandedBy === 1 ? "" : "s"} waiting on it` : ""}</div>
      <div class="actions">
        <button class="btn primary sm" data-retry="${esc(t.id)}" data-mins="${give}" onclick="event.stopPropagation()">Retry · ${give} min</button>
        <button class="btn sm" data-retry="${esc(t.id)}" onclick="event.stopPropagation()">As-is</button>
      </div>
      <div class="sp-drop">Or leave it — nothing runs again on its own.</div>
    </div>`;
  }

  function taskCard(t, kind) {
    if (t._job) return jobCard(t);
    if (stoppedShort(t)) return stoppedCard(t);
    if (kind === "needs") return approvalCard(t);
    const cronErr = t._cron && kind === "finished" && t.last_status === "error";
    if (!t._cron && !t._failReason && t.last_failure_error) { t._failReason = String(t.last_failure_error).slice(0, 160); }
    if (!t._cron && gaveUp(t) && t._col === "blocked") t._failed = true;
    let out = t._cron ? S.outputs[t.id] : null;
    if (!t._cron && !t._job) {
      const rec = S.records[t.id];
      if (rec && !rec.loading) {
        out = { text: rec.summary, files: rec.attachments?.map((a) => a.name) || [] };
      } else if (t.latest_summary) {
        out = { text: t.latest_summary };   // board payload already carries this
      }
    }
    const inTxt = taskInput(t);
    let status = "";
    // One chain, evaluated in priority order. (A stray `if` in the middle used
    // to break this and let the queued branch overwrite a running card.)
    const hint = activityHint(t.id);
    // Carry a failed cron's reason regardless of which column it sits in.
    if (t._cron && t.last_status === "error" && !t._failReason) {
      const src = (S.cron || []).find((x) => x.id === t.id);
      if (src?.last_error) t._failReason = humanError(src.last_error).why;
    }
    if (kind === "working") {
      status = `<span class="st run"><span class="spin" style="width:9px;height:9px;border-width:1.5px"></span>${esc(hint || "Working now")}</span>`;
    } else if (kind === "finished") {
      status = cronErr ? `<span class="st err">Couldn't finish</span>`
        : `<span class="st ok">Done ${clock(t.last_ts || t.completed_at)}</span>`;
    } else if (t._cron) {
      status = t.last_status === "error"
        ? `<span class="st err">Last run failed</span>`
        : `<span class="st">${esc(fmtNext(t.next_ts))}</span>`;
    } else {
      // Why it hasn't started: gated on a parent, next in line, or behind others.
      const all = (S.board?.columns || []).flatMap((c) => (c.tasks || []).map((x) => ({ ...x, _col: c.name })));
      const deps = (S.links[t.id]?.parents || [])
        .filter((p) => { const par = all.find((x) => x.id === p); return par && par._col !== "done"; }).length;
      const busy = all.filter((x) => x._col === "running").length;
      status = `<span class="st">${deps ? `After ${deps} earlier step${deps === 1 ? "" : "s"}`
        : (t.consecutive_failures || 0) > 0 ? "Retrying"
        : t.status === "ready" ? (busy ? `Next up · ${busy} running` : "Starting shortly")
        : "Queued"}</span>`;
    }

    let outRow = "";
    if (kind === "finished" && !cronErr) {
      if (out?.loading) outRow = ioRow("out", `<span class="spin" style="width:10px;height:10px;border-width:1.5px"></span> loading…`);
      else if (out?.silent) outRow = ioRow("out", "Nothing new to report");
      else if (out?.files?.length) {
        const rec = S.records[t.id];
        outRow = ioRow("out", out.files.map((f) => {
          const a = rec?.attachments?.find((x) => x.name === f);
          return `<button class="artifact" data-artifact="${esc(a?.path || f)}" onclick="event.stopPropagation()">${ic("file", 13)} ${esc(f)}</button>`;
        }).join(" "));
      }
      else if (out?.text) outRow = ioRow("out", esc(out.text.slice(0, 90)) + (out.text.length > 90 ? "…" : ""));
    }
    // modifiers — each is a small, composable addition rather than a new card type
    if (t._retrying) status = `<span class="st warn">Retry ${t._retrying.n} of ${t._retrying.max}</span>`;
    if (t._over_budget) status = `<span class="st warn">Budget reached</span>`;
    if (t._cancelled) status = `<span class="st">Cancelled</span>`;
    const cls = kind === "working" ? "tcard hl" : (cronErr || t._failed) ? "tcard err"
      : t._over_budget ? "tcard budget" : t._cancelled ? "tcard muted-card" : "tcard";
    const badge = t._batch ? `<span class="js-tag">${t._batch.done} of ${t._batch.total} done</span>`
      : t._goal ? `<span class="js-tag">Attempt ${t._goal.n} of ${t._goal.max}</span>`
      : t._cron && kind !== "finished" ? `<span class="js-tag">Every day</span>` : "";
    return `<div class="${cls}" data-open-task="${esc(t.id)}">
      <div class="tk-top">${mascot(t.assignee, 26)}<span class="who">${esc(cap(t.assignee || "team"))}</span>${badge}${status}</div>
      <div class="tk-title">${esc(t.title || "Untitled")}</div>
      ${kind === "working" ? `<div data-vitals-for="${esc(t.id)}">${vitalsChips(t.id)}</div>` : ""}
      ${(() => { const by = connectorUsage(S.records[t.id]?.tools); const ks = Object.keys(by);
        return ks.length ? `<div class="conn-chips">${ks.map((k) => { const m = connMeta(k);
          return `<span class="conn-chip" title="${esc(m.label)}" style="border-color:${m.color}33">${brandMark(k, 14)} ${esc(m.label)}</span>`; }).join("")}</div>` : ""; })()}
      ${inTxt ? ioRow("in", esc(inTxt.slice(0, 84)) + (inTxt.length > 84 ? "…" : "")) : ""}
      ${outRow}
      ${t._batch ? `<div class="step-rail">${Array.from({length: t._batch.total}, (_, i) => `<i class="sr ${i < t._batch.done ? "done" : i === t._batch.done ? "working" : "queued"}"></i>`).join("")}</div>` : ""}
      ${t._failReason ? `<div class="io out" style="border-top-color:rgba(240,68,56,.25)"><span class="io-k" style="color:var(--danger);background:var(--danger-soft)">WHY</span><span class="io-v">${esc(t._failReason)}</span></div>` : ""}
      ${t._over_budget ? `<div class="ap-warn" style="margin:9px 0 10px">⚠ ${esc(t._over_budget)}</div><div class="actions"><button class="btn sm" data-tab-go="settings">Raise budget</button></div>` : ""}
      ${t._cron && (cronErr || t._failed) && !t._over_budget ? `<div class="actions"><button class="btn sm" data-run="${esc(t.id)}" data-prof="${esc(t.assignee)}" onclick="event.stopPropagation()">Try again</button></div>` : ""}
      ${t._waitingOn ? `<div class="io"><span class="io-k">WAIT</span><span class="io-v">${esc(t._waitingOn)}</span></div>` : ""}
    </div>`;
  }

  // ---------- APPROVAL (Inline — chosen design) ----------
  // The draft sits in the card; irreversible actions add a consequence line.
  function approvalCard(t) {
    const who = cap(t.assignee || "team");
    const draft = t.body || taskInput(t) || "";
    const risky = /send|email|message|reply|post|publish|delete|remove/i.test(t.title || "");
    const impact = /delete|remove/i.test(t.title || "") ? "This permanently removes data."
      : "This goes out to real people and can't be unsent.";
    return `<div class="tcard attn" data-open-task="${esc(t.id)}">
      <div class="tk-top">${mascot(t.assignee, 26)}<span class="who">${who}</span><span class="st warn">${esc(blockMeta(t).chip)}</span></div>
      <div class="tk-title">${esc(t.title)}</div>
      ${draft ? `<div class="ap-inline">${esc(draft)}</div>` : ""}
      ${risky ? `<div class="ap-warn">⚠ ${esc(impact)}</div>` : ""}
      <div class="actions">
        ${blockBtn(t, "btn primary sm", true)}
        <button class="btn sm" data-open-task="${esc(t.id)}">Read it first</button>
      </div></div>`;
  }
  function boardHtml() {
    const c = columns();
    const col = (title, subt, tasks, kind, emptyMsg) => `
      <div>
        <div class="col-head"><h3>${title}</h3><span class="n">${tasks.length}</span><small>${subt}</small></div>
        <div class="col">${tasks.length ? tasks.map((t) => taskCard(t, kind)).join("") : `<div class="empty" style="padding:18px;font-size:12px">${esc(emptyMsg)}</div>`}</div>
      </div>`;
    return `<div class="board">
      ${col("Coming up", "Each agent's scheduled work", c.comingUp, "coming", "No scheduled work yet")}
      ${col("Working now", "Live while the gateway runs", c.workingNow, "working", "Nothing running — start the gateway to let agents work")}
      ${col("Waiting on you", "Your team stops here until you act", c.needsYes, "needs", "Nothing waiting on you")}
      ${col("Finished today", c.stopped.length
        ? `${c.finished.length - c.stopped.length} done · ${c.stopped.length} couldn't finish`
        : "Completed runs land here", c.finished, "finished", "No completed runs today")}
    </div>`;
  }
  function listHtml() {
    const c = columns();
    const all = [...c.needsYes.map((t) => [t, "needs"]), ...c.workingNow.map((t) => [t, "working"]), ...c.comingUp.map((t) => [t, "coming"]), ...c.finished.map((t) => [t, "finished"])];
    if (!all.length) return `<div class="empty">No jobs yet.
      <button class="btn primary sm" data-new-job style="margin-top:12px">Give your team something to do</button></div>`;
    return `<div class="card list-rows">${all.map(([t, kind]) => `
      <div class="row" data-open-task="${esc(t.id)}">
        ${av(t.assignee, "sm")}
        <div class="name">${esc(cap(t.assignee || "team"))}</div>
        <div class="desc">${esc(t.title || "Untitled")}</div>
        <div class="when">${cap(kind)}</div>
      </div>`).join("")}</div>`;
  }

  // calendar: cron jobs (by next_run) + finished/scheduled tasks by date
  function calendarHtml() {
    const base = S.calMonth || (S.calMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1));
    const monthName = base.toLocaleString([], { month: "long", year: "numeric" });
    const first = new Date(base.getFullYear(), base.getMonth(), 1);
    const startDow = (first.getDay() + 6) % 7; // Mon=0
    const daysIn = new Date(base.getFullYear(), base.getMonth() + 1, 0).getDate();

    // events per day-of-month — each carries enough to open the real record
    // (a job's full multi-step history, or a single task/cron's own record),
    // the same detail the kanban board already gives you.
    const events = {};
    const addEv = (ts, item) => { if (!ts) return; const d = new Date(ts * 1000); if (d.getMonth() !== base.getMonth() || d.getFullYear() !== base.getFullYear()) return; (events[d.getDate()] ||= []).push(item); };
    (S.cron || []).forEach((j) => addEv(j.next_ts, { label: j.name || "Job", who: j._profile, id: j.id, isJob: false }));
    const c = columns();
    [...c.finished, ...c.comingUp].forEach((t) => addEv(t.completed_at || t.scheduled_at || t.created_at,
      { label: t.title, who: t.assignee, id: t.id, isJob: !!t._job }));

    const dows = ["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"];
    const cells = [];
    for (let i = 0; i < startDow; i++) cells.push(`<div class="cell"></div>`);
    for (let day = 1; day <= daysIn; day++) {
      const evs = events[day] || [];
      const today = new Date(); const isTod = today.getDate() === day && today.getMonth() === base.getMonth() && today.getFullYear() === base.getFullYear();
      cells.push(`<div class="cell ${isTod ? "today" : ""}">
        <div class="d"><b>${day}</b>${evs.length ? `<span class="jc">${evs.length} job${evs.length > 1 ? "s" : ""}</span>` : ""}</div>
        ${evs.slice(0, 4).map((e) => `<div class="ev" data-${e.isJob ? "open-job" : "open-task"}="${esc(e.id)}">${dot(e.who)}${esc(e.label)}</div>`).join("")}
        ${evs.length > 4 ? `<div class="jc">+${evs.length - 4} more</div>` : ""}
      </div>`);
    }
    const totalEv = Object.values(events).reduce((a, b) => a + b.length, 0);
    return `
      <div class="cal-head">
        <button class="btn sm" data-cal="-1">‹</button>
        <div class="mon">${monthName}</div>
        <button class="btn sm" data-cal="1">›</button>
        <div class="cal-legend">${team().slice(0, 5).map((p) => `<span>${dot(p.name)}${esc(cap(p.name))}</span>`).join("")}</div>
      </div>
      <div class="cal">
        ${dows.map((d) => `<div class="dow">${d}</div>`).join("")}
        ${cells.join("")}
      </div>
      <div class="cal-foot"><span>${monthName}: ${totalEv} scheduled job${totalEv === 1 ? "" : "s"}</span><span class="right" data-download>Download this month</span></div>`;
  }

  // ---------------------------------------------------------------- FILES
  async function loadFiles(path) {
    try {
      const q = path ? "?path=" + encodeURIComponent(path) : "";
      const d = await api("/files" + q);
      S.files = d; S.fileOpen = null; S.fileBody = "";
    } catch (e) { S.files = { path, entries: [], _err: String(e.message) }; }
    if (S.tab === "files") renderFilesVariant();
  }
  // The harness returns file content as a base64 data URL, not a plain string —
  // decode it so the viewer shows real text instead of a raw JSON/base64 blob.
  function decodeFileRead(d) {
    if (typeof d === "string") return d;
    if (typeof d.content === "string") return d.content;
    if (typeof d.data_url === "string") {
      const i = d.data_url.indexOf(",");
      const b64 = i >= 0 ? d.data_url.slice(i + 1) : d.data_url;
      try {
        const bin = atob(b64); const bytes = new Uint8Array(bin.length);
        for (let k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
        return new TextDecoder("utf-8").decode(bytes);
      } catch { return bin; }
    }
    return JSON.stringify(d, null, 2);
  }
  async function openFile(path) {
    S.fileOpen = path; S.fileBody = "…";
    renderFiles();
    try { const d = await api("/files/read?path=" + encodeURIComponent(path)); S.fileBody = decodeFileRead(d); }
    catch (e) { S.fileBody = "Could not read file: " + e.message; }
    renderFiles();
  }
  // Artifact link: jump to Files and open the produced file (searches agent homes).
  async function openArtifact(nameOrPath) {
    setTab("files");
    toast("Opening " + nameOrPath.split("/").pop());
    const base = String(Path0()), cands = [];
    if (nameOrPath.startsWith("/")) cands.push(nameOrPath);
    else (S.profiles || []).forEach((p) => cands.push(`${p.path}/${nameOrPath}`, `${p.path}/workspace/${nameOrPath}`));
    for (const c of cands) {
      try { const d = await api("/files/read?path=" + encodeURIComponent(c)); if (d) { const txt = decodeFileRead(d); S.fileOpen = c; S.fileBody = txt; await loadFiles(c.slice(0, c.lastIndexOf("/"))); S.fileOpen = c; S.fileBody = txt; return renderFiles(); } } catch {}
    }
    toast("That file isn't on disk yet — the agent mentioned it in its report.");
  }
  const Path0 = () => (S.profiles?.[0]?.path || "");
  const fmtSize = (b) => b == null ? "" : b < 1024 ? b + " B" : b < 1048576 ? (b / 1024).toFixed(1) + " KB" : (b / 1048576).toFixed(1) + " MB";
  // The legacy split-pane Files page. It stopped being the Files tab a while
  // ago, but three live call sites still reach it — openFile(), openArtifact()
  // and the delegated [data-file] handler at line 3944 — and each one silently
  // swapped the page the user is looking at for the dead one. Alias it to the
  // real page so [data-file] and [data-artifact] keep working and land where
  // the reader already is. (Its old markup is now inside renderFilesVariant.)
  function renderFiles() { renderFilesVariant(); }

  // ============================================================ FILES+OUTPUTS: OVERVIEW
  // The Files tab's real content: search, categories, per-agent real filesystem
  // folders and a storage breakdown — built against the real /local/outputs feed
  // (task_attachments joined to the task/agent that produced them). No dummy rows.
  S.allOutputs = S.allOutputs || null;
  async function loadOutputs() {
    try { S.allOutputs = await fetch("/local/outputs").then((r) => r.json()); }
    catch { S.allOutputs = []; }
  }
  const fvCtx = () => ({
    esc, cap, fmtSize, ago, mascot, team,
    open: openOutput, openTask: (id) => openItem(id),
    filesRoot: () => Path0(),
    machine: () => S.machine || {},
    profiles: () => S.profiles || [],
  });
  async function openOutput(o) {
    if (!o) return;
    const isText = /\.(md|txt|json|csv|log|ya?ml)$/i.test(o.name || "");
    if (!isText) { window.open(`/api/plugins/kanban/attachments/${o.id}`, "_blank"); return; }
    drawerShow(`
      <div class="dw-head"><div><div class="who">${esc(o.name)}</div>
        <div class="role">${esc(cap(o.assignee || "team"))} · ${esc(o.task_title || "")}</div></div>
        <button class="dw-close" data-dw-close style="margin-left:auto">×</button></div>
      <div class="dw-body"><div class="viewer" style="border:0"><pre id="fv-open-body"><span class="spin"></span> Loading…</pre></div></div>
      <div class="dw-foot"><a class="btn sm" href="/api/plugins/kanban/attachments/${o.id}" target="_blank">Download</a>
        <button class="btn sm ghost" data-dw-close style="margin-left:auto">Close</button></div>`);
    try {
      const txt = await fetch(`/api/plugins/kanban/attachments/${o.id}`).then((r) => r.text());
      const box = $("#fv-open-body");
      if (box) {
        // Deliverables ARE markdown — this is the surface the typography doc is
        // written for. textContent showed a briefing's headings and tables as one
        // monospace block.
        if (isMd(o.name)) { const d = document.createElement("div"); d.className = "md";
          d.innerHTML = mdRender(txt); box.replaceWith(d); }
        else box.textContent = txt;
      }
    } catch (e) { const box = $("#fv-open-body"); if (box) box.textContent = "Couldn't load: " + e.message; }
  }
  // Files = "what has my team made for me lately". That list leads, at full
  // width, with nothing above it but the search box. Everything that used to
  // sit on top of it — a Categories row that only ever had one category, a
  // one-segment donut, and a "team workspaces on disk" caveat card — is gone.
  function renderFilesVariant() {
    const fv = fvS();
    if (!S.allOutputs) loadOutputs().then(() => { if (S.tab === "files") renderFilesVariant(); });
    const outs = S.allOutputs;               // null while loading, [] when genuinely empty
    const browsing = fv.browse || !!S.fileOpen;

    const body = browsing ? fvBrowseHTML()
      : outs === null ? `<div class="empty" style="margin-top:8px"><span class="spin"></span> Reading what your team has produced…</div>`
      : `<div class="fx-count" id="fx-count">${fvCountLabel()}</div>
         <div id="fx-results">${fvResultsHTML()}</div>
         ${fvFoldersHTML()}`;

    view.innerHTML = `
      <h1>Files</h1>
      <p class="sub">Everything your team has produced — newest first.</p>
      <div class="fx-files">
        ${browsing || (outs && outs.length) ? `<div class="fx-search">
          <input id="fx-q" type="search" autocomplete="off" spellcheck="false"
            placeholder="${browsing ? "Filter this folder…" : "Search files, tasks or teammates…"}"
            value="${esc(fv.q)}"></div>` : ""}
        ${body}
      </div>`;
    fvWire();
  }

  // ---------------------------------------------------------------- SETTINGS
  // ============================================================ CONFIGURE
  // Everything here is derived from /local/setup at render time — real state,
  // never a stored "done" flag. Big cards, one action each.
  const CONN_META2 = {
    gmail:  { icon: "✉️", color: "#ea4335", hint: "Read and draft email" },
    drive:  { icon: "📁", color: "#4285f4", hint: "Read files and folders" },
    sheets: { icon: "📊", color: "#34a853", hint: "Read and update spreadsheets" },
    slack:  { icon: "💬", color: "#611f69", hint: "Read channels, draft messages" },
  };
  const GW_META = {
    slack:    { label: "Slack",    icon: "💬", hint: "Message your employee from Slack" },
    telegram: { label: "Telegram", icon: "✈️", hint: "Chat with it from Telegram" },
    whatsapp: { label: "WhatsApp", icon: "🟢", hint: "Chat with it from WhatsApp" },
  };
  async function loadSetup() {
    try { S.setup = await fetch("/local/setup").then((r) => r.json()); }
    catch { S.setup = null; }
  }
  // Configure is the onboarding surface, so it is shaped like a dashboard, not a
  // document: one screenful, three sideways rails (Accounts → Team → Skills) in
  // the order you actually set things up. Everything is still derived from the
  // live /local/setup poll at render time — no stored "done" flags, nothing
  // invented. What changed is the editing: the eighteen identical "✓ Ready"
  // labels are gone, because a row that says the same thing as the seventeen
  // rows beside it carries no information. A teammate that is fine is quiet;
  // only a real difference (a signed-out account, a missing key, no schedule)
  // is allowed to spend colour.
  function renderConfigure() {
    if (!S.setup) {
      S._cfgSig = null;
      view.innerHTML = `<div class="empty" style="margin-top:40px"><span class="spin"></span> Checking your setup…</div>`;
      loadSetup().then(renderConfigure); return;
    }
    const su = S.setup;
    const conns = su.connectors || {};
    const agents = su.agents || [];
    const gws = su.gateways || {};

    // Same arithmetic as before, so "21 of 25" keeps meaning exactly what it
    // meant — it just stops being a banner and becomes one line in the header.
    const items = [];
    Object.values(conns).forEach((c) => items.push(c.status === "connected"));
    agents.forEach((a) => items.push(a.has_config && a.has_model_key && a.has_soul));
    Object.values(gws).forEach((g) => items.push(g.configured));
    const done = items.filter(Boolean).length;
    const pct = items.length ? Math.round((done / items.length) * 100) : 0;

    // ── Accounts ────────────────────────────────────────────────────────────
    const connKeysAll = Object.keys(conns);
    const connOn = connKeysAll.filter((k) => conns[k].status === "connected").length;
    const firstGap = connKeysAll.find((k) => conns[k].status !== "connected");
    const acctItem = (k) => {
      const c = conns[k], m = CONN_META2[k] || { icon: "🔌", color: "#888" }, st = c.status;
      const line = st === "connected"
        ? `${c.agents.length} agent${c.agents.length === 1 ? "" : "s"} can use it`
        : st === "needs_creds"
          ? `Set up on ${c.broken_on.map(cap).join(", ")} but signed out`
          : (m.hint || "Not connected");
      return `<div class="cfg-item cfg-acct ${st === "connected" ? "" : st === "needs_creds" ? "att" : "ghost"}">
        <div class="cfg-i-top">
          <span class="cfg-i-ico plate">${brandMark(k, 17)}</span>
          <b>${esc(c.label)}</b>
          ${st === "connected" ? `<i class="cfg-dot ok" title="Connected"></i>` : ""}
        </div>
        <div class="cfg-i-line" title="${esc(line)}">${esc(line)}</div>
        <div class="cfg-i-foot">${st === "connected"
          // A connected account used to render an empty footer, which left the
          // card 76px of dead space once the rail equalised heights. These are
          // the real agents from c.agents — the same footer shape a team card
          // uses for its connector marks, just the other way round.
          ? `<span class="cfg-i-conns" title="${esc(c.agents.map(cap).join(", "))}">${
              c.agents.slice(0, 6).map((n) => mascot(n, 16)).join("")}${
              c.agents.length > 6 ? `<i class="cfg-i-more">+${c.agents.length - 6}</i>` : ""}</span>`
          : `<button class="btn sm ${st === "needs_creds" ? "" : "primary"}" data-cfg-connect="${esc(k)}">${
              st === "needs_creds" ? "Finish setup" : "Connect"}</button>`}</div>
      </div>`;
    };

    // ── Team ────────────────────────────────────────────────────────────────
    // S.cron starts as an empty array and only fills after the first refresh, so
    // "no schedule" is only claimed once we have seen at least one real job —
    // otherwise a slow poll would libel the whole team on first paint.
    const cronReady = Array.isArray(S.cron) && S.cron.length > 0;
    const agentGaps = (a) => {
      const g = [];
      if (!a.has_model_key) g.push("no model key");
      if (!a.has_soul) g.push("no persona");
      if (!a.has_config) g.push("no config");
      const out = Object.keys(conns).filter((k) => (conns[k].broken_on || []).includes(a.name))
        .map((k) => conns[k].label);
      if (out.length) g.push(`${out.join(" + ")} signed out`);
      return g;
    };
    const teamItem = (a) => {
      const gaps = agentGaps(a);
      const j = agentJob(a.name);
      const quiet = j ? `${humanCron(j)} · ${fmtNext(j.next_ts)}`
        : a.duties ? `${a.duties} daily dut${a.duties === 1 ? "y" : "ies"}`
        : "";
      // One expression, used twice: the clamped body text and the full text in
      // title=, so a long "set up on …" list stays readable on hover.
      const line = gaps.length ? gaps.join(" · ") : quiet;
      return `<button class="cfg-item cfg-agent ${gaps.length ? "att" : ""}" data-agent="${esc(a.name)}">
        <div class="cfg-i-top">
          <span class="cfg-i-ico" style="background:var(--surface)">${mascot(a.name, 22)}</span>
          <b>${esc(cap(a.name))}</b>
        </div>
        <div class="cfg-i-line" title="${esc(line)}">${esc(line)}</div>
        <div class="cfg-i-foot">
          <span class="cfg-i-conns">${(a.connectors || []).map((k) => connIcon(k, 14)).join("")}</span>
          ${gaps.length ? `<span class="cfg-i-flag">Needs you</span>` : ""}
        </div>
      </button>`;
    };
    // Roles nobody has hired yet stay reachable, as dashed ghosts after the real
    // team — same data-cfg-hire path as before.
    const hired = new Set(agents.map((a) => a.name));
    const openRoles = Object.keys(ROLE_CARDS).filter((r) => !hired.has(r));
    const roleItem = (r) => {
      const rc = ROLE_CARDS[r] || {};
      return `<button class="cfg-item ghost" data-cfg-hire="${esc(r)}">
        <div class="cfg-i-top"><span class="cfg-i-ico" style="background:var(--brand-soft)">${rc.icon || "🤖"}</span>
          <b>${esc(cap(r))}</b></div>
        <div class="cfg-i-line" title="${esc(rc.desc || "")}">${esc(rc.desc || "")}</div>
        <div class="cfg-i-foot"><span class="cfg-i-hire">+ Hire</span></div>
      </button>`;
    };
    const needy = agents.filter((a) => agentGaps(a).length);
    const fine = agents.filter((a) => !agentGaps(a).length);
    const teamCards2 = [...needy.map(teamItem), ...fine.map(teamItem), ...openRoles.map(roleItem)].join("");

    // ── Skills (owned by skillsRail) ────────────────────────────────────────
    const skillN = S.skills && Array.isArray(S.skills.list) ? S.skills.list.length : null;

    // ── Where you can reach it (moved here from Home, folded into the header) ─
    const plat = (S.status && S.status.gateway_platforms) || null;
    const chans = Object.keys(gws).map((k) => {
      const m = GW_META[k] || {};
      return { key: k, label: m.label || cap(k), art: CH_LOGO[k] || ic(CONN_ICON[k] || "chat", 15),
               on: !!gws[k].configured, attr: `data-cfg-gateway="${esc(k)}"` };
    });
    // Email is not a gateway in /local/setup — it comes off the live platform
    // list, the same source Home read. No platform list, no email chip.
    if (plat) chans.push({ key: "email", label: "Email", art: CH_LOGO.email,
                           on: !!plat.email, attr: `data-setup-ch="email"` });
    const chanOn = chans.filter((c) => c.on).length;

    const html = `
      <div class="cfg2">
        <header class="cfg2-head">
          <div class="cfg2-title">
            <h1>Set up your team</h1>
            <div class="cfg2-prog" title="${done} of ${items.length} checks pass right now">
              <i class="bar"><i style="width:${pct}%"></i></i>
              <span>${done} of ${items.length} ready</span>
            </div>
          </div>
          ${chans.length ? `<div class="cfg2-chans" role="group" aria-label="Where you can reach your team">
            <span class="cfg2-chans-l">Reach it on <b>${chanOn}/${chans.length}</b></span>
            ${chans.map((c) => `<button class="cfg-chan ${c.on ? "on" : ""}" ${c.attr}
              title="${esc(c.label)} — ${c.on ? "set up" : "not set up yet"}">
              <span class="cfg-chan-art">${c.art}</span><span>${esc(c.label)}</span>
              ${c.on ? `<i class="cfg-dot ok"></i>` : `<i class="cfg-chan-add">Set up</i>`}
            </button>`).join("")}
          </div>` : ""}
          <div class="cfg2-acts">
            <button class="btn sm" data-tab-go="settings">Vault, memory &amp; machine ›</button>
          </div>
        </header>

        ${cfgRail({
          icon: "plug", id: "accounts", title: "Accounts", sub: "", cls: "fits",
          action: "",
          body: connKeysAll.map(acctItem).join(""),
        })}

        ${cfgRail({
          icon: "users", id: "team", title: "Team",
          sub: "",
          action: `<button class="btn sm" data-tab-go="hire">Hire someone</button>`,
          body: teamCards2,
        })}

        ${cfgSkillsRail(skillN)}
      </div>`;

    cfgPaint(html);
  }

  // Ready-to-hire specialist roles, researched from real 2026 demand. Hiring
  // one creates a genuine profile (own SOUL.md, model, skills, workspace) —
  // the same path the onboarding wizard uses.
  S.presets = null;
  async function loadPresets() {
    try { S.presets = await fetch("/local/presets").then((r) => r.json()); }
    catch { S.presets = []; }
  }
  function presetsGrid() {
    if (!S.presets) { loadPresets().then(() => { if (S.tab === "configure") renderConfigure(); }); return `<div class="ph-sub"><span class="spin"></span> Loading roles…</div>`; }
    if (!S.presets.length) return `<div class="ph-sub">No specialist roles available.</div>`;
    return `<div class="pr-grid">${S.presets.map((p) => `
      <div class="pr-card ${p.hired ? "hired" : ""}">
        <div class="pr-top"><span class="pr-ico">${p.icon}</span>
          <div class="pr-t"><b>${mkT(p.title)}</b><em>${mkT(p.tagline)}</em></div></div>
        <ul class="pr-duties">${(p.duties || []).slice(0, 3).map((d) => `<li>${mkT(d)}</li>`).join("")}</ul>
        <div class="pr-foot">
          <span class="pr-conns">${(p.connectors || []).map((c) => connIcon(c, 15)).join("") || `<span class="muted" style="font-size:11px">No accounts needed</span>`}</span>
          ${p.hired ? `<span class="pill ok">On your team</span>`
            : `<button class="btn primary sm" data-cfg-hire="${esc(p.key)}">Hire</button>`}
        </div>
        <details class="pr-why"><summary>Why this role</summary><p>${mkT(p.why)}</p></details>
      </div>`).join("")}</div>`;
  }
  // ── Marketplace ────────────────────────────────────────────────────────
  // Every card is a real, shippable employee: hiring one writes a profile with
  // its own SOUL.md, memories/MEMORY.md and connector wiring. Same catalogue
  // the Configure tab reads, just merchandised.
  S.mk = { q: "", cat: "All", open: null };
  // Catalogue copy is written with {company}/{owner} tokens so the same entry
  // reads right for any founder — fill them everywhere it's shown, not just SOUL.
  const mkFill = (s) => String(s ?? "")
    .replace(/\{company\}/g, ST.identity.company || DEFAULT_COMPANY)
    .replace(/\{owner\}/g, ST.identity.owner || USER);
  const mkT = (s) => esc(mkFill(s));
  const MK_CATS = ["All", "Revenue", "Customer", "Content", "Research", "Operations"];
  const MK_BLURB = {
    Revenue: "Bring in and keep the money",
    Customer: "Look after the people who pay you",
    Content: "Say the thing, everywhere",
    Research: "Know before you commit",
    Operations: "Keep the machine running",
  };

  function mkFiltered() {
    const q = S.mk.q.trim().toLowerCase();
    return (S.presets || []).filter((p) => {
      if (S.mk.cat !== "All" && p.category !== S.mk.cat) return false;
      if (!q) return true;
      return mkFill([p.title, p.tagline, p.why, p.category, ...(p.duties || [])].join(" "))
        .toLowerCase().includes(q);
    });
  }
  // Which accounts this role needs that aren't set up yet — hiring still works,
  // the agent just can't reach that account until the user connects it.
  function mkMissing(p) {
    const have = (S.setup && S.setup.connectors) || {};
    return (p.connectors || []).filter((c) => !(have[c] && have[c].connected));
  }

  // One card = one hiring decision. Role, what they do in a line, the accounts
  // they touch, and a single button. Everything else lives on the profile.
  // The tools it works with lead the card, as real logos on plates — that is what
  // a person recognises before they have read a word. A lone grey glyph in a
  // lilac square told you nothing about the role and looked machine-generated.
  function mkCard(p) {
    const conns = (p.connectors || []);
    return `<div class="mk-card ${p.hired ? "hired" : ""}" data-mk-open="${esc(p.key)}">
      <div class="mk-plate">
        ${conns.length
          ? conns.slice(0, 4).map((c) => brandTile(c, 34)).join("")
            + (conns.length > 4 ? `<span class="mk-more">+${conns.length - 4}</span>` : "")
          : `<span class="bt">${ic("folder", 20)}</span>
             <span class="mk-plate-none">Works from its own files</span>`}
      </div>
      <div class="mk-body">
        <b class="mk-name">${mkT(p.title)}</b>
        <p class="mk-line">${mkT(p.tagline)}</p>
      </div>
      <div class="mk-foot">
        <span class="mk-cat">${esc(p.category || "General")}</span>
        ${p.hired ? `<span class="mk-on">On your team</span>`
          : `<button class="btn primary mk-hire" data-mk-hire="${esc(p.key)}">Hire</button>`}
      </div>
    </div>`;
  }

  // Full profile — the "job description" a founder reads before hiring.
  function mkProfile(p) {
    const miss = mkMissing(p);
    const soul = mkFill(p.soul);
    return `
      <button class="btn sm ghost mk-back" data-mk-close>‹ All employees</button>
      <div class="mk-hero card">
        <span class="mk-hero-ico">${p.icon}</span>
        <div class="mk-hero-t">
          <span class="mk-cat">${esc(p.category)}</span>
          <b>${mkT(p.title)}</b>
          <em>${mkT(p.tagline)}</em>
        </div>
        ${p.hired ? `<span class="pill ok">Already on your team</span>`
          : `<button class="btn primary" data-mk-hire="${esc(p.key)}">Hire ${mkT(p.title)}</button>`}
      </div>
      <div class="mk-cols">
        <div class="mk-col">
          <div class="section-label">What they do all day</div>
          <ul class="mk-longduties">${(p.duties || []).map((d) => `<li>${mkT(d)}</li>`).join("")}</ul>
          <div class="section-label">Why hire this role</div>
          <p class="mk-why">${mkT(p.why)}</p>
          ${p.deliverable ? `<div class="section-label">What lands in your Files</div>
            <div class="mk-deliv"><span class="mk-deliv-ico">${ic("file", 13)}</span><span>${mkT(p.deliverable)}</span></div>` : ""}
          ${p.suggested_duty ? `<div class="section-label">Suggested schedule</div>
            <div class="mk-duty"><span>🕘</span><span>${mkT(p.suggested_duty)}</span>
            <em>Set up on the agent's page after hiring.</em></div>` : ""}
        </div>
        <div class="mk-col">
          <div class="section-label">Accounts they use</div>
          ${(p.connectors || []).length ? `<div class="mk-connlist">${p.connectors.map((c) => {
            const on = !miss.includes(c);
            return `<div class="mk-conn ${on ? "on" : "off"}">${connIcon(c, 18)}
              <b>${esc(connMeta(c).label)}</b>
              ${on ? `<span class="pill ok">Connected</span>`
                : `<button class="btn sm ghost" data-cfg-connect="${esc(c)}">Connect</button>`}</div>`;
          }).join("")}</div>` : `<div class="ph-sub">Works with files only — nothing to connect.</div>`}
          <div class="section-label">Their soul <span class="muted">SOUL.md</span></div>
          <pre class="mk-file">${esc(soul)}</pre>
          ${p.memory ? `<div class="section-label">What they start out knowing <span class="muted">MEMORY.md</span></div>
            <pre class="mk-file">${mkT(p.memory)}</pre>` : ""}
        </div>
      </div>`;
  }

  function renderHire() {
    const view = $("#view");
    // Setup is only needed to mark which accounts are already connected — if it
    // can't be fetched we still show the whole catalogue rather than spinning.
    if (!S.presets || (!S.setup && !S.mk._noSetup)) {
      Promise.all([S.presets ? null : loadPresets(), S.setup ? null : loadSetup()])
        .then(() => { S.mk._noSetup = !S.setup; if (S.tab === "hire") renderHire(); });
      view.innerHTML = `<div class="ph-sub"><span class="spin"></span> Loading the marketplace…</div>`;
      return;
    }
    if (S.mk.open) {
      const p = S.presets.find((x) => x.key === S.mk.open);
      if (p) { view.innerHTML = `<div class="mk-wrap">${mkProfile(p)}</div>`; return; }
      S.mk.open = null;
    }
    const list = mkFiltered();
    const hired = S.presets.filter((p) => p.hired).length;
    const counts = (c) => c === "All" ? S.presets.length : S.presets.filter((p) => p.category === c).length;
    view.innerHTML = `<div class="mk-wrap">
      <p class="mk-lede">${S.presets.length} specialists, ready to start today${
        hired ? ` — ${hired} already on your team` : ""}. Open any one to read the full job description.</p>
      <div class="mk-bar">
        <span class="mk-chips">${MK_CATS.map((c) => `
          <button class="mk-chip ${S.mk.cat === c ? "on" : ""}" data-mk-cat="${c}">${c}<i>${counts(c)}</i></button>`).join("")}</span>
      </div>
      ${S.mk.cat !== "All" && MK_BLURB[S.mk.cat] ? `<div class="mk-catline">${MK_BLURB[S.mk.cat]}</div>` : ""}
      ${list.length ? `<div class="mk-grid">${list.map(mkCard).join("")}</div>`
        : `<div class="ph-sub" style="padding:30px 0;text-align:center">No employees in ${esc(S.mk.cat)}.
           <button class="btn sm ghost" data-mk-cat="All" style="margin-left:8px">Show all</button></div>`}
    </div>`;
  }

  // ── AI Agents Marketplace ──────────────────────────────────────────────
  // A second, much larger catalogue than the Hire tab's 20 researched business
  // roles: agent templates clustered from the 262 real community use-cases in
  // website/src/data/userStories.json, covering life automation as well as work.
  //
  // Deliberately separate from the Hire tab in every respect — own endpoint, own
  // state namespace (S.ag, never S.mk), own category taxonomy. The two tabs
  // cannot disturb each other, which is why this is additive rather than a
  // rewrite of renderHire.
  S.ag = { q: "", typed: "", cat: "All", sort: "recommended", open: null };
  S.agTemplates = null;
  S.agConn = null;

  const AG_CATS = ["All", "Personal", "Engineering", "Business Ops", "Content",
    "Research", "Creative", "Home & Devices", "Money", "Health & Wellbeing",
    "Comms", "Learning", "Security & Privacy", "Growth & Marketing"];
  const AG_BLURB = {
    "Personal": "Your own day, handled",
    "Engineering": "The work around the code",
    "Business Ops": "Keep the business running",
    "Content": "Say it, everywhere, in your voice",
    "Research": "Know before you commit",
    "Creative": "Make the thing",
    "Home & Devices": "The machines you own",
    "Money": "Watch what leaves the account",
    "Health & Wellbeing": "The body you're stuck with",
    "Comms": "Who reaches you, and how",
    "Learning": "Get better at something",
    "Security & Privacy": "Before someone else finds it",
    "Growth & Marketing": "Bring people in",
  };
  const AG_SORTS = {
    recommended: "Recommended",
    az: "A–Z",
    connectors: "Most connectors",
    newest: "Newest",
  };

  async function loadTemplates() {
    try { S.agTemplates = await fetch("/local/agent_templates").then((r) => r.json()); }
    catch { S.agTemplates = []; }
    if (!Array.isArray(S.agTemplates)) S.agTemplates = [];
  }
  async function loadAgConn() {
    try { S.agConn = await fetch("/local/connectors").then((r) => r.json()); }
    catch { S.agConn = {}; }
  }
  // Connector presentation comes from connectors.json so a card can show
  // "Google Calendar" rather than a capitalised slug, and so `kind` — the
  // wired / local-stand-in / planned honesty contract — is available to the UI.
  const agConn = (slug) => (S.agConn && S.agConn[slug]) || null;
  const agConnLabel = (slug) => (agConn(slug) || {}).label || connMeta(slug).label;
  const agConnKind = (slug) => (agConn(slug) || {}).kind || "planned";
  // The real brand mark when we have one, then the brand's own wordmark letters,
  // then a line glyph. Never the connector's emoji: an emoji that merely rhymes
  // with the service (a crystal ball for Obsidian, an alien for Reddit) reads as
  // a placeholder, not an integration. Never a brand logo for something that
  // isn't that service either — same rule the BRAND map states for "drive".
  function agTile(slug, size = 34) {
    if (BRAND[slug]) return brandTile(slug, size);
    if (LETTER[slug]) return letterTile(slug, size);
    return brandTile(slug, size);
  }

  function agFiltered() {
    const q = S.ag.q.trim().toLowerCase();
    let list = (S.agTemplates || []).filter((t) => {
      if (S.ag.cat !== "All" && t.category !== S.ag.cat) return false;
      if (!q) return true;
      return mkFill([t.title, t.tagline, t.why, t.category,
        ...(t.duties || []), ...(t.connectors || []), ...(t.departments || [])].join(" "))
        .toLowerCase().includes(q);
    });
    const by = S.ag.sort;
    if (by === "az") list = list.slice().sort((a, b) => a.title.localeCompare(b.title));
    else if (by === "connectors") list = list.slice().sort((a, b) =>
      (b.connectors || []).length - (a.connectors || []).length || a.title.localeCompare(b.title));
    else if (by === "newest") list = list.slice().reverse();
    // "recommended" is catalogue order — the order the templates were curated in.
    return list;
  }

  // ── Requirements: what an agent must have before it can work ────────────
  // Every judgement here comes from the BE's evaluated requirement list. The FE
  // classifies nothing and infers nothing, so the badge on a card and the
  // checklist on that agent's page can never disagree with the gate that
  // actually decides whether the agent gets work.
  const REQ_ICON = { secret: "key", config: "settings", connector: "plug",
    mcp: "cpu", host: "terminal", platform: "sparkles", choice: "globe",
    context: "pencil" };
  const REQ_NOUN = { secret: "credential", config: "setting", connector: "account",
    mcp: "server", host: "program", platform: "model access", choice: "provider",
    context: "answer" };
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

  // What the user has typed but not yet saved, keyed by variable.
  //
  // These surfaces repaint on their own: the agent page re-renders when
  // connectors and memory finish hydrating, and the marketplace grid re-renders
  // on every keystroke in its search box. Without a draft kept outside the DOM,
  // a repaint landing mid-type silently empties the field — which cost a
  // half-typed path in testing and would cost a pasted API key in real use.
  S.reqDraft = {};
  document.addEventListener("input", (e) => {
    const el = e.target.closest && e.target.closest("[data-rq-in]");
    if (el) S.reqDraft[el.getAttribute("data-rq-in")] = el.value;
  }, true);

  // What the user has to go and get, said in their words rather than in
  // variable names: "2 accounts" reads as work to do; "SLACK_BOT_TOKEN,
  // GITHUB_TOKEN" reads as a stack trace.
  function reqNeedPhrase(n) {
    const left = (n.missing || []).length;
    if (!left) return "";
    const kinds = {};
    (n.missing || []).forEach((m) => { kinds[m.kind] = (kinds[m.kind] || 0) + 1; });
    return Object.keys(kinds).map((k) => plural(kinds[k], REQ_NOUN[k] || "item")).join(" + ");
  }

  function reqPill(n, { compact = false } = {}) {
    if (!n) return "";
    if (n.state === "ready") {
      return `<span class="rq-pill ok">${ic("check", 12)}Ready to work</span>`;
    }
    if (n.state === "paused") return `<span class="rq-pill off">Paused</span>`;
    const phrase = reqNeedPhrase(n);
    if (!phrase) return `<span class="rq-pill ok">${ic("check", 12)}Ready to work</span>`;
    // A blocked agent and a grandfathered one look different on purpose: the
    // first cannot be given work, the second is running and merely incomplete.
    const cls = n.blocked ? "warn" : "soft";
    const verb = n.blocked ? "Needs" : "Missing";
    return `<span class="rq-pill ${cls}" title="${esc((n.missing || []).map((m) => m.id).join(", "))}">
      ${ic(n.blocked ? "alert" : "key", 12)}${verb} ${esc(phrase)}${compact ? "" : ""}</span>`;
  }

  // One row per requirement. `mode` decides where a typed value goes: at hire
  // time it is collected and handed to create_agent, and afterwards it is saved
  // straight into that agent's own vault scope.
  function reqRow(q, mode, agent) {
    const kind = q.kind;
    const ok = q.satisfied;
    const isVar = kind === "secret" || kind === "config" || kind === "platform"
      || kind === "context";
    if (kind === "choice") { /* a group header, not a field */ }
    const noun = REQ_NOUN[kind] || "item";
    let note = q.hint || "";
    if (kind === "mcp") {
      note = q.detail && q.detail.pending_create
        ? "Wired up automatically when the agent is created"
        : (q.detail && q.detail.declared === false
            ? "Not wired on this agent yet"
            : (q.detail && (q.detail.unresolved || []).length
                ? `Waiting on ${q.detail.unresolved.join(", ")}`
                : q.hint || ""));
    } else if (kind === "host" && !ok) {
      note = `${q.hint || ""} — not found on this machine`.trim();
    } else if (kind === "choice" && q.detail) {
      // One capability, several interchangeable providers. Naming the one that
      // is already connected matters: otherwise a satisfied requirement looks
      // identical to a lucky guess.
      note = (q.detail.connected || []).length
        ? `Connected via ${q.detail.connected.join(", ")}`
        : `Connect any one of: ${(q.detail.members || []).join(", ")}`;
    } else if (kind === "connector" && q.detail) {
      note = (q.detail.missing || []).length
        ? `Needs ${q.detail.missing.join(", ")}` : (q.detail.note || "Connected");
    }
    const where = q.where === "global" ? "shared across your team" : "";
    // A config value is shown in full. Masking a path makes the typo that is
    // usually the actual problem impossible to spot.
    const shown = ok && kind === "config" && q.value ? q.value
      : (ok && q.hint_tail ? `••••${q.hint_tail}` : "");
    // Editable only when the user is the one who supplies it. Anything we
    // provision must never present a text box, or the founder is back to typing
    // filesystem paths — which is how INVEST_HOME got set to the operator's real
    // openInvest ledger, with an unexpanded `~` that resolves nowhere.
    const editable = isVar && q.provider === "user" && !ok;
    return `<div class="rq-row ${ok ? "ok" : (q.required ? "need" : "opt")}">
      <span class="rq-ico">${ic(ok ? "check" : (REQ_ICON[kind] || "circle"), 14)}</span>
      <div class="rq-main">
        <div class="rq-head">
          ${kind === "context"
            ? `<b class="rq-q">${esc(q.label || q.id)}</b>`
            : `<code>${esc(q.label || q.id)}</code>`}
          ${q.required || kind === "platform" ? "" : `<span class="rq-tag">optional</span>`}
          ${kind === "platform" ? `<span class="rq-tag prov">we provide this</span>` : ""}
          ${q.server && kind !== "mcp" ? `<span class="rq-tag">${esc(q.server)}</span>` : ""}
          ${where ? `<span class="rq-tag">${esc(where)}</span>` : ""}
        </div>
        ${note ? `<p class="rq-note">${esc(note)}</p>` : ""}
        ${editable ? `<input class="rq-in" type="${kind === "secret" ? "password" : "text"}"
            data-rq-in="${esc(q.id)}" data-rq-kind="${esc(kind)}"
            placeholder="${esc(kind === "context" ? (q.placeholder || "Your answer")
              : kind === "secret" ? `Paste the ${noun}` : "Value")}"
            value="${esc(S.reqDraft[q.id] || "")}" autocomplete="off" spellcheck="false">
          ${mode === "manage" ? `<button class="btn sm rq-save" data-rq-save="${esc(q.id)}"
            data-rq-agent="${esc(agent || "")}">Save</button>` : ""}` : ""}
        ${ok && shown ? `<span class="rq-have">${esc(shown)}</span>` : ""}
      </div>
    </div>`;
  }

  // The checklist. Shown on the agent's page BEFORE it is hired, which is the
  // whole point: the user decides knowing what the agent will demand, instead
  // of finding out from a failed task a week later.
  function reqPanel(t, mode, { header = true } = {}) {
    const n = t.needs;
    if (!n) return "";
    const reqs = (t.requirements || []).slice()
      .sort((a, b) => (a.satisfied - b.satisfied) || (b.required - a.required));
    // Only what the USER provides is theirs to see as work. Paths, state
    // directories, region flags and MCP wiring are ours to set before an agent is
    // ever offered — listing them here asked a founder to do our build steps.
    const mine = reqs.filter((q) => q.provider === "user");
    const need = mine.filter((q) => q.required);
    const opt = mine.filter((q) => !q.required);
    const prov = reqs.filter((q) => q.kind === "platform");
    const ours = n.provisioning || [];
    // An operator note must survive this branch. committee-agent asks the user
    // for nothing and still owes an openInvest init — returning early here hid
    // that entirely, which is the same blind spot this whole feature exists to
    // remove, just moved one level up.
    const operatorNote = ours.length ? `<p class="rq-warn">${ic("alert", 12)}
      Operator: ${esc(String(ours.length))} thing${ours.length === 1 ? "" : "s"} we owe this agent —
      ${esc(ours.map((x) => x.id + (x.install ? " (needs an install)" : "")).join(", "))}.
      Not a user-facing task; this agent shouldn't ship until it's done.</p>` : "";
    if (!need.length && !opt.length) {
      return `<div class="mk-deliv"><span class="mk-deliv-ico">${ic("check", 13)}</span>
        <span>${ours.length
          ? "Nothing for you to connect — we finish its setup before it reaches you."
          : "Nothing to connect — it works with files only."}</span></div>${operatorNote}`;
    }
    const left = need.filter((q) => !q.satisfied).length;
    return `<div class="rq-panel">
      ${header ? `<div class="rq-top">
        <b>${left ? `${plural(left, "account")} to connect` : "Everything it needs is set"}</b>
        <span class="rq-count">${n.required_met}/${n.required_total}</span>
      </div>` : ""}
      ${left && mode === "hire" ? `<p class="rq-lede">Fill these in now and it starts work
        immediately. Leave them and it's created but held until you do.</p>` : ""}
      <div class="rq-list">${need.map((q) => reqRow(q, mode, t.hired ? t.key : null)).join("")}</div>
      ${opt.length ? `<div class="rq-sub">Optional — unlocks more, not required to start</div>
        <div class="rq-list">${opt.map((q) => reqRow(q, mode, t.hired ? t.key : null)).join("")}</div>` : ""}
      ${prov.length ? `<div class="rq-sub">Model access — provided by us, nothing for you to do</div>
        <div class="rq-list">${prov.map((q) => reqRow(q, mode, null)).join("")}</div>` : ""}
      ${(n.platform_missing || []).length ? `<p class="rq-warn">${ic("alert", 12)}
        Heads up for the operator: ${esc(n.platform_missing.join(", "))} isn't set in the shared
        environment yet, so this agent can't reach a model even once its own setup is done.</p>` : ""}
      ${operatorNote}
    </div>`;
  }

  function agCard(t) {
    const conns = t.connectors || [];
    const deps = (t.departments || []).slice(0, 2);
    const n = t.needs;
    return `<div class="mk-card ag-card ${t.hired ? "hired" : ""} ${n && n.blocked ? "gated" : ""}"
      data-ag-open="${esc(t.key)}">
      <div class="mk-plate">
        ${conns.length
          ? conns.slice(0, 3).map((c) => agTile(c, 34)).join("")
            + (conns.length > 3 ? `<span class="mk-more">+${conns.length - 3}</span>` : "")
          : `<span class="bt">${ic("folder", 20)}</span>
             <span class="mk-plate-none">Works from its own files</span>`}
      </div>
      <div class="mk-body">
        <b class="mk-name">${mkT(t.title)}</b>
        <p class="mk-line">${mkT(t.tagline)}</p>
      </div>
      <div class="mk-foot ag-foot">
        <span class="ag-deps">${deps.map((d) => `<span class="mk-cat">${esc(d)}</span>`).join("")}</span>
        ${t.hired ? `<span class="mk-on">On your team</span>` : reqPill(n, { compact: true })}
      </div>
      ${t.hired && n && n.state !== "ready" ? `<div class="ag-card-warn">${reqPill(n)}</div>` : ""}
    </div>`;
  }

  // The full template — what the agent is, what it needs, and the two files it
  // will be created with. The accounts list is grouped by `kind` so nothing here
  // implies an integration that does not exist yet.
  function agProfile(t) {
    const conns = t.connectors || [];
    const group = (kind) => conns.filter((c) => agConnKind(c) === kind);
    const wired = group("wired"), stand = group("local-stand-in"), planned = group("planned");
    // Hero order is readiness order, so the eye meets what already works first.
    const ordered = [...wired, ...stand, ...planned];
    const row = (c, note, cls) => `<div class="mk-conn ${cls}">${agTile(c, 22)}
      <b>${esc(agConnLabel(c))}</b><span class="ag-note">${esc(note)}</span></div>`;
    // The at-a-glance answer to "what does this plug into", in the hero. A chip
    // whose account isn't wired up yet is dimmed and says so, so a full row of
    // logos can never read as a full row of working integrations.
    const chip = (c) => {
      const k = agConnKind(c);
      const soon = k === "planned";
      return `<span class="ag-chip${soon ? " soon" : ""}${k === "local-stand-in" ? " stand" : ""}"
        title="${esc(agConnLabel(c))} — ${soon ? "connecting soon" : k === "local-stand-in" ? "a folder in its workspace for now" : "ready to connect"}"
        >${agTile(c, 18)}<span>${esc(agConnLabel(c))}</span>${soon ? `<em>soon</em>` : ""}</span>`;
    };
    const needs = (t.env || []).length;
    return `
      <button class="btn sm ghost mk-back" data-ag-close>‹ All agents</button>
      <div class="mk-hero card">
        <span class="mk-hero-ico">${t.icon || "🤖"}</span>
        <div class="mk-hero-t">
          <span class="mk-cat">${esc(t.category)}</span>
          <b>${mkT(t.title)}</b>
          <em>${mkT(t.tagline)}</em>
          ${ordered.length ? `<div class="ag-chips">${ordered.map(chip).join("")}</div>`
            : `<div class="ag-chips"><span class="ag-chip plain">${ic("folder", 14)}<span>Files only — nothing to connect</span></span></div>`}
        </div>
        ${t.hired
          ? `<div class="mk-hero-state">${reqPill(t.needs)}
              ${t.needs && t.needs.blocked
                ? `<button class="btn sm" data-ag-enable="${esc(t.key)}">Check again</button>` : ""}</div>`
          : `<div class="mk-hero-state">
              ${reqPill(t.needs)}
              <button class="btn primary" data-ag-create="${esc(t.key)}">Create ${mkT(t.title)}</button>
            </div>`}
      </div>
      <div class="mk-cols">
        <div class="mk-col">
          <div class="section-label lg">What it does all day</div>
          <ul class="mk-longduties">${(t.duties || []).map((d) => `<li>${mkT(d)}</li>`).join("")}</ul>
          ${t.deliverable ? `<div class="section-label">What lands in your Files</div>
            <div class="mk-deliv"><span class="mk-deliv-ico">${ic("file", 13)}</span><span>${mkT(t.deliverable)}</span></div>` : ""}
          ${t.suggested_duty ? `<div class="section-label">Suggested schedule</div>
            <div class="mk-duty"><span>${ic("clock", 14)}</span><span>${mkT(t.suggested_duty)}</span>
            <em>Set up on the agent's page after it's created.</em></div>` : ""}
          ${(t.toolsets || []).length || (t.skills || []).length ? `<div class="section-label">What it works with</div>
            <div class="ag-tags">
              ${(t.toolsets || []).map((x) => `<span class="ag-tag">${ic("wrench", 11)}${esc(x)}</span>`).join("")}
              ${(t.skills || []).map((x) => `<span class="ag-tag">${ic("sparkles", 11)}${esc(x)}</span>`).join("")}
            </div>` : ""}
        </div>
        <div class="mk-col">
          <div class="section-label lg">Before it can work</div>
          ${conns.length || (t.requirements || []).length ? `<div class="mk-setup">
            ${conns.length ? `<div class="mk-connlist">
              ${wired.map((c) => row(c, "Ready to connect", "on")).join("")}
              ${stand.map((c) => row(c, "A folder in its workspace for now", "warn")).join("")}
              ${planned.map((c) => row(c, "Connecting soon", "off")).join("")}
            </div>` : ""}
            ${reqPanel(t, t.hired ? "manage" : "hire")}
            ${planned.length ? `<p class="ag-hint">${planned.length === 1 ? "One account isn't" : planned.length + " of these aren't"}
              wired up yet — the agent is still created, and it records what it's waiting on.</p>` : ""}
          </div>` : `<div class="mk-deliv"><span class="mk-deliv-ico">${ic("check", 13)}</span>
            <span>Nothing to set up — it works with files only.</span></div>`}
          <div class="section-label">Who it is</div>
          <details class="mk-fold">
            <summary>${ic("file", 13)}<b>SOUL.md</b><span class="muted">how it behaves</span></summary>
            <pre class="mk-file">${esc(mkFill(t.soul))}</pre>
          </details>
          ${t.memory ? `<details class="mk-fold">
            <summary>${ic("book", 13)}<b>MEMORY.md</b><span class="muted">what it knows</span></summary>
            <pre class="mk-file">${mkT(t.memory)}</pre>
          </details>` : ""}
        </div>
      </div>`;
  }

  function renderAgents() {
    const view = $("#view");
    if (!S.agTemplates || !S.agConn) {
      Promise.all([S.agTemplates ? null : loadTemplates(), S.agConn ? null : loadAgConn()])
        .then(() => { if (S.tab === "agents") renderAgents(); });
      view.innerHTML = `<div class="ph-sub"><span class="spin"></span> Loading the agent catalogue…</div>`;
      return;
    }
    // An empty catalogue is a load failure, not an empty marketplace — say which.
    if (!S.agTemplates.length) {
      view.innerHTML = `<div class="mk-wrap"><div class="ph-sub" style="padding:30px 0;text-align:center">
        Couldn't load the agent catalogue.
        <button class="btn sm ghost" data-ag-reload style="margin-left:8px">Try again</button></div></div>`;
      return;
    }
    if (S.ag.open) {
      const t = S.agTemplates.find((x) => x.key === S.ag.open);
      if (t) { view.innerHTML = `<div class="mk-wrap">${agProfile(t)}</div>`; return; }
      S.ag.open = null;
    }
    const list = agFiltered();
    const counts = (c) => c === "All" ? S.agTemplates.length
      : S.agTemplates.filter((t) => t.category === c).length;
    view.innerHTML = `<div class="mk-wrap ag-wrap">
      <div class="ag-head">
        <div>
          <h2 class="ag-title">AI Agents Marketplace</h2>
          <p class="ag-lede">Ready-made agents built from real setups people are running.
            Each one gets its own soul, starting memory, keys and accounts.</p>
        </div>
      </div>
      <div class="ag-bar">
        <span class="ag-search">${ic("search", 15)}
          <input id="ag-q" type="search" placeholder="Type and press Enter to search"
            value="${esc(S.ag.typed)}" autocomplete="off">
          ${S.ag.q ? `<button class="ag-clear" data-ag-clear title="Clear">×</button>` : ""}
        </span>
        <span class="ag-sortwrap">
          <select id="ag-sort" class="ag-sort">
            ${Object.entries(AG_SORTS).map(([k, label]) =>
              `<option value="${k}"${S.ag.sort === k ? " selected" : ""}>${esc(label)}</option>`).join("")}
          </select>
        </span>
      </div>
      <div class="ag-count">Agents <i>${list.length}${list.length !== S.agTemplates.length
        ? ` of ${S.agTemplates.length}` : ""}</i></div>
      <div class="mk-bar">
        <span class="mk-chips">${AG_CATS.map((c) => `
          <button class="mk-chip ${S.ag.cat === c ? "on" : ""}" data-ag-cat="${esc(c)}">${esc(c)}<i>${counts(c)}</i></button>`).join("")}</span>
      </div>
      ${S.ag.cat !== "All" && AG_BLURB[S.ag.cat] ? `<div class="mk-catline">${AG_BLURB[S.ag.cat]}</div>` : ""}
      ${list.length ? `<div class="mk-grid">${list.map(agCard).join("")}</div>`
        : `<div class="ph-sub" style="padding:30px 0;text-align:center">
           No agents match${S.ag.q ? ` “${esc(S.ag.q)}”` : ""}${S.ag.cat !== "All" ? ` in ${esc(S.ag.cat)}` : ""}.
           <button class="btn sm ghost" data-ag-reset style="margin-left:8px">Clear filters</button></div>`}
    </div>`;
    const q = $("#ag-q");
    if (q) {
      q.oninput = () => { S.ag.typed = q.value; };
      q.onkeydown = (e) => {
        if (e.key === "Enter") { S.ag.q = q.value; renderAgents(); $("#ag-q")?.focus(); }
        if (e.key === "Escape") { S.ag.typed = ""; S.ag.q = ""; renderAgents(); }
      };
    }
    const so = $("#ag-sort");
    if (so) so.onchange = () => { S.ag.sort = so.value; renderAgents(); };
  }

  // Creating from a template is the same write path as hiring from a preset —
  // create_agent() resolves either catalogue — so this reuses the hire receipt
  // and the post-create account handoff rather than inventing a second flow.
  // Whatever the user typed into the requirement checklist, keyed by variable.
  // Read at the moment of the click so the hire carries the credentials with it
  // and a complete agent can start work the second it exists.
  function reqCollect() {
    const out = {};
    document.querySelectorAll("[data-rq-in]").forEach((el) => {
      const k = el.getAttribute("data-rq-in");
      const v = ((el.value || S.reqDraft[k] || "")).trim();
      if (v) out[k] = v;
    });
    return out;
  }

  // Saving one requirement on an agent that already exists. It writes to that
  // agent's own vault scope, and the reply carries recomputed readiness — so the
  // moment the last gap closes the agent stops being held, with no separate
  // "activate" step for the user to discover.
  async function reqSave(btn) {
    const key = btn.getAttribute("data-rq-save");
    const agent = btn.getAttribute("data-rq-agent");
    const input = document.querySelector(`[data-rq-in="${CSS.escape(key)}"]`);
    // The draft is the fallback, not the DOM: a repaint between typing and
    // clicking Save empties the field but never the draft.
    const value = ((input && input.value) || S.reqDraft[key] || "").trim();
    if (!value) return toast(`Enter a value for ${key} first.`);
    btn.disabled = true;
    try {
      // Context answers are prose about the business, not credentials — they go
      // into the agent's MEMORY.md, which is the file it reads every run.
      if (input && input.getAttribute("data-rq-kind") === "context") {
        const r = await fetch("/local/agent/context", { method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ agent, values: { [key]: value } }) });
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || r.status);
        const rd = d.readiness || {};
        toast(rd.state === "ready" ? `Saved — ${agent} is ready to work.`
          : `Saved — ${rd.required_met}/${rd.required_total} answered.`);
        delete S.reqDraft[key];
        S.agTemplates = null; S.readiness = null; S.agentReq = {};
        await loadTemplates(); renderAgents();
        btn.disabled = false;
        return;
      }
      const r = await fetch("/local/vault", { method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key, scope: agent, value }) });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || r.status);
      const rd = d.readiness;
      toast(rd && !rd.blocked && rd.state === "ready"
        ? `${key} saved — ${agent} is ready to work.`
        : `${key} saved${rd ? ` — ${rd.required_met}/${rd.required_total} done` : ""}.`);
      delete S.reqDraft[key];
      S.agTemplates = null; S.readiness = null; S.vault = null; S.agentReq = {};
      await loadTemplates();
      renderAgents();
    } catch (e) {
      toast(`Couldn't save ${key}: ${e.message}`);
    } finally { btn.disabled = false; }
  }

  // Re-derive state after the user has gone off and set something up elsewhere
  // (installed uvx, connected an account). Nothing is stored by this — readiness
  // is always recomputed from disk — so it is purely a refresh.
  async function reqRecheck(key) {
    try {
      const r = await fetch(`/local/agent/readiness?agent=${encodeURIComponent(key)}`);
      const d = await r.json();
      toast(d.blocked ? `Still needs ${reqNeedPhrase(d) || "setup"}.`
        : `${key} is ready to work.`);
      S.agTemplates = null; S.readiness = null;
      await loadTemplates();
      renderAgents();
    } catch (e) { toast(`Couldn't check ${key}: ${e.message}`); }
  }

  async function agCreate(key) {
    const t = (S.agTemplates || []).find((x) => x.key === key);
    if (!t) return;
    const env = reqCollect();
    toast(`Creating ${t.title}…`);
    try {
      const r = await fetch("/local/agents/create", { method: "POST", body: JSON.stringify({
        role: t.key, name: t.key, env,
        company: ST.identity.company || DEFAULT_COMPANY,
        owner: ST.identity.owner || USER }) });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error === "exists" ? `${t.title} already exists` : (d.error || r.status));
      // The receipt says whether it can actually start, which is the honest
      // thing to report — "created" alone would imply it is working.
      const rd = d.readiness || {};
      if (rd.blocked) {
        toast(`${t.title} created — held until you add ${reqNeedPhrase(rd) || "its setup"}.`);
      } else {
        const waiting = (d.pending_connectors || []).length;
        toast(`${t.title} is ready to work${waiting ? ` — ${waiting} account${waiting === 1 ? "" : "s"} still pending` : ""}.`);
      }
      Object.keys(env).forEach((k) => { delete S.reqDraft[k]; });
      S.agTemplates = null; S.presets = null; S.setup = null; S.readiness = null;
      await refresh(false);
      await loadTemplates();
      renderAgents();
      openAgentSetup(d.name, t.title, t.icon, t.key);
    } catch (e) {
      toast(`Couldn't create ${t.title}: ${e.message}`);
    }
  }

  // ── Post-hire connector onboarding (design experiment) ─────────────────
  // Four presentations of the same real job: get the accounts a freshly-hired
  // agent needs actually connected. Switchable so they can be compared on the
  // same agent with the same data. S.ob holds only presentation state — every
  // action writes through to the agent's real .env.
  S.ob = null;
  S.obVariant = +(ST.ui.obVariant || 1);
  // Design experiment chrome — opt in with localStorage.ob_experiment = "1"
  // or the #onboard/<agent>/<n> deep link. Off for normal hiring.
  S.obExperiment = !!ST.ui.obExperiment;
  // Per-agent setup readiness, cached so the agent page can show the inline
  // panel without refetching on every repaint.
  S.obSetup = {};
  S.obPanelOpen = null;

  // ── Memory ───────────────────────────────────────────────────────────
  // Built-in hermes memory is markdown on disk: one global pair the machine
  // shares plus one file per agent. Read and written through /local/memory,
  // so what's on screen is the same bytes the agent actually loads.
  const memKey = (scope, which) => `${scope}:${which || "memory"}`;
  // One editor, used for both the machine-wide files and an agent's own.

  async function openAgentSetup(agent, title, icon, role) {
    if (!S.presets) await loadPresets();
    const pr = (S.presets || []).find((x) => x.key === (role || agent));
    S.ob = { agent, role: role || agent, title: title || cap(agent), icon: icon || "🧑‍💼",
             data: null, step: 0, open: null, collapsed: false, busy: false,
             duty: pr && pr.suggested_duty, dutyDone: false };
    paintOb();
    try { S.ob.data = await window.OBCommon.load(agent); }
    catch (e) { toast("Couldn't load setup: " + e.message); S.ob = null; }
    paintOb();
  }
  function obClose() {
    const ob = S.ob;
    S.ob = null; paintOb();
    // The handoff: if the agent still isn't fully set up, land on its page so
    // the inline panel picks up exactly where the modal left off.
    if (ob && ob.data && !ob.data.done) { S.obSetup[ob.agent] = ob.data; openAgent(ob.agent, 3); }
  }
  async function obReload() {
    if (!S.ob) return;
    S.ob.data = await window.OBCommon.load(S.ob.agent);
    S.setup = null; // connector state changed — make Configure re-derive
    paintOb();
  }

  // Second half of the hybrid: once the modal is dismissed, this panel stays on
  // the agent's own page until every account is actually connected. Returns ""
  // when the agent is fully set up, so a ready agent shows no nagging chrome.
  function agentSetupPanel(name) {
    const d = S.obSetup[name];
    if (d === undefined) {
      if (!S.obSetup["_loading_" + name]) {
        S.obSetup["_loading_" + name] = true;
        window.OBCommon.load(name)
          .then((r) => { S.obSetup[name] = r; })
          .catch(() => { S.obSetup[name] = null; })
          .finally(() => { delete S.obSetup["_loading_" + name];
            if (S.agentPage === name) render(); });
      }
      return "";
    }
    if (!d || d.done || !d.total) return "";
    const v = (window.OBVariants || {})[3];
    if (!v) return "";
    const pr = (S.presets || []).find((x) => x.key === name);
    const hasDuty = (S.cron || []).some((j) => j._profile === name);
    return `<div class="ob-host ob-inline" data-ob-agent="${esc(name)}" data-ob-role="${esc(pr ? pr.key : name)}"><div class="ob-stage">${
      v.render({ data: d, title: pr ? pr.title : cap(name), icon: pr ? pr.icon : "\u{1F9D1}\u200D\u{1F4BC}",
                 open: S.obPanelOpen, duty: pr && pr.suggested_duty, dutyDone: hasDuty })}</div></div>`;
  }

  // The flow lives *inside* the artifact, never over the whole page: modal and
  // tray mount into the app window; inline mounts into the view itself so it
  // sits in the page flow like a real banner rather than floating over it.
  function paintOb() {
    const old = $("#ob-host"); if (old) old.remove();
    if (!S.ob) return;
    const v = (window.OBVariants || {})[S.obVariant];
    if (!v) return;
    const inner = S.ob.data ? v.render({ ...S.ob, data: S.ob.data })
      : `<div class="ob-loading"><span class="spin"></span> Checking what ${esc(S.ob.title)} needs…</div>`;
    const host = document.createElement("div");
    host.id = "ob-host";
    host.className = `ob-host ob-${v.chrome}`;
    host.innerHTML = `${v.chrome === "modal" ? `<div class="ob-scrim" data-ob-close></div>` : ""}
      <div class="ob-stage">${inner}</div>${obSwitcher(v)}`;
    const view = $("#view");
    if (v.chrome === "inline" && view) view.insertBefore(host, view.firstChild);
    else ($("#appwin") || document.body).appendChild(host);
  }
  // Experiment-only chrome: flip between the four designs on the same live agent.
  function obSwitcher(v) {
    if (!S.obExperiment) return "";
    return `<div class="ob-switch">
      <span>Design</span>
      ${[1, 2, 3, 4].map((n) => `<button class="${n === S.obVariant ? "on" : ""}" data-ob-variant="${n}">${n}</button>`).join("")}
      <em><b>${esc(v.name)}</b> — ${esc(v.blurb)}</em>
    </div>`;
  }

  // One handler for all four: they emit the same data-ob-* verbs.
  async function obAction(t) {
    const ob = S.ob;
    if (t.hasAttribute("data-ob-variant")) {
      S.obVariant = +t.dataset.obVariant;
      Store.set("ui", { obVariant: S.obVariant });
      if (ob) { ob.step = 0; ob.open = null; ob.collapsed = false; }
      return paintOb();
    }
    const panel = t.closest("[data-ob-agent]");
    if (panel) return obPanelAction(t, panel.dataset.obAgent, panel);
    if (!ob) return;
    const stage = document.querySelector("#ob-host .ob-stage");
    if (t.hasAttribute("data-ob-close")) return obClose();
    if (t.hasAttribute("data-ob-collapse")) { ob.collapsed = t.dataset.obCollapse === "1"; return paintOb(); }
    if (t.hasAttribute("data-ob-step")) { ob.step = Math.max(0, ob.step + +t.dataset.obStep); return paintOb(); }
    if (t.hasAttribute("data-ob-expand")) {
      ob.open = ob.open === t.dataset.obExpand ? null : t.dataset.obExpand;
      paintOb();
      const f = document.querySelector(`[data-ob-form="${ob.open}"] input`); if (f) f.focus();
      return;
    }
    if (t.hasAttribute("data-ob-cancel")) { ob.open = null; return paintOb(); }
    if (t.hasAttribute("data-ob-duty")) { return setupDuty(ob.agent, ob.role, t); }
    if (t.hasAttribute("data-ob-done")) { obClose(); return setTab("tasks"); }
    if (t.hasAttribute("data-ob-adopt")) {
      if (ob.busy) return;
      ob.busy = true; t.disabled = true; t.textContent = "Connecting…";
      try {
        await window.OBCommon.adopt(ob.agent, t.dataset.obAdopt, t.dataset.obFrom);
        toast(`${cap(t.dataset.obAdopt)} connected from ${t.dataset.obFrom} ✓`);
        ob.open = null; await obReload(); obClamp();
      } catch (e) { toast("Couldn't connect: " + e.message); paintOb(); }
      finally { ob.busy = false; }
      return;
    }
    if (t.hasAttribute("data-ob-save")) {
      const form = stage && stage.querySelector(`[data-ob-form="${t.dataset.obSave}"]`);
      if (!form || ob.busy) return;
      ob.busy = true; t.disabled = true; t.textContent = "Saving…";
      try {
        await window.OBCommon.submit(ob.agent, t.dataset.obSave, form);
        toast(`${connMeta(t.dataset.obSave).label} connected ✓`);
        ob.open = null; await obReload(); obClamp();
      } catch (e) { toast(e.message); paintOb(); }
      finally { ob.busy = false; }
      return;
    }
  }
  // Creating the schedule is always an explicit click: it commits the agent to
  // real recurring work (and real model spend), so it never happens on hire.
  async function setupDuty(agent, role, btn) {
    if (btn) { btn.disabled = true; btn.textContent = "Scheduling…"; }
    try {
      const r = await fetch("/local/agents/duty", { method: "POST",
        body: JSON.stringify({ agent, role }) });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || r.status);
      toast(d.confident ? `Scheduled — ${humanCronExpr(d.schedule)}`
        : `Scheduled for ${humanCronExpr(d.schedule)} (couldn't read the exact time — edit it on the agent)`);
      if (S.ob && S.ob.agent === agent) S.ob.dutyDone = true;
      await refresh(false);
      paintOb(); render();
    } catch (e) { toast("Couldn't schedule: " + e.message); paintOb(); render(); }
  }
  // Minimal reader for the five-field expressions we generate here.
  function humanCronExpr(x) {
    const [mi, h, dom, , dow] = String(x || "").split(" ");
    const t = `${((+h % 12) || 12)}:${String(+mi).padStart(2, "0")}${+h < 12 ? "am" : "pm"}`;
    if (dom && dom !== "*") return `the ${dom}${dom === "1" ? "st" : ""} of each month at ${t}`;
    if (dow === "1-5") return `weekdays at ${t}`;
    if (dow && dow !== "*") {
      const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
      return `${dow.split(",").map((d) => names[+d]).join(", ")} at ${t}`;
    }
    return `every day at ${t}`;
  }

  // Same verbs as the modal, but scoped to one agent's page panel.
  async function obPanelAction(t, agent, root) {
    const reload = async () => {
      S.obSetup[agent] = await window.OBCommon.load(agent);
      S.setup = null; render();
    };
    if (t.hasAttribute("data-ob-expand")) {
      S.obPanelOpen = S.obPanelOpen === t.dataset.obExpand ? null : t.dataset.obExpand;
      render();
      const f = document.querySelector(`[data-ob-agent] [data-ob-form="${S.obPanelOpen}"] input`);
      if (f) f.focus();
      return;
    }
    if (t.hasAttribute("data-ob-duty")) {
      return setupDuty(agent, (root.dataset.obRole || agent), t); }
    if (t.hasAttribute("data-ob-cancel")) { S.obPanelOpen = null; return render(); }
    if (t.hasAttribute("data-ob-adopt")) {
      t.disabled = true; t.textContent = "Connecting…";
      try {
        await window.OBCommon.adopt(agent, t.dataset.obAdopt, t.dataset.obFrom);
        toast(`${connMeta(t.dataset.obAdopt).label} connected from ${t.dataset.obFrom} ✓`);
        S.obPanelOpen = null; await reload();
      } catch (e) { toast("Couldn't connect: " + e.message); render(); }
      return;
    }
    if (t.hasAttribute("data-ob-save")) {
      const form = root.querySelector(`[data-ob-form="${t.dataset.obSave}"]`);
      if (!form) return;
      t.disabled = true; t.textContent = "Saving…";
      try {
        await window.OBCommon.submit(agent, t.dataset.obSave, form);
        toast(`${connMeta(t.dataset.obSave).label} connected ✓`);
        S.obPanelOpen = null; await reload();
      } catch (e) { toast(e.message); render(); }
      return;
    }
  }

  // The stepper is the only variant with a cursor; keep it inside the list once
  // resolving an account shortens it.
  function obClamp() {
    const ob = S.ob; if (!ob || !ob.data || S.obVariant !== 2) return;
    const todo = ob.data.connectors.filter((c) => !c.ready && !c.no_creds_needed);
    ob.step = Math.min(ob.step, todo.length);
    paintOb();
  }

  // Experiment handle: lets the flow be opened on any agent for review without
  // hiring again (also what #onboard/<agent>/<1-4> drives).
  window.Foreman = Object.assign(window.Foreman || {}, {
    onboard: async (a, t, i, role) => { if (!S.presets) await loadPresets(); return openAgentSetup(a, t, i, role); },
    setVariant: (n) => { S.obVariant = n; Store.set("ui", { obVariant: n }); paintOb(); },
  });

  // Real, current setup steps per connector/gateway — shown when the user
  // clicks Connect. This build is status-only: it tells the truth about what
  // to do, and the card flips to Connected when the real state changes.
  const CONNECT_STEPS = {
    gmail: { t: "Connect Gmail", s: [
      "Open <b>myaccount.google.com/apppasswords</b> and create an app password for “Foreman”.",
      "Add <code>GMAIL_ADDRESS=you@gmail.com</code> and <code>GMAIL_APP_PASSWORD=…</code> to the agent's <code>~/.computer/profiles/&lt;agent&gt;/.env</code>.",
      "The Gmail connector picks the credentials up on its next run — the card here flips to Connected." ] },
    drive: { t: "Connect Google Drive", s: [
      "Today Drive is served from the agent's workspace folder — drop files in <code>~/.computer/profiles/&lt;agent&gt;/workspace</code> and the agent can read them.",
      "Full Google Drive OAuth arrives with the cloud version — one click, no keys." ] },
    sheets: { t: "Connect Google Sheets", s: [
      "Create a Google Cloud <b>service account</b> and download its JSON key.",
      "Share the spreadsheets with the service account's email.",
      "Add <code>GOOGLE_SERVICE_ACCOUNT_JSON=/path/to/key.json</code> to the agent's <code>.env</code>." ] },
    slack: { t: "Connect Slack", s: [
      "Create an app at <b>api.slack.com/apps</b> → OAuth & Permissions.",
      "Add bot scopes (<code>channels:history</code>, <code>chat:write</code>) and install to your workspace.",
      "Put the <code>xoxb-…</code> token as <code>SLACK_BOT_TOKEN</code> in the agent's <code>.env</code>." ] },
  };
  const GATEWAY_STEPS = {
    slack: { t: "Reach your employee on Slack", s: [
      "Create a Slack app with <b>Socket Mode</b> on.",
      "Add <code>SLACK_BOT_TOKEN</code> (xoxb-…) and <code>SLACK_APP_TOKEN</code> (xapp-…) to <code>~/.computer/.env</code>.",
      "Restart the gateway — the card flips to Set up." ] },
    telegram: { t: "Reach your employee on Telegram", s: [
      "Message <b>@BotFather</b> on Telegram → <code>/newbot</code> → copy the token.",
      "Add <code>TELEGRAM_BOT_TOKEN=…</code> to <code>~/.computer/.env</code>.",
      "Restart the gateway and say hi to your bot." ] },
    whatsapp: { t: "Reach your employee on WhatsApp", s: [
      "Set <code>WHATSAPP_ENABLED=true</code> in <code>~/.computer/.env</code>.",
      "Run the pairing flow once (<code>computer gateway</code> prints a QR code to scan).",
      "Restart the gateway — done." ] },
  };
  function openSteps(def, key) {
    if (!def) return;
    drawerShow(`
      <div class="dw-head"><div><div class="who">${esc(def.t)}</div><div class="role">About 2 minutes</div></div>
        <button class="dw-close" data-dw-close style="margin-left:auto">×</button></div>
      <div class="dw-body"><ol class="cfg-steps">${def.s.map((x) => `<li>${x}</li>`).join("")}</ol>
        <div class="ph-sub">This screen reads real state — once the keys are in place, the card turns green on its own.</div></div>
      <div class="dw-foot"><button class="btn sm ghost" data-dw-close style="margin-left:auto">Close</button></div>`);
  }

  // ============================================================ SKILLS STORE
  // The real hermes skill catalog (GET /api/skills?profile=X), aggregated
  // across every agent so mixed state is visible. Bulk toggles hit all agents;
  // the per-agent picker targets one. Legacy note: this used to enable for
  // every agent at once (looped across all real profiles), and the displayed
  // state is read from whichever agent has the kit, since after a toggle
  // they're kept in sync going forward.
  const CAT_ICON = { apple: "🍎", "autonomous-ai-agents": "🕹️", creative: "🎨", email: "✉️", github: "🐙",
    media: "🎬", mlops: "🤖", "note-taking": "📝", productivity: "⚡", research: "🔍",
    "smart-home": "🏠", "social-media": "📣", "software-development": "💻" };
  S.skills = null;
  S.skillOpen = null;
  // Skills are per-profile in hermes. Reading one agent and calling it "the
  // team's skills" hides mixed state, so load every agent and aggregate: each
  // skill knows exactly which agents have it on and which have it off.
  async function loadSkills() {
    const agents = team().map((t) => t.name);
    const per = await Promise.all(agents.map((a) =>
      api(`/skills?profile=${encodeURIComponent(a)}`).then((l) => [a, l]).catch(() => [a, null])));
    const meta = new Map();
    const reachable = [], unissued = [];
    for (const [a, list] of per) {
      if (!Array.isArray(list)) continue;
      reachable.push(a);
      if (!list.length) { unissued.push(a); continue; }
      for (const sk of list) {
        let m = meta.get(sk.name);
        if (!m) { m = { name: sk.name, description: sk.description, category: sk.category, usage: 0, on: [], off: [] }; meta.set(sk.name, m); }
        if (!m.description && sk.description) m.description = sk.description;
        m.usage += sk.usage || 0;
        (sk.enabled ? m.on : m.off).push(a);
      }
    }
    S.skills = { list: [...meta.values()].sort((a, b) => a.name.localeCompare(b.name)),
                 agents: reachable, unissued };
  }
  function renderSkills() {
    // toggleSkill() always ends with renderSkills(). Once the Skills surface
    // lives inside Configure that call must not blow away the Configure view,
    // so when we are not the mounted page we just repaint the embedded rails.
    if (S.tab !== "skills") { paintSkillRails(); return; }
    const agents = team().map((t) => t.name);
    if (!agents.length) { view.innerHTML = `<div class="empty" style="margin-top:40px">Hire your first employee to browse skills.</div>`; return; }
    if (!S.skills) { view.innerHTML = `<div class="empty" style="margin-top:40px"><span class="spin"></span> Reading every agent's skill shelf…</div>`; loadSkills().then(renderSkills); return; }
    const { list, unissued } = S.skills;
    const total = S.skills.agents.length;
    if (!list.length) {
      view.innerHTML = `<div class="empty" style="margin-top:30px">Your team hasn't been issued the skill kit yet.<br>
        <button class="btn primary" style="margin-top:14px" data-skill-seed-all>Issue the starter kit to your whole team</button></div>`;
      return;
    }
    const q = (S.skillQ || "").toLowerCase();
    const filtered = list.filter((s) => !q || (s.name + " " + (s.description || "") + " " + (s.category || "")).toLowerCase().includes(q));
    const cats = {};
    filtered.forEach((s) => (cats[s.category || "other"] = cats[s.category || "other"] || []).push(s));
    const partial = list.filter((s) => s.on.length && s.off.length).length;

    view.innerHTML = `
      <div class="sk-head card">
        <div><b>Skills</b><div class="ph-sub">${list.length} skills · ${total} agents${partial ? ` · <span class="sk-part-n">${partial} on for only some</span>` : ""}</div></div>
        <input class="sk-q" placeholder="Search skills…" value="${esc(S.skillQ || "")}" data-skill-q>
      </div>
      ${unissued && unissued.length ? `<div class="sk-warn card">
        <b>${unissued.length} agent${unissued.length === 1 ? " has" : "s have"} no skills yet</b>
        <span>${esc(unissued.map(cap).join(", "))}</span>
        <button class="btn sm primary" data-skill-seed-all>Issue the starter kit</button></div>` : ""}
      ${Object.entries(cats).sort().map(([c, arr]) => `
        <div class="section-label sk-sec">${ic(LU_FOR_CAT[c] || "sparkles", 14)} ${esc(c.replace(/-/g, " "))} <span class="muted">${arr.length}</span></div>
        <div class="sk-list">${arr.map((s) => skillRow(s)).join("")}</div>`).join("") ||
        `<div class="empty">Nothing matches “${esc(S.skillQ)}”.</div>`}`;
    const qi = view.querySelector("[data-skill-q]");
    if (qi) { qi.addEventListener("input", () => { S.skillQ = qi.value; clearTimeout(S._skT); S._skT = setTimeout(() => { const p = qi.selectionStart; renderSkills(); const nq = view.querySelector("[data-skill-q]"); if (nq) { nq.focus(); nq.setSelectionRange(p, p); } }, 250); }); }
  }
  // Toggle one agent (agent given) or the whole team. Either way the result is
  // re-read from the BE, so the grid can never drift from what's on disk.
  async function toggleSkill(name, enabled, agent) {
    const targets = agent ? [agent] : (S.skills ? S.skills.agents : team().map((t) => t.name));
    const results = await Promise.all(targets.map((a) =>
      api(`/skills/toggle`, { method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, enabled: !!enabled, profile: a }) })
        .then(() => true).catch(() => false)));
    const okCount = results.filter(Boolean).length;
    const pretty = name.replace(/-/g, " ");
    if (!okCount) { toast(`Couldn't change “${pretty}”`); return; }
    if (agent) toast(`${cap(agent)} ${enabled ? "learned" : "unlearned"} “${pretty}”`);
    else if (okCount === targets.length) toast(enabled ? `Whole team learned “${pretty}”` : `Turned off for the whole team`);
    else toast(`${enabled ? "Enabled" : "Disabled"} on ${okCount} of ${targets.length} agents`);
    await loadSkills();
    renderSkills();
  }

  // ============================================================ PLAYBOOKS
  // One-click multi-agent DAG templates. Running one creates REAL kanban
  // tasks with real dependency links via the harness API — the dispatcher
  // picks them up like any other job.
  const PLAYBOOKS = [
    { key: "market-brief", icon: "📊", title: "Market brief", time: "~12 min",
      desc: "Researcher scouts competitors while Support reads the inbox; Social and Support build on it; Ops assembles the brief.",
      steps: [
        { k: "scout", assignee: "researcher", max: 1500, title: "Scout the competitor landscape",
          body: "Research the latest publicly announced features and launches from our main competitors (last ~60 days). For each: what shipped, why it matters, one line on how we compare. Write market-scout.md and attach it." },
        { k: "inbox", assignee: "support", max: 600, title: "Pull signals from the support inbox",
          body: "Use your gmail connector READ-ONLY (list_messages, read_message — do NOT send) to scan the 5 newest inbox emails. Write inbox-signals.md with themes worth feeding into the brief, and attach it." },
        { k: "thread", assignee: "social", parents: ["scout"], max: 420, title: "Draft the counter-punch thread",
          body: "Using the researcher's market-scout.md from your task context, draft a 5-tweet thread positioning us against those moves. Punchy, concrete. Save thread.md and attach it." },
        { k: "faq", assignee: "support", parents: ["scout"], max: 420, title: "Write the 'how do we compare' FAQ",
          body: "Using the market scout in your task context, write one crisp customer-facing FAQ answer to 'How do we compare?'. Honest and specific. Save compare-faq.md and attach it." },
        { k: "brief", assignee: "ops", parents: ["inbox", "thread", "faq"], max: 420, title: "Assemble the market brief",
          body: "Combine the inbox signals, thread draft and FAQ from your task context into market-brief.md: 1) market TL;DR 2) customer pulse 3) content ready to ship 4) one recommendation. Attach it." },
      ] },
    { key: "launch-kit", icon: "🚀", title: "Launch a feature", time: "~6 min",
      desc: "Writer and Social draft in parallel, Editor reviews both, Ops packs the launch kit.",
      steps: [
        { k: "ann", assignee: "writer", max: 420, title: "Draft the launch announcement",
          body: "We're launching a one-click AI video upscaler (SD to 4K, keeps faces sharp). Write a 200-word launch announcement — clear, concrete, no hype words. Save announcement.md and attach it. No web research." },
        { k: "heads", assignee: "social", max: 420, title: "Write 5 headline options",
          body: "Same launch: a one-click AI video upscaler (SD to 4K). Write 5 punchy headline options in headlines.md and attach it. No web research, be quick." },
        { k: "review", assignee: "editor", parents: ["ann", "heads"], max: 420, title: "Review and polish both drafts",
          body: "Review the announcement and headlines in your task context. Fix, don't just flag: produce polished.md with your improved announcement, the single best headline, a ship/hold verdict and one line why. Attach it." },
        { k: "kit", assignee: "ops", parents: ["review"], max: 420, title: "Pack the launch kit",
          body: "Turn the editor's polished.md from your task context into launch-kit.md: final headline, final announcement, a 3-step publish checklist. Attach it." },
      ] },
    { key: "teardown", icon: "🔬", title: "Competitor teardown", time: "~12 min",
      desc: "Researcher digs deep, Analyst crunches pricing while Writer builds the narrative, Ops ships the teardown.",
      steps: [
        { k: "dig", assignee: "researcher", max: 1800, title: "Deep-dive one competitor",
          body: "Pick our most dangerous competitor in AI video generation and deep-dive: product surface, recent launches, pricing pages, positioning. Facts only, cite what you saw. Write deep-dive.md and attach it." },
        { k: "nums", assignee: "analyst", parents: ["dig"], max: 900, title: "Crunch their pricing",
          body: "From the deep-dive in your task context, extract every price point into a comparison: their tiers vs a typical $10-30/mo creator budget. Numbers first, takeaway after, gaps labeled. Write pricing.md and attach it." },
        { k: "story", assignee: "writer", parents: ["dig"], max: 420, title: "Write the narrative",
          body: "From the deep-dive in your task context, write the story of where this competitor is heading in ~250 words — their bet, their blind spot. Write narrative.md and attach it." },
        { k: "ship", assignee: "ops", parents: ["nums", "story"], max: 420, title: "Assemble the teardown",
          body: "Combine pricing.md and narrative.md from your task context into teardown.md: their bet, their numbers, their blind spot, our move. Attach it." },
      ] },
    { key: "quick-pager", icon: "⚡", title: "Quick one-pager", time: "~3 min",
      desc: "The fast demo: two agents draft in parallel, Ops joins them into a one-pager.",
      steps: [
        { k: "h", assignee: "social", max: 300, title: "Write 3 headline options",
          body: "Product: an AI image upscaler that keeps text readable. Write 3 punchy headlines in headlines.md and attach it. No web research, be fast." },
        { k: "f", assignee: "support", max: 300, title: "Draft 3 FAQ answers",
          body: "Same product: an AI image upscaler that keeps text readable. Write 3 short customer FAQ Q&As in faq.md and attach it. No web research, no connectors, be fast." },
        { k: "p", assignee: "ops", parents: ["h", "f"], max: 300, title: "Assemble the one-pager",
          body: "Pick the strongest headline from your task context and combine with the FAQ into onepager.md: headline, one-paragraph pitch, the FAQs. Attach it. Be quick." },
      ] },
  ];
  function playbookFlow(pb) {
    // Mini topo preview: group steps by depth, join with arrows.
    const depth = {}; const d = (s) => depth[s.k] ??= s.parents ? Math.max(...s.parents.map((p) => d(pb.steps.find((x) => x.k === p)))) + 1 : 0;
    pb.steps.forEach(d);
    const waves = []; pb.steps.forEach((s) => (waves[depth[s.k]] ||= []).push(s));
    return waves.map((w) => `<span class="pb-wave">${w.map((s) => `<span class="pb-step">${mascot(s.assignee, 15)}${cap(s.assignee)}</span>`).join("")}</span>`).join(`<span class="pb-arr">→</span>`);
  }
  function openPlaybooks() {
    drawerShow(`
      <div class="dw-head"><div><div class="who">Playbooks</div><div class="role">Proven multi-agent flows — one click, real job on the board</div></div>
        <button class="dw-close" data-dw-close style="margin-left:auto">×</button></div>
      <div class="dw-body">
        ${PLAYBOOKS.map((pb) => `
          <div class="pb-card">
            <div class="pb-top"><span class="pb-ico">${pb.icon}</span>
              <div class="pb-t"><b>${esc(pb.title)}</b><span>${pb.steps.length} steps · ${pb.steps.filter((s) => !s.parents).length} start in parallel · ${pb.time}</span></div>
              <button class="btn primary sm" data-run-playbook="${pb.key}">▶ Run</button></div>
            <div class="pb-desc">${esc(pb.desc)}</div>
            <div class="pb-flow">${playbookFlow(pb)}</div>
          </div>`).join("")}
      </div>
      <div class="dw-foot"><button class="btn sm ghost" data-dw-close style="margin-left:auto">Close</button></div>`);
  }
  async function runPlaybook(key, btn) {
    const pb = PLAYBOOKS.find((p) => p.key === key); if (!pb) return;
    if (btn) { btn.disabled = true; btn.innerHTML = `<span class="spin"></span> Starting…`; }
    const ids = {};
    try {
      for (const s of pb.steps) { // topo order as authored; parents already created
        const d = await api("/plugins/kanban/tasks", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: s.title, body: s.body, assignee: s.assignee,
            parents: (s.parents || []).map((p) => ids[p]), max_runtime_seconds: s.max }) });
        ids[s.k] = (d.task || d).id;
      }
      drawerClose(); toast(`“${pb.title}” is on the board — ${pb.steps.length} steps queued`);
      setTab("tasks"); await refresh(false);
    } catch (e) {
      toast("Couldn't start playbook: " + (e.status || e.message));
      if (btn) { btn.disabled = false; btn.textContent = "▶ Run"; }
    }
  }

  // ============================================================ ONBOARDING
  // First-run wizard: questions → account prompts → REAL agent creation.
  const ROLE_CARDS = {
    researcher: { icon: "🔍", desc: "Watches your market — competitors, launches, pricing." },
    support:    { icon: "💬", desc: "Triage customer questions, drafts replies for your yes." },
    social:     { icon: "📣", desc: "Turns updates into posts and threads — always drafts." },
    ops:        { icon: "📋", desc: "Assembles briefs and reports from the team's work." },
    writer:     { icon: "✍️", desc: "Long-form drafts: announcements, posts, docs." },
    analyst:    { icon: "📈", desc: "Turns numbers and pricing into digestible findings." },
    editor:     { icon: "🪄", desc: "Reviews and polishes drafts — the quality gate." },
  };
  // Mirror the in-flight wizard into the store on every change, so closing the
  // tab mid-setup loses nothing.
  function obPersist() {
    if (!S.onb) return;
    Store.set("identity", { owner: S.onb.owner || "", company: S.onb.company || "" });
    Store.set("onboarding", { step: S.onb.step || 0, work: S.onb.work || "", roles: (S.onb.roles || []).slice() });
  }

  function maybeOnboard() {
    if (ST.onboarding.done) return;
    if (team().length) { Store.set("onboarding", { done: true }); return; } // existing install
    openOnboarding();
  }
  // What-they-do → which agents we recommend. The roles step preselects these.
  const WORK_OPTS = [
    { k: "founder",   icon: "🚀", label: "Founder — running a product",  rec: ["researcher", "support", "ops"] },
    { k: "marketing", icon: "📣", label: "Marketing & content",          rec: ["social", "researcher"] },
    { k: "sales",     icon: "💬", label: "Sales & customer support",     rec: ["support", "ops"] },
    { k: "eng",       icon: "💻", label: "Engineering — building things", rec: ["researcher", "ops"] },
    { k: "opsadmin",  icon: "📋", label: "Operations & admin",           rec: ["ops", "researcher"] },
  ];
  const workRec = () => (WORK_OPTS.find((w) => w.k === S.onb.work) || {}).rec || [];
  function openOnboarding() {
    // Resume, don't restart: everything the user already told us is persisted.
    S.onb = { step: ST.onboarding.step || 0, owner: ST.identity.owner || "",
              company: ST.identity.company || "", work: ST.onboarding.work || "",
              roles: (ST.onboarding.roles || []).slice() };
    paintOnboarding();
  }
  function paintOnboarding() {
    let ov = $("#onb"); if (!ov) { ov = document.createElement("div"); ov.id = "onb"; document.body.appendChild(ov); }
    const o = S.onb; if (!o) { ov.remove(); return; }
    const su = S.setup;
    const LAST = 4;
    const dots = [0, 1, 2, 3, 4].map((i) => `<i class="${i === o.step ? "on" : i < o.step ? "done" : ""}"></i>`).join("");
    let body = "";
    if (o.step === 0) body = `
      <div class="onb-big">👋</div>
      <h2>Meet Foreman</h2>
      <p>A small team of agents that works on your computer — researching, drafting and reporting while you do the real job. A few questions and it's yours.</p>
      <label class="onb-l">Your name<input data-onb="owner" value="${esc(o.owner)}" placeholder="Hamza"></label>
      <label class="onb-l">Company or product<input data-onb="company" value="${esc(o.company)}" placeholder="ImagineArt (imagine.art)"></label>`;
    else if (o.step === 1) body = `
      <h2>What do you do${o.owner ? ", " + esc(o.owner) : ""}?</h2>
      <p>This shapes which teammates we suggest — you'll pick the final team next.</p>
      <div class="onb-works">${WORK_OPTS.map((w) => `
        <button class="onb-work ${o.work === w.k ? "sel" : ""}" data-onb-work="${w.k}">
          <span class="onb-role-i">${w.icon}</span><b>${w.label}</b>
          <i class="onb-check">${o.work === w.k ? "✓" : ""}</i></button>`).join("")}</div>`;
    else if (o.step === 2) {
      const rec = workRec();
      const ordered = [...Object.keys(ROLE_CARDS)].sort((a, b) => (rec.indexOf(a) + 1 || 99) - (rec.indexOf(b) + 1 || 99));
      body = `
      <h2>${rec.length ? "Here's the team we'd hire for you" : "What should it take off your plate?"}</h2>
      <p>${rec.length ? `Based on what you do, we've picked ${rec.length} teammates — adjust freely.` : "Pick the teammates you want on day one."} Each is a real agent with its own memory and duties. You can hire more later.</p>
      <div class="onb-roles">${ordered.map((r) => { const c = ROLE_CARDS[r]; return `
        <button class="onb-role ${o.roles.includes(r) ? "sel" : ""}" data-onb-role="${r}">
          ${rec.includes(r) ? `<span class="onb-rec">Recommended</span>` : ""}
          <span class="onb-role-i">${c.icon}</span><b>${cap(r)}</b><span>${c.desc}</span>
          <i class="onb-check">${o.roles.includes(r) ? "✓" : ""}</i></button>`; }).join("")}</div>`;
    }
    else if (o.step === 3) body = `
      <h2>Connect your accounts</h2>
      <p>Your team works with what you give it access to. Connect what you can now — everything stays skippable and lives in the Configure tab later.</p>
      <div class="onb-conns">${Object.entries((su && su.connectors) || {}).map(([k, c]) => {
        const m = CONN_META2[k] || {};
        return `<div class="cfg-card ${c.status}">
          <span class="cfg-ico plate">${brandMark(k, 18)}</span>
          <div class="cfg-t"><b>${esc(c.label)}</b><span>${c.status === "connected" ? `Connected on ${c.agents.map(cap).join(", ")}` : (m.hint || "")}</span></div>
          ${c.status === "connected" ? `<span class="cfg-ok">✓</span>` : `<button class="btn sm cfg-btn" data-cfg-connect="${k}">Connect</button>`}
        </div>`; }).join("") || `<div class="ph-sub"><span class="spin"></span> Checking what's already connected…</div>`}</div>`;
    else body = `
      <h2>Build ${o.owner ? esc(o.owner) + "'s" : "your"} team</h2>
      <p>This creates ${o.roles.length} real agent${o.roles.length === 1 ? "" : "s"} on this computer — each with its own persona, memory and model.</p>
      <div class="onb-sum">${o.roles.map((r) => `<div class="onb-sum-r" data-onb-sum="${r}"><span>${ROLE_CARDS[r].icon}</span><b>${cap(r)}</b><em class="muted">waiting</em></div>`).join("")}</div>`;
    ov.innerHTML = `<div class="onb-card">
      <div class="onb-dots">${dots}</div>
      ${body}
      <div class="onb-foot">
        ${o.step > 0 && !o._building ? `<button class="btn sm ghost" data-onb-nav="-1">‹ Back</button>` : "<span></span>"}
        ${o.step < 4 ? `<button class="btn primary" data-onb-nav="1" ${o.step === 2 && !o.roles.length ? "disabled" : ""}>${o.step === 3 ? "I'll finish accounts later ›" : "Continue ›"}</button>`
          : o._building ? `<button class="btn primary" disabled><span class="spin"></span> Hiring…</button>`
          : `<button class="btn primary" data-onb-build>Build my team</button>`}
        ${o.step < 4 && !o._building ? `<button class="btn sm ghost" data-onb-skip style="position:absolute;top:14px;right:16px">Skip</button>` : ""}
      </div></div>`;
    ov.querySelectorAll("[data-onb]").forEach((i) => i.addEventListener("input", () => { S.onb[i.dataset.onb] = i.value; obPersist(); }));
  }
  // One-off hire from the Configure tab (reuses the onboarding answers).
  async function hireRole(role) {
    toast(`Hiring ${cap(role)}…`);
    try {
      const res = await fetch("/local/agents/create", { method: "POST", body: JSON.stringify({
        role, name: role,
        company: ST.identity.company || DEFAULT_COMPANY,
        owner: ST.identity.owner || USER }) });
      const d = await res.json();
      if (!res.ok) return toast(d.error === "exists" ? `${cap(role)} is already on the team` : "Couldn't hire: " + (d.error || res.status));
      S.setup = null; S.presets = null; await refresh(false);
      if (S.tab === "hire") { await loadPresets(); renderHire(); } else renderConfigure();
      toast(`${cap(role)} joined the team ✓`);
      // Hiring is only half the job — the agent still needs its accounts.
      const pr = (S.presets || []).find((x) => x.key === role);
      openAgentSetup(d.name || role, pr ? pr.title : cap(role), pr ? pr.icon : "🧑‍💼", role);
    } catch (e) { toast("Couldn't hire: " + e.message); }
  }
  async function onbBuild() {
    const o = S.onb; o._building = true; paintOnboarding();
    Store.set("identity", { company: o.company || "", owner: o.owner || "" });
    const mark = (r, txt, cls) => { const el = document.querySelector(`[data-onb-sum="${r}"] em`); if (el) { el.textContent = txt; el.className = cls || "muted"; } };
    for (const r of o.roles) {
      mark(r, "hiring…");
      try {
        const res = await fetch("/local/agents/create", { method: "POST", body: JSON.stringify({ role: r, name: r, company: o.company, owner: o.owner }) });
        const d = await res.json();
        mark(r, res.ok ? "hired ✓" : d.error === "exists" ? "already on the team ✓" : "failed: " + (d.error || res.status), res.ok || d.error === "exists" ? "ok" : "err");
      } catch (e) { mark(r, "failed: " + e.message, "err"); }
    }
    Store.set("onboarding", { done: true, completedAt: Date.now(), roles: o.roles.slice() });
    S.setup = null; // force re-derivation
    setTimeout(async () => { S.onb = null; paintOnboarding(); await refresh(false); setTab("configure"); toast("Your team is ready — welcome aboard 🎉"); }, 900);
  }

  // ============================================================ VAULT
  // Real credentials, stored exactly where the harness reads them (root .env
  // for global, a profile's .env for per-agent) — never read back after
  // saving. GET /local/vault only ever returns presence + a trailing hint.
  S.vault = null;
  async function loadVault() {
    try { S.vault = await fetch("/local/vault").then((r) => r.json()); }
    catch { S.vault = { entries: [], agents: [] }; }
  }
  const VAULT_CAT_LABEL = { model: "Model keys", connector: "Connector credentials", gateway: "Gateway tokens", custom: "Other credentials" };
  const VAULT_CAT_HINT = { model: "What every agent's model calls run on.", connector: "What your connectors sign in with.", gateway: "What lets people reach your team from chat apps.", custom: "Everything else your agents' tools read from the environment." };
  function vaultGroups() {
    const by = {};
    (S.vault?.entries || []).forEach((e) => (by[e.key] ||= { key: e.key, category: e.category, desc: e.desc, rows: [] }).rows.push(e));
    const order = ["model", "connector", "gateway", "custom"];
    return order.map((cat) => ({ cat, items: Object.values(by).filter((g) => g.category === cat) })).filter((g) => g.items.length);
  }
  function vaultRowHTML(g, r) {
    const scopeLabel = r.scope === "global" ? "Global" : r.scope ? cap(r.scope) : "Pick an agent";
    return `<div class="vlt-scope ${r.set ? "set" : "unset"}" data-vault-edit="${esc(g.key)}" data-vault-scope="${esc(r.scope || "")}" data-vault-set="${r.set ? 1 : 0}">
      ${r.scope && r.scope !== "global" ? mascot(r.scope, 16) : `<span class="vlt-globe">🌐</span>`}
      <span>${esc(scopeLabel)}</span>
      ${r.set ? `<code>•••${esc(r.hint)}</code>` : `<em>Not set</em>`}
    </div>`;
  }
  // ── Vault, agent first ──────────────────────────────────────────────────
  // Rows are agents, not keys. The question people actually arrive with is "can
  // this agent do its job", and the old credential-first grouping made you
  // reconstruct that per agent by reading scope chips. A "!" on the avatar is
  // the whole status language; everything else lives one click away.
  //
  // There is no global scope to inherit: a profile loads only its own .env
  // (COMPUTER_HOME/.env, and each profile IS a COMPUTER_HOME), so the machine
  // .env is a peer, not a parent. It gets its own row for the readers that do
  // use it — the gateways and the default agent.
  // What this agent is missing. The readiness engine is the authority — it reads
  // each agent's declared requirements, so it covers the variables and MCP
  // servers a pack depends on, not just the four hardcoded connectors the old
  // derivation knew about. That old check reported "nothing missing" for
  // committee-agent while five variables and an openInvest server were absent.
  function vaultNeeds(agent) {
    const r = (S.readiness && S.readiness.byAgent && S.readiness.byAgent[agent]) || null;
    if (r) return (r.missing || []).map((m) => m.id);
    // Fall back to the connector-derived view if readiness hasn't loaded yet,
    // so the page renders something true rather than an empty "all set".
    const cs = (S.setup && S.setup.connectors) || {};
    const need = new Set();
    Object.keys(cs).forEach((k) => {
      if ((cs[k].broken_on || []).includes(agent)) (cs[k].creds || []).forEach((c) => need.add(c));
    });
    return [...need];
  }

  // Readiness for every hired agent, indexed by name. Kept beside S.vault
  // because the vault page's only real question is "can this agent work yet".
  S.readiness = null;
  async function loadReadiness() {
    try {
      const d = await fetch("/local/readiness").then((r) => r.json());
      const byAgent = {};
      (d.agents || []).forEach((a) => { byAgent[a.agent] = a; });
      S.readiness = { ...d, byAgent };
    } catch { S.readiness = { agents: [], byAgent: {} }; }
  }
  function vaultHeld(scope) {
    return (S.vault?.entries || []).filter((e) => e.scope === scope && e.set);
  }
  function vaultAgentRows() {
    const su = S.setup;
    const names = su ? su.agents.map((a) => a.name) : (S.vault?.agents || []);
    const rows = names.map((n) => {
      const row = su && su.agents.find((a) => a.name === n);
      const conns = (row && row.connectors) || [];
      return { name: n, conns, held: vaultHeld(n), missing: vaultNeeds(n) };
    });
    // Anything needing something sorts first: the badge says which, the order
    // means you never scan for it.
    return rows.sort((a, b) => (b.missing.length > 0) - (a.missing.length > 0)
      || a.name.localeCompare(b.name));
  }
  const connLabelsFor = (keys) => keys.map((k) => connMeta(k).label).join(", ") || "No accounts";
  // Connector affiliation as marks, not prose. "Files · Gmail · Sheets" was the
  // longest string on every card and it repeated down the whole grid; the marks
  // are the same fact, and we have real brand logos for them now. `drive` still
  // resolves to a folder glyph through connIcon — never Google Drive's logo,
  // because it is a folder in the agent's workspace, not a Google account.
  function connMarks(keys, size = 18, max = 5) {
    const names = keys.map((k) => connMeta(k).label).join(" · ");
    if (!keys.length) return `<span class="vq-marks none" title="No accounts">—</span>`;
    const shown = keys.slice(0, max), rest = keys.length - shown.length;
    return `<span class="vq-marks" title="${esc(names)}" aria-label="${esc(names)}">${
      shown.map((k) => connIcon(k, size)).join("")}${rest ? `<em>+${rest}</em>` : ""}</span>`;
  }

  function renderVault() {
    if (!S.vault) { loadVault().then(() => S.tab === "settings" && renderSettings()); }
    if (!S.setup) { loadSetup().then(() => { if (S.tab === "settings") renderSettings(); }); }
    if (!S.readiness) { loadReadiness().then(() => { if (S.tab === "settings") renderSettings(); }); }
    const ready = S.vault && S.setup;
    const rows = ready ? vaultAgentRows() : [];
    const needy = rows.filter((r) => r.missing.length);
    const shown = S.vaultAll ? rows : [...needy, ...rows.filter((r) => !r.missing.length).slice(0, 4)];
    const machineKeys = vaultHeld("global");
    return `
      <div class="card panel vlt-panel" style="grid-column:1/-1">
        <h3>Vault <span class="plan-badge">${ready ? `${needy.length ? `${needy.length} need keys` : "all set"}` : "…"}</span></h3>
        <div class="ph-sub">Credentials live in the same <code>.env</code> files the harness reads. Values are never
          shown again once saved — only the last 4 characters, so you can tell keys apart.</div>
        ${!ready ? `<div class="ph-sub" style="margin-top:12px"><span class="spin"></span> Reading…</div>` : `
        <div class="vq" style="margin-top:14px">
          ${shown.map((r) => {
            const need = r.missing.length
              ? `${r.missing.length} credential${r.missing.length === 1 ? "" : "s"} missing` : "";
            // No status line. The "!" on the avatar is the whole status language
            // here — the panel header already counts how many agents need keys,
            // and the words repeated that on every card in the grid.
            return `
            <button class="vq-r ${r.missing.length ? "att" : ""}" data-vault-agent="${esc(r.name)}"
                title="${esc(cap(r.name))}${need ? ` — ${need}` : ""}">
              <span class="vq-av">${mascot(r.name, 30)}${r.missing.length
                ? `<i class="vq-bang" title="${esc(need)}" aria-label="${esc(need)}">!</i>` : ""}</span>
              <span class="vq-t"><b>${esc(cap(r.name))}</b>${connMarks(r.conns)}</span>
            </button>`;
          }).join("")}
          ${rows.length > shown.length ? `
            <button class="vq-more" data-vault-all>Show the other ${rows.length - shown.length}</button>` : ""}
          <button class="vq-r machine" data-vault-agent="global">
            <span class="vq-av"><span class="vq-m">M</span></span>
            <span class="vq-t"><b>Machine</b><em>Gateways and the default agent · ${machineKeys.length} keys</em></span>
            <span class="chev">›</span>
          </button>
        </div>`}
      </div>`;
  }

  // One agent's credentials. A key row IS the editor — clicking it opens an
  // input in place, so changing a value never means a second screen or a
  // "Replace" button competing with the row it belongs to.
  function openVaultAgent(scope) {
    const isMachine = scope === "global";
    const held = vaultHeld(scope);
    const missing = isMachine ? [] : vaultNeeds(scope);
    const row = S.setup && S.setup.agents.find((a) => a.name === scope);
    const conns = (row && row.connectors) || [];
    const open = S.vaultEditKey;
    // Connectors that need no credential at all get one quiet footnote, not a
    // row each — a row per connector said "ready / No credential needed" three
    // times over and buried the keys that actually need attention.
    const freeConns = conns.filter((k) => !(((S.setup && S.setup.connectors[k]) || {}).creds || []).length);
    const keyRow = (key, hint, note, isMissing) => {
      const editing = open === key;
      const slug = connSlugFor(key);
      // The mark replaces the connector's name on every row. It also repeated
      // the header, and "· saved here" was on all four saved rows saying
      // nothing the •••mask does not already say.
      return `<div class="vk ${isMissing ? "miss" : ""} ${editing ? "open" : ""}"
          data-vault-key="${esc(key)}" data-vault-scope="${esc(scope)}">
        <span class="vk-ico">${slug ? connIcon(slug, 20)
          : `<i class="vk-generic" title="Not tied to a connector">${ic("key", 13)}</i>`}</span>
        <div class="vk-t"><b>${esc(key)}</b>${note ? `<em>${esc(note)}</em>` : ""}</div>
        ${editing ? "" : isMissing ? `<span class="vk-add">Add</span>`
          : `<code class="vk-hint">•••${esc(hint || "")}</code>`}
        ${editing ? `<div class="vk-edit">
          <input class="vk-in" id="vk-in" type="password" autocomplete="off"
            placeholder="${isMissing ? "Paste the value" : "New value — the old one is not shown"}">
          <div class="vk-acts">
            <button class="btn primary sm" data-vault-commit="${esc(key)}" data-vault-scope="${esc(scope)}">Save</button>
            <button class="btn sm ghost" data-vault-cancel>Cancel</button>
            ${isMissing ? "" : `<button class="btn sm ghost" data-vault-remove="${esc(key)}"
              data-vault-remove-scope="${esc(scope)}" style="color:var(--danger);margin-left:auto">Remove</button>`}
          </div></div>` : ""}
      </div>`;
    };
    drawer._agent = null; drawer._job = null;
    drawerShow(`
      <div class="dw-head">
        <span class="mascot-wrap">${isMachine ? `<span class="vq-m big">M</span>` : mascot(scope, 34)}</span>
        <div><div class="who">${isMachine ? "Machine" : esc(cap(scope))}</div>
          <div class="role">${isMachine ? "Gateways and the default agent"
            : conns.length ? connMarks(conns, 16, 6) : "No accounts"}</div></div>
        <button class="dw-close" data-dw-close style="margin-left:auto">×</button></div>
      <div class="dw-body">
        ${missing.length || held.length ? `<div class="vk-list">
          ${missing.map((k) => keyRow(k, "", "", true)).join("")}
          ${held.map((e) => keyRow(e.key, e.hint, keyNote(e.key, e.desc), false)).join("")}
        </div>` : `<div class="ph-sub">Nothing stored on this agent yet.</div>`}
        ${freeConns.length ? `<div class="vk-foot">${
          esc(freeConns.map((k) => connMeta(k).label).join(" and "))} need${
          freeConns.length === 1 ? "s" : ""} no credential.</div>` : ""}
      </div>
      <div class="dw-foot">
        ${!isMachine && missing.length ? `<button class="btn sm" data-vault-copy="${esc(scope)}">Copy from another agent</button>` : ""}
        <button class="btn sm" data-vault-add data-vault-add-scope="${esc(scope)}">Add another key</button></div>`, "as-modal");
    if (open) setTimeout(() => $("#vk-in")?.focus(), 30);
  }
  // Which connector a key belongs to — read from setup so it cannot drift.
  // (connFor(), which returned the LABEL, existed only to print "Gmail · saved
  // here" on every row. The rows show a mark now, so the label lookup went with
  // the string it fed.)
  function connSlugFor(key) {
    const cs = (S.setup && S.setup.connectors) || {};
    return Object.keys(cs).find((c) => (cs[c].creds || []).includes(key)) || null;
  }
  // A key's description, minus whatever its NAME already tells you. The vault
  // API describes GMAIL_ADDRESS as "Gmail address" — printing that under the key
  // is noise; the tail of "OpenRouter API key — powers every agent's model
  // calls" is real information, so only the part that adds something survives.
  function keyNote(key, desc) {
    const d = String(desc || "").trim();
    if (!d) return "";
    const squash = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
    const parts = d.split(/\s*—\s*/);
    const tail = parts.length > 1 ? parts.slice(1).join(" — ") : d;
    const t = squash(tail);
    return t && !squash(key).includes(t) ? tail : "";
  }

  const VAULT_SUGGEST = ["OPENROUTER_API_KEY", "ANTHROPIC_API_KEY", "GMAIL_ADDRESS", "GMAIL_APP_PASSWORD",
    "GOOGLE_SERVICE_ACCOUNT_JSON", "SLACK_BOT_TOKEN", "SLACK_APP_TOKEN", "TELEGRAM_BOT_TOKEN"];
  function openVaultForm(prefill) {
    const agents = S.vault?.agents || [];
    const key = (prefill && prefill.key) || "";
    const scope = (prefill && prefill.scope) || "";
    const editing = !!(prefill && prefill.set);
    drawerShow(`
      <div class="dw-head"><div><div class="who">${editing ? "Update" : "Add"} a credential</div>
        <div class="role">Saved straight into the real .env — never shown again after this</div></div>
        <button class="dw-close" data-dw-close style="margin-left:auto">×</button></div>
      <div class="dw-body">
        <label class="onb-l">Key<input id="vf-key" list="vf-suggest" value="${esc(key)}" ${key ? "readonly" : ""} placeholder="OPENROUTER_API_KEY"></label>
        <datalist id="vf-suggest">${VAULT_SUGGEST.map((k) => `<option value="${k}">`).join("")}</datalist>
        <label class="onb-l">Where<select id="vf-scope" ${scope ? "" : ""}>
          <option value="global" ${scope === "global" ? "selected" : ""}>Global — every agent can use it</option>
          ${agents.map((a) => `<option value="${esc(a)}" ${scope === a ? "selected" : ""}>${esc(cap(a))} only</option>`).join("")}
        </select></label>
        <label class="onb-l">Value${editing ? " (replaces the current one)" : ""}<input id="vf-val" type="password" placeholder="Paste the secret…" autocomplete="off"></label>
        <div class="ph-sub" id="vf-err" style="color:var(--danger)"></div>
      </div>
      <div class="dw-foot">
        ${editing ? `<button class="btn sm" data-vault-remove="${esc(key)}" data-vault-remove-scope="${esc(scope)}" style="color:var(--danger)">Remove</button>` : "<span></span>"}
        <button class="btn primary sm" data-vault-save style="margin-left:auto">Save</button>
      </div>`);
  }
  async function vaultSave() {
    const key = ($("#vf-key")?.value || "").trim().toUpperCase();
    const scope = $("#vf-scope")?.value || "global";
    const value = $("#vf-val")?.value || "";
    const err = $("#vf-err");
    if (!key) return err && (err.textContent = "Pick a key name.");
    if (!value.trim()) return err && (err.textContent = "Paste a value first.");
    try {
      const res = await fetch("/local/vault", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key, scope, value }) });
      const d = await res.json();
      if (!res.ok) { if (err) err.textContent = d.error || "Couldn't save."; return; }
      drawerClose(); S.vault = null; S.readiness = null; toast(`${cap(key.toLowerCase().replace(/_/g, " "))} saved ✓`); renderSettings();
    } catch (e) { if (err) err.textContent = "Couldn't save: " + e.message; }
  }
  async function vaultRemove(key, scope) {
    try {
      await fetch(`/local/vault?key=${encodeURIComponent(key)}&scope=${encodeURIComponent(scope)}`, { method: "DELETE" });
      drawerClose(); S.vault = null; S.readiness = null; toast(`Removed ${key.toLowerCase().replace(/_/g, " ")}`); renderSettings();
    } catch (e) { toast("Couldn't remove: " + e.message); }
  }

  // The Configure page has always linked here as "Vault, memory & machine", but
  // the memory half was missing: the Settings editors were removed as duplicates
  // of the agent-page ones (see memEditor) and nothing replaced the machine-wide
  // pair, which has no other home. S.memory was even declared for this index and
  // left null. This fills the promise with the real files only — /local/memory
  // reports provider, size and mtime for MEMORY.md and USER.md, and per-agent
  // memory stays on each agent's page rather than being listed twice.
  async function loadMemIndex() {
    try { S.memory = await fetch("/local/memory").then((r) => r.json()); }
    catch { S.memory = { global: [], agents: [], provider: null }; }
  }
  function renderMemory() {
    if (!S.memory) { loadMemIndex().then(() => { if (S.tab === "settings") renderSettings(); }); }
    const mem = S.memory;
    const stat = (which) => ((mem && mem.global) || []).find((x) => x.which === which) || {};
    const written = ((mem && mem.agents) || []).filter((a) => a.exists).length;
    const total = ((mem && mem.agents) || []).length;
    const fold = (which, label, hint) => {
      const s = stat(which);
      return `<details class="mem-fold">
        <summary><span class="mf-n">${ic("book", 13)}<b>${esc(label)}</b></span>
          <span class="mf-m">${s.exists ? `${fmtSize(s.size)}${s.mtime ? ` · ${esc(ago(s.mtime))}` : ""}` : "empty"}</span>
        </summary>
        ${memEditor("global", which, label, hint)}
      </details>`;
    };
    return `
      <div class="card panel" style="margin-top:16px">
        <h3>Memory <span class="plan-badge">${mem ? esc(mem.provider || "built-in") : "…"}</span></h3>
        <div class="ph-sub">Markdown files this machine loads on every run — the same bytes the agents read.</div>
        <div class="mem-folds">
          ${fold("memory", "MEMORY.md", "What every agent on this machine starts out knowing.")}
          ${fold("user", "USER.md", "Who you are, for agents that address you or your company.")}
        </div>
        ${mem ? `<div class="ph-sub" style="margin-top:12px">${written} of ${total} agents have written
          their own MEMORY.md — those live on each agent's page.</div>` : ""}
      </div>`;
  }

  function renderSettings() {
    const st = S.status || {};
    const def = (S.profiles || []).find((p) => p.is_default) || S.profiles?.[0] || {};
    const comp = st.components || {};
    const m = S.machine || {};
    const gb = (b) => b == null ? "—" : (b / 1073741824).toFixed(b < 10737418240 ? 1 : 0) + " GB";
    const pct = m.disk_pct != null ? m.disk_pct : null;
    const upt = m.uptime_seconds == null ? "—"
      : m.uptime_seconds >= 86400 ? `${Math.floor(m.uptime_seconds / 86400)}d ${Math.floor((m.uptime_seconds % 86400) / 3600)}h`
      : `${Math.floor(m.uptime_seconds / 3600)}h ${Math.floor((m.uptime_seconds % 3600) / 60)}m`;
    // One status line instead of two panels saying it differently. Machine used to
    // print "Agent status: Running · 0 active" while Health printed the gateway
    // again underneath — same fact, two rows, and neither was actionable.
    const bad = Object.entries(comp).filter(([, v]) => v.status && v.status !== "ok");
    const health = !Object.keys(comp).length ? { txt: "Dashboard reachable", cls: "ok" }
      : bad.length ? { txt: `${bad.length} component${bad.length === 1 ? "" : "s"} degraded — ${
          bad.map(([k]) => cap(k)).join(", ")}`, cls: bad.some(([, v]) => v.status === "down") ? "err" : "warn" }
      : { txt: `All ${Object.keys(comp).length} components ok`, cls: "ok" };

    view.innerHTML = `
      <div class="cfg-sysbar">
        <button class="btn sm ghost" data-tab-go="configure">‹ Back to setup</button>
        <span>Credentials and machine — part of Configure.</span>
      </div>
      <h1>Settings</h1>
      <p class="sub">Where your team's credentials live, and the computer they run on.</p>

      ${renderVault()}

      ${renderMemory()}

      <div class="set2">
        <div class="card panel">
          <h3>This computer
            <span class="hstat ${health.cls}">${esc(health.txt)}</span></h3>
          <div class="ph-sub">${esc(m.hostname || "—")} · ${esc(m.os || "—")}${m.arch ? " · " + esc(m.arch) : ""}</div>
          <div class="set-stats">
            <div><b>${m.cpu_cores ?? "—"}</b><em>CPU cores</em></div>
            <div><b>${gb(m.ram_total)}</b><em>Memory${m.ram_used != null ? ` · ${gb(m.ram_used)} used` : ""}</em></div>
            <div><b>${esc(upt)}</b><em>Uptime</em></div>
            <div><b>${st.active_agents || 0}</b><em>Running now</em></div>
          </div>
          ${pct != null ? `
            <div class="set-disk">
              <div class="set-disk-h"><span>Disk</span>
                <b>${gb(m.disk_used)} of ${gb(m.disk_total)} · ${pct}%</b></div>
              <div class="meter ${pct >= 90 ? "hot" : ""}"><i style="width:${pct}%"></i></div>
              ${pct >= 90 ? `<div class="set-warn">Almost full — runs that write files will start failing.</div>` : ""}
            </div>` : ""}
        </div>

        <div class="card panel">
          <h3>Defaults</h3>
          <div class="ph-sub">What a new hire inherits unless its role overrides it.</div>
          <div class="kv"><span class="k">Model</span><span class="v">${esc(def.model || "—")}</span></div>
          <div class="kv"><span class="k">Provider</span><span class="v">${esc(def.provider || "auto")}</span></div>
          <div class="kv"><span class="k">Skills bundled</span><span class="v">${def.skill_count ?? "—"}</span></div>
          <div class="kv"><span class="k">Computer version</span><span class="v">${esc(st.version || "—")}</span></div>
          <div class="ph-sub" style="margin-top:14px">Each agent keeps its own copy of this config — changing it
            here does not reach agents already hired.</div>
        </div>
      </div>`;
  }

  // ---------------------------------------------------------------- render
  function render() {
    if (S.tab === "states") return renderStates();
    if (S.agentPage) { const n = S.agentPage; const { head, body, controls, avSwitch } = agentHTML(n, 3); view3render(n, head, body, controls, avSwitch); loadAgentAsync(n); return; }
    if (S.tab === "home") renderHome();
    else if (S.tab === "tasks") renderTasks();
    else if (S.tab === "files") renderFilesVariant();
    else if (S.tab === "hire") renderHire();
    else if (S.tab === "agents") renderAgents();
    else if (S.tab === "configure") renderConfigure();
    else if (S.tab === "settings") renderSettings();
    // Inline onboarding lives inside #view, so re-attach it after any repaint.
    if (S.ob) paintOb();
  }

  // ---------------------------------------------------------------- actions
  async function refresh(initial) {
    try {
      const [status, prof, board, machine, setup] = await Promise.all([
        api("/status").catch(() => null),
        api("/profiles").catch(() => ({ profiles: [] })),
        api("/plugins/kanban/board").catch(() => null),
        fetch("/local/machine").then((r) => r.json()).catch(() => null),
        // Connector state used to be fetched once per session, so a credential
        // added or revoked outside this tab left the UI asserting the opposite
        // indefinitely — it kept showing "needs keys" for accounts that had
        // been working for half an hour. It's a 40ms/3KB call; poll it.
        fetch("/local/setup").then((r) => r.json()).catch(() => null),
      ]);
      S.status = status; S.profiles = (prof.profiles || prof || []); S.board = board; S.machine = machine;
      paintDockBadge();
      // /local/outputs (the Files feed and the home "recent files" strip) was
      // fetched once per session, so an attachment produced after page load
      // never appeared there either. The board's event id moves on every kanban
      // event — including `attached` — so use it as the invalidation signal.
      if (board && board.latest_event_id !== S._outEvId) {
        const first = S._outEvId === undefined;
        S._outEvId = board.latest_event_id;
        if (!first && S.allOutputs) loadOutputs().then(() => {
          // Don't repaint Files out from under someone typing in its search box.
          if (S.tab === "files" && !/^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName || "")) renderFilesVariant();
        });
      }
      const sig = setup ? JSON.stringify(setup.connectors) : "";
      const setupChanged = !!setup && sig !== S._setupSig;
      if (setup) { S.setup = setup; S._setupSig = sig; }
      // Real cron work is per-profile — aggregate every agent's scheduled jobs.
      const names = S.profiles.map((p) => p.name);
      const lists = await Promise.all(names.map((n) =>
        api("/cron/jobs?profile=" + encodeURIComponent(n))
          .then((d) => (Array.isArray(d) ? d : d?.jobs || []).map((j) => ({ ...j, _profile: n, next_ts: toTs(j.next_run_at), last_ts: toTs(j.last_run_at) })))
          .catch(() => [])));
      S.cron = lists.flat();
      if (status && S.profiles.length && def0().path && !S.filesRoot) S.filesRoot = def0().path;
      setConn(true, `live · ${team().length} employee${team().length === 1 ? "" : "s"}`);
      // Attribute anything the open chat turn just filed, then re-resolve every
      // chat widget against the board we just fetched — that is what keeps a
      // widget live instead of frozen at the moment its message was sent.
      turnScan();
      paintWidgets();
      // Keep an open job drawer live — a DAG's whole point is watching it move.
      if (drawer._job && drawer.classList.contains("show")) openJob(drawer._job);
      // Same for an open agent drawer, but only when connector state actually
      // moved: it's the surface that lists "Gmail · needs keys", and re-rendering
      // it every 6s regardless would fight anything the reader is interacting with.
      if (setupChanged && drawer._agent && !drawer._job && drawer.classList.contains("show")) openAgent(drawer._agent);
      if (setupChanged && S.agentPage) openAgent(S.agentPage, 3);
      hydrateLinks().then((changed) => { if (changed && S.tab === "tasks") renderTasks(); });
      if (S.tab === "states") return; // design mock: never re-render over it
      // A connector change has to repaint whatever tab is open, not just the
      // two that repaint every cycle — Configure and the agent pages are
      // exactly where someone watches for an account to come online.
      // ...unless the repaint would throw away what someone is typing. Only the
      // two fields that hold unsaved work count: Settings' memory textarea and
      // the vault's value input, both of which a setupChanged tick would wipe
      // mid-keystroke. Deliberately NOT every INPUT — the chat composer is an
      // <input> and holds focus most of the time, so testing tagName would stop
      // the board repainting for as long as the cursor sat in it.
      const editing = !!(document.activeElement && document.activeElement.closest
        && document.activeElement.closest("[data-mem-ta], #vk-in"));
      if (!editing && (initial || setupChanged || S.tab === "home" || S.tab === "tasks" || S.tab === "configure")) render();
      // While any agent is actively running, poll fast so the board feels live.
      const active = (S.cron || []).some((j) => j.latest_execution && ["running", "claimed"].includes(j.latest_execution.status));
      if (active && !S._activePoll) { S._activePoll = setTimeout(() => { S._activePoll = null; refresh(false); }, 2000); }
    } catch (e) {
      setConn(false, "harness offline");
      if (initial) view.innerHTML = `<div class="empty" style="margin-top:40px">Can't reach the cloud computer on :9119.<br><span class="muted">Start it with <code>computer dashboard --port 9119</code>, then reload.</span></div>`;
    }
  }
  const def0 = () => (S.profiles || []).find((p) => p.is_default) || S.profiles?.[0] || {};

  // ============================================================ CHAT ENGINE
  // The chat is the manager's office: the user never talks to workers, they
  // brief a manager who hires, dispatches and reports back via cards.
  S.chat = [];
  const chatBody = $("#chat-body"), heroEl2 = $("#hero"), mentionEl = $("#mention");
  const chatPush = (item) => { item.id = "c" + (S._cid = (S._cid || 0) + 1); S.chat.push(item); renderChat(); return item; };
  const chatUpdate = (item, patch) => { Object.assign(item, patch); renderChat(); };

  function renderChat() {
    if (!chatBody) return;
    if (!S.chat.length) { if (heroEl2) heroEl2.hidden = false; const t = $("#chat-timeline"); if (t) t.remove(); return; }
    if (heroEl2) heroEl2.hidden = true;
    let tl = $("#chat-timeline");
    if (!tl) { tl = document.createElement("div"); tl.id = "chat-timeline"; tl.className = "timeline"; chatBody.appendChild(tl); }
    tl.innerHTML = S.chat.map(chatItemHTML).join("");
    chatBody.scrollTop = chatBody.scrollHeight;
  }
  const stepIcon = (s) => s.state === "done" ? "✓" : s.state === "fail" ? "✕" : `<span class="spin" style="width:11px;height:11px;border-width:1.5px"></span>`;
  // ---- Studio card ------------------------------------------------------
  // The plan card for a static-ad run. Structure is lifted from
  // imagine-computer-web's DeepResearchPlan (topic → labelled sections with a
  // connecting rule → meta line → right-aligned actions); the controls are
  // ad-specific because ad_plan attaches its own option set (tools/forge/
  // studio.py). Selections live on the chat item, so re-rendering the list
  // does not reset a half-made choice.
  function studioChips(itemId, group, sel, options, labelOf) {
    return options.map((o) => {
      const v = typeof o === "object" ? o.value : String(o);
      const lab = labelOf ? labelOf(o) : (typeof o === "object" ? o.label : String(o));
      const on = String(v) === String(sel);
      return `<button class="sc-chip${on ? " on" : ""}" data-sc-pick="${esc(group)}"
        data-sc-val="${esc(String(v))}" data-sc-item="${esc(itemId)}"
        ${typeof o === "object" && o.desc ? `title="${esc(o.desc)}"` : ""}>${esc(lab)}</button>`;
    }).join("");
  }

  function studioSelect(itemId, group, sel, options) {
    return `<select class="sc-select" data-sc-sel="${esc(group)}" data-sc-item="${esc(itemId)}">
      ${options.map((o) => `<option value="${esc(o.value)}"${String(o.value) === String(sel) ? " selected" : ""}
        >${esc(o.label)}${o.desc ? ` — ${esc(o.desc)}` : ""}</option>`).join("")}
    </select>`;
  }

  function studioCardHTML(it) {
    const st = it.studio;
    if (!st || st.kind !== "image") return "";
    const pick = it.studioPicks || {};
    const skin = pick.skin ?? st.skin.selected;
    const aspect = pick.aspect ?? st.aspect.selected;
    const count = Number(pick.count ?? st.count.selected) || 1;
    const model = pick.model ?? st.model.selected;
    const modelLabel = (st.model.options.find((o) => o.value === model) || {}).label || "Auto";
    const skinLabel = (st.skin.options.find((o) => o.value === skin) || {}).label || "Auto";
    const section = (icon, label, body) => `
      <div class="sc-sec">
        <div class="sc-sec-head">${ic(icon, 16)}<span>${esc(label)}</span></div>
        <div class="sc-sec-body"><span class="sc-rule"></span><div class="sc-opts">${body}</div></div>
      </div>`;
    return `<div class="studio-card" data-sc-card="${esc(it.id)}">
      <p class="sc-topic">${esc(st.brief || "Static ads")}</p>
      <div class="sc-secs">
        ${section("image", "Template", studioChips(it.id, "skin", skin, st.skin.options))}
        ${section("table", "Size", studioChips(it.id, "aspect", aspect, st.aspect.options)
          // Renders carrying reference images go to the model's edit endpoint,
          // where most models take the shape from the reference and ignore this
          // choice. The spec says when that applies; hiding it would leave a
          // control that looks live and does nothing.
          + (st.aspect.caveat ? `<p class="sc-note">${esc(st.aspect.caveat)}</p>` : ""))}
        ${section("hash", "How many", studioChips(it.id, "count", count, st.count.options))}
        ${section("cpu", "Model", studioSelect(it.id, "model", model, st.model.options))}
        <div class="sc-meta">${ic("clock", 16)}<span>${count} ad${count === 1 ? "" : "s"} ·
          ${esc(skinLabel)} · ${esc(modelLabel)} · ${esc(st.brand.name || st.brand.slug)}</span></div>
      </div>
      <div class="sc-actions">
        <button class="btn sm ghost" data-sc-edit="${esc(it.id)}">Edit brief</button>
        <button class="btn sm primary" data-sc-go="${esc(it.id)}">Render ${count} ad${count === 1 ? "" : "s"}</button>
      </div>
    </div>`;
  }

  function chatItemHTML(it) {
    if (it.kind === "user") return `<div class="msg-user">${esc(it.text)}</div>`;
    const steps = (it.steps || []).map((s) => `<div class="tr-step ${s.state}">${stepIcon(s)}<span class="tr-label">${esc(s.label)}</span>${s.n > 1 ? `<em class="tr-n">×${s.n}</em>` : ""}${s.detail ? `<span class="tr-detail">${esc(s.detail)}</span>` : ""}</div>`).join("");
    const head = `<div class="msg-head"><span class="msg-mark">✳</span> ${esc(it.title || "Working on it")}</div>`;
    if (it.kind === "hire") {
      const p = it.agent || {};
      return `<div class="msg-agent">${head}<div class="trace">${steps}</div>
        ${it.done ? `<div class="hire-card card">
          <div class="hc-top">${mascot(p.name, 56)}
            <div><div class="hc-name">${esc(cap(p.name))}</div><div class="hc-role">${esc(p.role || "")}</div></div>
            <span class="dw-tag ok" style="margin-left:auto">Hired</span></div>
          <div class="hc-grid">
            <div><span class="hc-k">Model</span><span class="hc-v">${esc((p.model || "").split("/").pop())}</span></div>
            <div><span class="hc-k">Schedule</span><span class="hc-v">${esc(p.duty || "not set up yet")}</span></div>
            <div><span class="hc-k">Accounts</span><span class="hc-v">${(p.tools || []).length
              ? (p.tools || []).map((k) => esc(connMeta(k).label)).join(" · ")
              : "none needed"}</span></div>
          </div>
          <div class="hc-actions">
            <button class="btn primary sm" data-agent="${esc(p.name)}">Open profile</button>
            ${p.jobId ? `<button class="btn sm" data-run="${esc(p.jobId)}" data-prof="${esc(p.name)}">Run first job</button>` : ""}
            <button class="btn sm ghost" data-undo-hire="${esc(p.name)}" data-chat="${it.id}">Undo</button>
          </div></div>` : ""}
      </div>`;
    }
    if (it.kind === "hermes") {
      const body = esc(it.text || "").replace(/\n/g, "<br>");
      return `<div class="msg-agent">
        ${it.title ? `<div class="msg-head"><span class="msg-mark">✳</span> ${esc(it.title)}${it.streaming ? ` <span class="spin" style="width:10px;height:10px;border-width:1.5px;margin-left:6px"></span>` : ""}</div>` : ""}
        ${steps ? `<div class="trace">${steps}</div>` : ""}
        ${it.text ? `<div class="msg-text">${body}${it.streaming ? `<span class="caret-blink">▍</span>` : ""}</div>` : ""}
        ${studioCardHTML(it)}
        ${it.fullText ? `<details class="msg-more"><summary>What it said in full</summary>
          <div class="msg-text">${esc(it.fullText).replace(/\n/g, "<br>")}</div></details>` : ""}
      </div>`;
    }
    // A widget is a chat item that paints as a panel. The wrapper carries the
    // item id so paintWidgets() can re-resolve just this subtree from the board
    // on every refresh without rebuilding (and re-scrolling) the timeline.
    if (it.kind === "widget") {
      const fn = CHAT_WIDGETS[it.widget];
      if (!fn) return "";
      return `<div class="msg-agent" data-widget-item="${esc(it.id)}">${fn(it)}</div>`;
    }
    if (it.kind === "team") return `<div class="msg-agent">${head}${it.html}</div>`;
    return `<div class="msg-agent">${head}${steps ? `<div class="trace">${steps}</div>` : ""}${it.text ? `<div class="msg-text">${esc(it.text)}</div>` : ""}</div>`;
  }


  // ========================================================== CHAT WIDGETS
  // A widget is a chat item that paints as a rich panel instead of prose: the
  // shape of a weather card — one bold focal number, a row of small-icon
  // metrics, a footer — in a single tinted panel. `it.widget` picks the
  // renderer out of CHAT_WIDGETS, so the planned job-flow and vault-capture
  // widgets are a new key here plus a CSS block, not a change to the engine.
  //
  // Hard rule for every widget: the chat item stores IDS ONLY. Titles, states
  // and durations are resolved out of S.board at paint time (paintWidgets runs
  // on every board refresh), so a card written while a task was `running` shows
  // it finished the moment the board says so — never a frozen snapshot.
  const WG_STATE = {
    queued:     { lbl: "Queued",          cls: "q",    ico: "clock" },
    ready:      { lbl: "Starting",        cls: "run",  ico: "play" },
    working:    { lbl: "Working",         cls: "run",  ico: "zap" },
    retrying:   { lbl: "Retrying",        cls: "run",  ico: "retry" },
    review:     { lbl: "Checking",        cls: "run",  ico: "search" },
    waiting_on: { lbl: "Waiting its turn", cls: "q",   ico: "clock" },
    needs_you:  { lbl: "Waiting on you",  cls: "warn", ico: "alert" },
    stalled:    { lbl: "Can't proceed",   cls: "warn", ico: "alert" },
    failed:     { lbl: "Couldn't finish", cls: "err",  ico: "x" },
    done:       { lbl: "Done",            cls: "ok",   ico: "check" },
  };
  // Real clock only: elapsed while it runs, the total once it stops. A task the
  // dispatcher hasn't claimed yet has no duration, so it shows none.
  function taskDur(t) {
    if (!t || !t.started_at) return "";
    return mmss(Math.max(0, Math.round((t.completed_at || now()) - t.started_at)));
  }
  // Handoff order, from the real dependency graph: a task whose parent is also
  // in this set runs after it. Ties fall back to creation time — the order the
  // work was actually filed in.
  function orderTasks(tasks) {
    const ids = new Set(tasks.map((t) => t.id));
    const dep = (t) => ((S.links[t.id] || {}).parents || []).filter((p) => ids.has(p)).length;
    return tasks.slice().sort((a, b) => dep(a) - dep(b) || (a.created_at || 0) - (b.created_at || 0));
  }
  const chainedIn = (tasks) => {
    const ids = new Set(tasks.map((t) => t.id));
    return tasks.some((t) => ((S.links[t.id] || {}).parents || []).some((p) => ids.has(p)));
  };

  function agentsWidget(it) {
    const tasks = orderTasks((it.taskIds || []).map(taskById).filter(Boolean));
    if (!tasks.length) return `<div class="wg"><div class="wg-gone">${ic("alert", 13)}
      <span>The work this message started is no longer on the board.</span></div></div>`;
    const sts = tasks.map(STEP_STATE);          // same state model as the board
    const done = sts.filter((x) => x === "done").length;
    const live = sts.some((x) => ["working", "ready", "retrying", "review"].includes(x));
    const allTerminal = sts.every((x) => x === "done" || x === "failed");
    const needs = sts.filter((x) => x === "needs_you").length;
    const chain = chainedIn(tasks);
    // Wall clock across the batch: first start → last stop, or → now while
    // anything is still moving. Nothing shows until something has started.
    const starts = tasks.map((t) => t.started_at).filter(Boolean);
    const span = starts.length ? mmss(Math.max(0, Math.round(
      (allTerminal ? Math.max(...tasks.map((t) => t.completed_at || 0)) : now()) - Math.min(...starts)))) : "";
    const last = Math.max(...tasks.map((t) => t.completed_at || t.started_at || t.created_at || 0));
    // When these tasks are all steps of one linked job, the footer opens the
    // existing job drawer rather than the board — same handler the Flow view uses.
    const job = tasks.length > 1 && chain
      ? buildJobs().find((j) => tasks.every((t) => j.steps.some((x) => x.id === t.id))) : null;
    const metric = (icon, txt) => `<span class="wg-m">${ic(icon, 12)}<b>${esc(txt)}</b></span>`;
    return `<div class="wg wg-agents${live ? " live" : ""}">
      <div class="wg-top">
        <div class="wg-kick">${ic("bot", 12)} ${allTerminal ? "Agents ran" : "Agents started"}</div>
        <div class="wg-focal"><b>${tasks.length}</b><span>${tasks.length === 1 ? "agent" : "agents"} ${allTerminal ? "ran this" : "on it"}</span></div>
        <div class="wg-sub">${tasks.map((t) => esc(cap(t.assignee || "team")))
          .join(chain ? `<i>${ic("right", 11)}</i>` : `<em>,</em>`)}</div>
        <div class="wg-metrics">
          ${metric("check", `${done} of ${tasks.length} done`)}
          ${span ? metric("clock", allTerminal ? `took ${span}` : span) : ""}
          ${chain ? metric("share", `${tasks.length - 1} handoff${tasks.length - 1 === 1 ? "" : "s"}`) : ""}
          ${needs ? metric("alert", `${needs} need${needs === 1 ? "s" : ""} you`) : ""}
        </div>
      </div>
      <div class="wg-rows">${tasks.map((t, i) => {
        const st = WG_STATE[sts[i]] || WG_STATE.queued, d = taskDur(t);
        return `${i ? `<div class="wg-link">${chain ? `${ic("down", 11)}<span>then</span>` : ""}</div>` : ""}
        <div class="wg-row ${st.cls}" data-open-task="${esc(t.id)}">
          <span class="wg-n">${i + 1}</span>${mascot(t.assignee, 26)}
          <div class="wg-rt">
            <div class="wg-who">${esc(cap(t.assignee || "team"))}</div>
            <div class="wg-task">${esc(t.title || "Untitled")}</div>
          </div>
          <div class="wg-rs">
            <span class="wg-st">${["working", "ready", "retrying"].includes(sts[i])
              ? `<span class="spin" style="width:9px;height:9px;border-width:1.5px"></span>`
              : ic(st.ico, 11)}${esc(st.lbl)}</span>
            ${d ? `<span class="wg-d">${esc(d)}</span>` : ""}
          </div>
        </div>`; }).join("")}</div>
      <div class="wg-foot">
        <span>${ic("home", 11)} On your board${last ? ` · ${esc(ago(last))}` : ""}</span>
        ${job ? `<button class="wg-go" data-open-job="${esc(job.id)}">See the chain ${ic("right", 11)}</button>`
              : `<button class="wg-go" data-open-task="${esc(tasks[0].id)}">Open ${ic("right", 11)}</button>`}
      </div></div>`;
  }
  const CHAT_WIDGETS = { agents: agentsWidget };
  // Re-resolve every widget against the board that was just fetched. This
  // patches only the widget's own subtree: renderChat() rebuilds the whole
  // timeline AND forces the scroll to the bottom, which must not happen on a
  // background poll while someone is reading further up.
  function paintWidgets() {
    S.chat.forEach((x) => {
      if (x.kind !== "widget") return;
      const el = document.querySelector(`[data-widget-item="${x.id}"]`);
      const fn = CHAT_WIDGETS[x.widget];
      if (el && fn) el.innerHTML = fn(x);
    });
  }

  // ---- attributing new board work to a chat turn -------------------------
  // How we know which tasks this message created, and why this way:
  //
  //   * NOT the tool name. The SSE bridge forwards only `name` for chat.tool
  //     (proxy_server.py's _chat_reader drops tool args and results), and the
  //     agent may file work by shelling `computer kanban add` through the
  //     `terminal` tool instead of calling `kanban_create` — the live board has
  //     tasks stamped created_by='user', which is the CLI's author default, not
  //     kanban_create's. So a tool name identifies neither the fact nor the ids.
  //   * NOT the reply text. Nothing guarantees the agent quotes task ids.
  //   * The board itself. Snapshot every task id before the turn; anything that
  //     appears while the turn is open, created no earlier than the turn began,
  //     whose `created_by` is an owner-side origin, is this turn's work.
  //
  // The origin allowlist is what keeps attribution honest — it is an allowlist,
  // not a denylist, so an unknown origin yields NO widget rather than a wrong
  // one. Excluded by construction: 'cron' (scheduled runs), 'auto-decomposer',
  // any team profile name (a worker spawning its own children), and 'dashboard'
  // (this app's own @mention path, which draws its own task card).
  const CHAT_ORIGINS = new Set(["user", "worker", "default"]);
  const TURN_GRACE = 25;   // seconds the window stays open past the reply, so a
                           // task filed at the very end still lands on the card
  S.turn = null;
  const boardTaskIds = () => {
    const ids = new Set();
    (S.board?.columns || []).forEach((c) => (c.tasks || []).forEach((t) => ids.add(t.id)));
    return ids;
  };
  function turnBegin() {
    S.turn = { start: now(), before: boardTaskIds(), found: [], widget: null, until: 0 };
  }
  // Runs on every board refresh. Accumulates ids and keeps the widget's id list
  // growing while the window is open — a chained second task (writer after
  // researcher) is filed seconds after the first.
  function turnScan() {
    const T = S.turn;
    if (!T) return;
    if (T.until && now() > T.until) { S.turn = null; return; }
    let added = 0;
    (S.board?.columns || []).forEach((c) => (c.tasks || []).forEach((t) => {
      if (T.before.has(t.id) || T.found.includes(t.id)) return;
      if (!CHAT_ORIGINS.has(String(t.created_by || ""))) return;
      if ((t.created_at || 0) < T.start - 2) return;
      T.found.push(t.id); added++;
    }));
    // Only touch the chat item when the id LIST changed. chatUpdate re-renders
    // the timeline and pins it to the bottom, so calling it on every poll of an
    // open turn would yank the scroll away from anyone reading further up —
    // paintWidgets is what keeps the card's contents live.
    if (!T.found.length || (T.widget && !added)) return;
    if (T.widget) chatUpdate(T.widget, { taskIds: T.found.slice() });
    else T.widget = chatPush({ kind: "widget", widget: "agents", taskIds: T.found.slice() });
  }
  // Closes the window and returns the terse line for the reply, or "" when the
  // turn created no work (in which case the agent's own reply stands unchanged).
  function turnEnd() {
    const T = S.turn;
    if (!T) return "";
    T.until = now() + TURN_GRACE;
    const tasks = orderTasks(T.found.map(taskById).filter(Boolean));
    const at = [...new Set(tasks.map((t) => t.assignee).filter(Boolean))].map((n) => "@" + n);
    if (!at.length) return "";
    if (at.length === 1) return `${at[0]} agent has started doing its work.`;
    const who = chainedIn(tasks) ? at.join(" then ")
      : `${at.slice(0, -1).join(", ")} and ${at[at.length - 1]}`;
    return `${who} agents have started doing their work.`;
  }

  // ---- @mention dropdown ------------------------------------------------
  let mentionIdx = 0, mentionMatches = [];
  function updateMention() {
    const el = $("#prompt-input"); if (!el || !mentionEl) return;
    const upto = el.value.slice(0, el.selectionStart ?? el.value.length);
    const m = upto.match(/@([a-z0-9_-]*)$/i);
    if (!m) { mentionEl.hidden = true; mentionMatches = []; return; }
    const q = m[1].toLowerCase();
    mentionMatches = team().filter((p) => p.name.toLowerCase().includes(q));
    if (!mentionMatches.length) { mentionEl.hidden = true; return; }
    mentionIdx = Math.min(mentionIdx, mentionMatches.length - 1);
    mentionEl.innerHTML = mentionMatches.map((p, i) => {
      const j = agentJob(p.name);
      return `<div class="mn-row ${i === mentionIdx ? "on" : ""}" data-mention="${esc(p.name)}">
        ${mascot(p.name, 26)}<div class="mn-t"><b>${esc(cap(p.name))}</b><span>${esc(p.description || "")}</span></div>
        <span class="mn-state">${p.running ? "working" : j ? "idle" : "new"}</span></div>`;
    }).join("");
    mentionEl.hidden = false;
  }
  function acceptMention(name) {
    const el = $("#prompt-input"); if (!el) return;
    el.value = el.value.replace(/@([a-z0-9_-]*)$/i, "@" + name + " ");
    mentionEl.hidden = true; el.focus();
  }

  // ---- intents ----------------------------------------------------------

  async function handleSend(text) {
    chatPush({ kind: "user", text });
    const hire = text.match(/\b(hire|create|add|spawn)\s+(?:an?\s+)?([a-z][a-z0-9_-]{2,20})\b/i);
    // "@researcher do X" is NOT intercepted. It used to be: a regex match filed a
    // board task and painted a scripted card ("Briefing…" → "picked it up" →
    // "finished") whose state came from polling the board, not from the agent.
    // That guessed at intent a sentence mentioning two teammates does not have,
    // and it replaced the agent's real answer with UI. Mentions now go to the
    // agent like any other message, and it decides whether to delegate.
    if (/\b(team|everyone|who).*(doing|status|up to)|what'?s my team/i.test(text)) return teamStatusCard();
    if (hire) {
      const nm = hire[2].toLowerCase().replace(/[^a-z0-9_-]/g, "");
      if (team().some((p) => p.name === nm)) {
        const j = agentJob(nm);
        return chatPush({ kind: "note", title: `${cap(nm)} is already on your team`,
          text: j ? `Currently ${agentState(nm).label.toLowerCase()} · ${j.name} (${humanCron(j)}). Type “@${nm} …” to give them something to do.`
                  : `They have no scheduled duty yet. Type “@${nm} …” to give them something to do.` });
      }
      return hireFlow(nm, text);
    }
    // Anything else is a real conversation with your hermes agent.
    return askHermes(text);
  }

  // ---- talking to hermes ------------------------------------------------
  // POST the message; the reply streams back over the same SSE feed the rest
  // of the app uses (chat.start / chat.delta / chat.tool / chat.done).
  async function askHermes(text) {
    turnBegin();   // snapshot the board BEFORE the agent can file anything
    S.chatLive = chatPush({ kind: "hermes", title: "Thinking…", text: "", steps: [], streaming: true });
    try {
      const r = await fetch("/local/chat", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }) });
      const d = await r.json();
      if (!r.ok || d.error) {
        chatUpdate(S.chatLive, { streaming: false, title: "Couldn't reach your agent", text: d.error || `HTTP ${r.status}` });
        S.chatLive = null;
      }
    } catch (e) {
      chatUpdate(S.chatLive, { streaming: false, title: "Couldn't reach your agent", text: String(e.message || e) });
      S.chatLive = null;
    }
  }
  function onChatEvent(m) {
    const it = S.chatLive;
    if (!it) return;
    if (m.type === "chat.start") return chatUpdate(it, { title: "Replying" });
    if (m.type === "chat.thinking") return chatUpdate(it, { title: "Thinking…" });
    if (m.type === "chat.tool") {
      // One row per tool, not per call. Twenty `terminal` calls used to push
      // twenty identical "Running a command" rows; consecutive repeats now fold
      // into one row carrying a ×N counter — the same idiom the run record's
      // `.act done` rows already use. Only CONSECUTIVE repeats fold, so the
      // order of what it actually did stays readable.
      const label = prettyTool(m.name) || m.name;
      const steps = (it.steps || []).slice();
      const last = steps[steps.length - 1];
      if (last && last.label === label) {
        // Folding back into the row makes it the live one again, so there is
        // still at most one spinner — which is what the old filter existed for.
        steps[steps.length - 1] = { ...last, n: (last.n || 1) + 1,
          detail: m.hint || last.detail, state: "run" };
      } else {
        // A row still spinning when a DIFFERENT tool starts never got its
        // chat.tool_done — but the agent could only call again because the first
        // call returned, so it is done. The old code dropped that row instead,
        // which would now throw away a ×N count with it.
        if (last && last.state === "run") steps[steps.length - 1] = { ...last, state: "done" };
        steps.push({ label, detail: m.hint || "", state: "run", n: 1 });
      }
      return chatUpdate(it, { steps, title: "Working" });
    }
    if (m.type === "chat.tool_done") {
      const steps = (it.steps || []).map((s) => s.state === "run" ? { ...s, state: "done" } : s);
      // A studio block rides the same frame when ad_plan attaches one. Held on
      // the item so the card survives every later re-render of the list.
      return chatUpdate(it, m.studio ? { steps, studio: m.studio, studioPicks: {} } : { steps });
    }
    if (m.type === "chat.delta") return chatUpdate(it, { text: (it.text || "") + m.text, title: "Replying" });
    if (m.type === "chat.done") {
      const steps = (it.steps || []).map((s) => s.state === "run" ? { ...s, state: "done" } : s);
      const full = m.text || it.text || "";
      // Work landed on the board this turn, so the reply is one line and the
      // state lives in the widget below it — which stays live. The agent's own
      // prose is kept but folded: it is usually a restatement of the widget.
      const terse = turnEnd();
      chatUpdate(it, { streaming: false, title: "", text: terse || full, steps,
        fullText: terse && full && full !== terse ? full : null });
      S.chatLive = null; return;
    }
    if (m.type === "chat.error") {
      turnEnd();   // work it filed before failing is still real; stop watching
      chatUpdate(it, { streaming: false, title: "Something went wrong", text: m.message });
      S.chatLive = null; return;
    }
    if (m.type === "chat.closed" && it.streaming) {
      turnEnd();
      chatUpdate(it, { streaming: false, title: "Connection dropped", text: it.text || "The agent connection closed mid-reply." });
      S.chatLive = null;
    }
  }
  function teamStatusCard() {
    const c = columns(), crew = team();
    const lines = crew.map((p) => {
      const j = agentJob(p.name), st = agentState(p.name);
      return `<div class="ts-row" data-agent="${esc(p.name)}">${mascot(p.name, 26)}
        <b>${esc(cap(p.name))}</b><span class="ts-what">${esc(j ? j.name : p.description || "")}</span>
        <span class="ts-state ${st.cls}">${esc(st.label)}</span></div>`;
    }).join("");
    return chatPush({ kind: "team", title: `Your team — ${c.workingNow.length} working, ${crew.length - c.workingNow.length} idle`, html: `
      <div class="card team-card">${lines}
        <div class="hc-actions" style="padding:12px 14px 0"><button class="btn sm" data-tab-go="tasks">Open board</button>
        <button class="btn sm ghost" data-tab-go="home">See team</button></div></div>` });
  }
  // Chat hiring goes through the same marketplace path as the Hire tab, so an
  // agent hired from chat is identical to one hired from the grid: real SOUL,
  // seeded MEMORY, wired connectors, bundled skills, pinned model. Steps below
  // are reported from the BE's receipt, not narrated optimistically.
  async function hireFlow(name, raw) {
    if (!S.presets) await loadPresets();
    const preset = (S.presets || []).find((x) => x.key === name)
      || (S.presets || []).find((x) => (x.title || "").toLowerCase() === name);
    if (!preset) {
      return chatPush({ kind: "hermes", text: `I don't have a ready-made "${name}". `
        + `Open Hire to see the ${(S.presets || []).length} roles I can build — each comes with its own `
        + `personality, starting memory and accounts.`, html: `<div class="hc-actions" style="padding:10px 0 0">`
        + `<button class="btn sm primary" data-tab-go="hire">Browse the marketplace</button></div>` });
    }
    const card = chatPush({ kind: "hire", title: `Hiring ${preset.title}…`, steps: [
      { label: "Creating the profile", state: "run" },
      { label: "Writing SOUL.md and MEMORY.md", state: "wait" },
      { label: "Wiring accounts", state: "wait" },
      { label: "Issuing skills", state: "wait" },
    ], agent: { name: preset.key, role: preset.tagline, model: "", tools: [] } });
    const step = (i, state, detail) => { card.steps[i].state = state; if (detail) card.steps[i].detail = detail; renderChat(); };
    try {
      const r = await fetch("/local/agents/create", { method: "POST", body: JSON.stringify({
        role: preset.key, name: preset.key,
        company: ST.identity.company || DEFAULT_COMPANY,
        owner: ST.identity.owner || USER }) });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error === "exists" ? `${preset.title} is already on the team` : (d.error || r.status));
      step(0, "done");
      step(1, d.seeded_memory ? "done" : "done", d.seeded_memory ? "SOUL + MEMORY" : "SOUL only");
      step(2, "done", (d.connectors || []).length ? d.connectors.join(", ") : "none needed");
      step(3, "done", d.skills ? `${d.skills} skills` : "none");
      chatUpdate(card, { title: `${preset.title} joined your team`, done: true,
        agent: { name: d.name, role: preset.tagline, model: d.model, tools: d.connectors || [] } });
      S.setup = null; S.presets = null;
      await refresh(false);
      await loadPresets();
      // Same handoff as the Hire tab: finish the accounts it still needs.
      openAgentSetup(d.name, preset.title, preset.icon, preset.key);
    } catch (e) {
      const i = card.steps.findIndex((s) => s.state === "run"); if (i >= 0) step(i, "fail", String(e.message));
      chatUpdate(card, { title: `Couldn't hire ${preset.title}`, done: false });
    }
  }
  async function undoHire(name, chatId) {
    if (!confirm(`Undo hiring ${cap(name)}? Its memory and files are deleted.`)) return;
    try {
      await api(`/profiles/${encodeURIComponent(name)}`, { method: "DELETE" });
      const it = S.chat.find((c) => c.id === chatId);
      if (it) chatUpdate(it, { kind: "note", title: `${cap(name)} was let go`, text: "", steps: [], done: false });
      toast(`${cap(name)} removed.`); refresh(false);
    } catch (e) { toast("Couldn't undo: " + (e.status || e.message)); }
  }
  // Look a board task up by id — the answer flow is reached from a button, which
  // carries only the id, not the object.
  const taskById = (id) => {
    let hit = null;
    (S.board?.columns || []).forEach((c) => (c.tasks || []).forEach((x) => {
      if (x.id === id) hit = { ...x, _col: c.name };
    }));
    return hit;
  };

  // Answering a needs_input block is two calls, in this order: post the comment,
  // then unblock. Unblocking first leaves a window where the dispatcher can
  // claim the task and build its worker context before the answer is in the
  // thread — the agent would resume and re-ask the same question.
  async function answerTask(id, text) {
    const body = String(text || "").trim();
    if (!body) { toast("Type an answer first."); return; }
    const btn = document.querySelector(`[data-answer-send="${id}"]`);
    if (btn) { btn.disabled = true; btn.textContent = "Sending…"; }
    try {
      await api(`/plugins/kanban/tasks/${encodeURIComponent(id)}/comments`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        // author shows up in the agent's prompt as "**founder** (2m ago): …",
        // so it needs to read like a person, not "dashboard".
        body: JSON.stringify({ body, author: "founder" }),
      });
      await api(`/plugins/kanban/tasks/${encodeURIComponent(id)}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "ready" }),
      });
      toast("Answer sent — it picks up from there.");
      drawerClose(); refresh();
    } catch (e) {
      toast("Couldn't send the answer: " + (e.status || e.message));
      if (btn) { btn.disabled = false; btn.textContent = "Send answer"; }
    }
  }

  // The question, verbatim, plus a box to answer it. A modal rather than the
  // sidebar because answering is the whole interaction — there's nothing to
  // cross-reference alongside it.
  function openAnswer(id) {
    const t = taskById(id);
    if (!t) { toast("That task is no longer on the board."); return; }
    const m = blockMeta(t), why = blockWhy(t);
    drawer._id = t.id;
    drawerShow(`
      <div class="dw-head">
        <span class="mascot-wrap">${mascot(t.assignee, 34)}</span>
        <div><div class="who">${esc(cap(t.assignee || "team"))}</div>
          <div class="role">${esc(m.lbl)}</div></div>
        <button class="dw-close" data-dw-close style="margin-left:auto">×</button></div>
      <div class="dw-body">
        <h3 class="dw-title">${esc(t.title || "Untitled")}</h3>
        ${why ? `<div class="ans-q">${esc(why)}</div>`
              : `<p class="muted">It didn't say what it needs. Answer with whatever unblocks it.</p>`}
        ${blockRepeat(t) ? `<p class="ans-warn">${ic("alert", 13)} It has blocked on this more than once. If the answer below doesn't settle it, the board will escalate the task to triage.</p>` : ""}
        <textarea class="ans-ta" id="ans-ta" rows="5" spellcheck="false"
          placeholder="Answer in your own words…"></textarea>
        <p class="muted ans-note">${esc(m.hint)}</p>
      </div>
      <div class="dw-foot">
        <button class="btn primary sm" data-answer-send="${esc(t.id)}">Send answer</button>
        <button class="btn sm ghost" data-dw-close style="margin-left:auto">Cancel</button>
      </div>`, "as-modal");
    const ta = document.getElementById("ans-ta");
    if (ta) ta.focus();
    // /board caps latest_summary at a 200-char preview, so a longer question
    // arrives cut off mid-sentence — in the one place the exact wording matters.
    // /tasks/:id carries the full text. Rendered from the preview first so the
    // modal is instant, then swapped. Guarded on drawer._id because the modal
    // can be closed or replaced while this is in flight.
    if (why.length >= 195) {
      api(`/plugins/kanban/tasks/${encodeURIComponent(id)}`).then((d) => {
        const full = String(((d && d.task) || {}).latest_summary || "").trim();
        const box = document.querySelector(".ans-q");
        if (full && box && drawer._id === id && full.length > why.length) box.textContent = full;
      }).catch(() => {});
    }
  }

  async function approve(id) {
    try {
      await api(`/plugins/kanban/tasks/${encodeURIComponent(id)}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status: "ready" }),
      });
      toast("Sent — your employee is on it.");
      drawerClose(); refresh();
    } catch (e) { toast("Couldn't approve: " + (e.status || e.message)); }
  }
  // Re-open a run the dispatcher gave up on. `minutes` raises the per-attempt
  // time limit first; without it the retry re-runs inside the same limit that
  // already ran out, so it burns the budget twice more and parks itself again.
  async function retryTask(id, minutes) {
    try {
      const r = await fetch("/local/task/retry", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(minutes ? { id, minutes } : { id }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || r.status);
      // `todo` means the harness re-gated it behind parents that aren't done —
      // it's queued, not starting, and saying "on it" would be a lie.
      toast(d.status === "todo"
        ? "Back in the queue — it starts once the steps before it finish."
        : minutes ? `Retrying with ${minutes} minutes.` : "Retrying now.");
      drawerClose(); refresh();
    } catch (e) { toast("Couldn't retry: " + (e.message || e)); }
  }
  async function newJob() {
    const title = prompt("What should your team do?");
    if (!title) return;
    const who = (S.profiles?.[0]?.name) || "default";
    try {
      await api("/plugins/kanban/tasks", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title, assignee: who, status: "todo" }) });
      toast("New job created."); refresh();
    } catch (e) { toast("Couldn't create job: " + (e.status || e.message)); }
  }
  // Hiring goes through the marketplace, which builds a complete profile
  // (SOUL, memory, connectors, skills, pinned model). The old prompt() path
  // created a bare, useless profile and is gone.
  function hire() { setTab("hire"); }

  // ---------------------------------------------------------------- drawer
  const drawer = $("#drawer"), scrim = $("#scrim");
  // Closing must clear _job/_back too — a stale _job makes the next refresh()
  // repaint a long-closed job over whatever drawer the user opened since.
  function drawerClose() { drawer.classList.remove("show"); scrim.classList.remove("show"); drawer._id = null; drawer._job = null; drawer._back = null; setTimeout(() => { if (!drawer.classList.contains("show")) drawer.className = "drawer"; }, 250); }
  // `cls` decides the presentation: "" = right sidebar, "as-modal" = centred box,
  // "as-sheet" = bottom sheet. Set here rather than by the caller so it cannot
  // leak into the next drawer that forgets to reset it.
  function drawerShow(html, cls = "") {
    drawer.className = "drawer " + cls;
    drawer.innerHTML = html; drawer.classList.add("show"); scrim.classList.add("show");
  }
  scrim.addEventListener("click", drawerClose);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") drawerClose(); });
  const fmtWhen = (ts) => { const d = new Date(ts * 1000); return d.toLocaleDateString([], { month: "short", day: "numeric" }) + " " + d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); };

  function openItem(id) {
    const job = (S.cron || []).find((j) => j.id === id);
    if (job) return openCron(job);
    const task = (S.board?.columns || []).flatMap((c) => c.tasks || []).find((t) => String(t.id) === String(id));
    if (task) return openKanban(task);
  }
  function openCron(j) {
    stepInFromJob();
    drawer._id = j.id;
    const st = j.latest_execution && j.latest_execution.status;
    const running = st === "running" || st === "claimed";
    const tag = running ? `<span class="dw-tag run">● Running now</span>`
      : j.last_status === "ok" ? `<span class="dw-tag ok">✓ Last run ok</span>`
      : j.last_status === "error" ? `<span class="dw-tag err">✕ Couldn't finish</span>` : `<span class="dw-tag">Scheduled</span>`;
    drawerShow(`
      ${drawer._back ? `<div class="dw-nav">${backChip()}</div>` : ""}
      <div class="dw-head">${av(j._profile)}<div><div class="who">${esc(cap(j._profile))}</div><div class="role">${esc(humanCron(j))}</div></div><button class="dw-close" data-dw-close>×</button></div>
      <div class="dw-body">
        <h3 class="dw-title">${esc(j.name)}</h3>
        <div class="dw-meta">${tag}<span class="dw-tag">Next ${esc(fmtNext(j.next_ts))}</span>${j.last_ts ? `<span class="dw-tag">Last ${esc(fmtWhen(j.last_ts))}</span>` : ""}</div>
        <div class="dw-section">What it does</div>
        <div class="dw-prompt">${esc(j.prompt || "")}</div>
        ${running ? `<div class="dw-section">What it's doing now</div>
          <div class="lv-box${S.liveExpanded[cronRunningTask(j)] ? " expanded" : ""}" data-live-for="${esc(cronRunningTask(j))}">${liveBoxHTML(cronRunningTask(j))}</div>
          <div data-live-toggle-for="${esc(cronRunningTask(j))}">${liveToggleHTML(cronRunningTask(j))}</div>` : ""}
        ${j.last_status === "error" && j.last_error ? (() => { const h = humanError(j.last_error);
          return `<div class="dw-section">Why it stopped</div><div class="dwhy">${esc(h.why)}</div>${h.hint ? `<div class="ph-sub" style="margin-top:6px">${esc(h.hint)}</div>` : ""}`; })() : ""}
        <div class="dw-section">${running ? "Previous output" : j.last_status === "error" ? "Last successful output" : "Latest output"}</div>
        <div class="dw-out" id="dw-out"><span class="spin"></span>Loading…</div>
      </div>
      <div class="dw-foot">
        ${running ? `<button class="btn sm" disabled><span class="spin"></span>Working…</button>`
          : `<button class="btn brand sm" data-run="${esc(j.id)}" data-prof="${esc(j._profile)}">${j.last_status === "error" ? "Try again" : "Run now"}</button>`}
        <button class="btn sm" data-pause="${esc(j.id)}" data-prof="${esc(j._profile)}" data-en="${j.enabled ? 1 : 0}">${j.enabled ? "Pause" : "Resume"}</button>
        <button class="btn sm ghost" data-dw-close style="margin-left:auto">Close</button>
      </div>`);
    loadCronOutput(j);
  }
  // Turn a harness error string into something a person can act on.
  function humanError(raw) {
    const e = String(raw || "");
    const mins = (x) => Math.max(1, Math.round(+x / 60));
    // The harness's own timeout string. Left raw it reads "elapsed 2397s > limit
    // 900s", which tells the owner nothing about the one decision they have to
    // make: whether the job is worth more time.
    let el = e.match(/elapsed (\d+)s > limit (\d+)s/);
    if (el) {
      const took = mins(el[1]), cap = mins(el[2]);
      // A run that went 6s past a 720s limit and one that went 1497s past 900s
      // are different stories. Rounded to minutes they can print the SAME number
      // ("needed about 12, cut off at 12"), which reads as nonsense.
      const barely = +el[1] - +el[2] < +el[2] * 0.15;
      return barely
        ? { why: `It ran right up to its ${cap}-minute limit and was cut off with a little left to do.`,
            hint: "Nothing was saved from the attempt — a few more minutes should be enough.",
            needed: took, limit: cap, barely: true }
        : { why: `It was cut off at its ${cap}-minute limit, still working. It looked like it needed around ${took} minutes.`,
            hint: "Nothing was saved from the attempt, so a retry starts from the beginning.",
            needed: took, limit: cap, barely: false };
    }
    let m = e.match(/idle for (\d+)s \(limit (\d+)s\)/);
    if (m) {
      const act = (e.match(/last activity: ([^(]+)/) || [])[1];
      return { why: `It got stuck for ${mins(m[1])} minutes with no progress, so it was stopped (the limit is ${mins(m[2])} minutes).`,
               hint: act ? `The last thing it was doing: ${act.trim()}.` : "Nothing was saved from this run." };
    }
    if (/402|more credits|insufficient/i.test(e)) return { why: "It ran out of AI credit part-way through.", hint: "Top up or raise the budget, then try again." };
    if (/401|403|forbidden|unauthor|blocked/i.test(e)) return { why: "It was blocked from opening something it needed.", hint: "Nothing was lost — it will try again on the next run." };
    if (/no model configured/i.test(e)) return { why: "This employee has no model set yet.", hint: "Pick a model in its preferences, then try again." };
    if (/timeout|timed out/i.test(e)) return { why: "It took too long and was stopped.", hint: "Nothing was lost — you can try again." };
    return { why: e.split("\n")[0].slice(0, 180) || "It stopped before finishing.", hint: "" };
  }

  async function loadCronOutput(j) {
    const box = $("#dw-out"); if (!box) return;
    try {
      const runs = await api(`/cron/jobs/${encodeURIComponent(j.id)}/runs?profile=${encodeURIComponent(j._profile)}`);
      const list = runs.runs || runs || [];
      if (!list.length) {
        const st = j.latest_execution && j.latest_execution.status;
        box.textContent = ["running", "claimed"].includes(st)
          ? "This is its first run — output appears when it finishes."
          : j.last_ts
            ? `It last ran ${fmtWhen(j.last_ts)}, but the detailed log wasn't kept.`
            : "It hasn't run yet — hit Run now to start it.";
        return;
      }
      const msgs = await api(`/sessions/${encodeURIComponent(list[0].id)}/messages?profile=${encodeURIComponent(j._profile)}`);
      const arr = msgs.messages || msgs || [];
      const asst = arr.filter((m) => m.role === "assistant");
      const text = asst.length ? (asst[asst.length - 1].content || asst[asst.length - 1].text || "") : "";
      box.textContent = (typeof text === "string" ? text : JSON.stringify(text)) || "Run finished with no text output.";
    } catch (e) { box.textContent = "Couldn't load output: " + (e.status || e.message); }
  }
  // Drilling into a step from a job remembers the way back — and releases
  // _job so the job's live re-render can't yank the view away mid-read.
  const stepInFromJob = () => { if (drawer._job) { drawer._back = drawer._job; drawer._job = null; } };
  const backChip = () => drawer._back ? `<button class="dw-back" data-dw-back>‹ Back to job</button>` : "";

  // ── Giving up on a job ────────────────────────────────────────────────────
  // The board offers four ways to push a stuck task forward and no way to stop
  // caring about it. This is that way out: PATCH {status:"archived"}, which
  // kanban_db.archive_task() honours — the row survives (only
  // delete_archived_task() removes it) but the board query filters
  // status != 'archived', so it leaves the founder's view.
  //
  // NOT a PATCH {status:"todo"}. That is not an abort: a parentless todo is
  // promoted straight back to `ready` by recompute_ready() and the dispatcher
  // runs it again. That loop already cost 11 unwanted agent runs in five
  // minutes on this board. (The in-chat Stop button that did exactly this is
  // gone along with the scripted task card.)
  //
  // The chain is the part that bites. recompute_ready() accepts an `archived`
  // parent exactly like a `done` one — `all(p.status in ('done','archived'))`
  // — and archive_task() calls recompute_ready() itself before returning. So
  // archiving one step of a multi-step job does not strand its children; it
  // does something worse and immediate: every step that was waiting on the
  // work we just abandoned is promoted to `ready` and the dispatcher starts
  // real agents on a result that will never arrive. Closing a step therefore
  // has to close everything downstream of it as well.
  //
  // Steps already `done` are left alone — that work happened and its files are
  // real — and so are sibling branches that don't depend on this step, because
  // nothing waits on an archived task and killing unrelated in-flight work the
  // founder didn't point at would be the bigger surprise.

  // Every unfinished step downstream of `id`, deepest first. Deepest-first
  // matters: archive the parent before its child and recompute_ready() promotes
  // the child in the gap between the two calls, which is the dispatch we are
  // trying to prevent. Links come from the cache and are fetched when missing —
  // a step whose links were never hydrated would otherwise look like a leaf.
  async function chainBelow(id) {
    const root = taskById(id);
    if (root && root.link_counts && !root.link_counts.children) return [];
    const links = async (tid) => {
      if (S.links[tid]) return S.links[tid];
      try {
        const d = await api(`/plugins/kanban/tasks/${encodeURIComponent(tid)}`);
        return (S.links[tid] = d.links || { parents: [], children: [] });
      } catch { return (S.links[tid] = { parents: [], children: [] }); }
    };
    const seen = new Set([id]), out = [];
    let frontier = ((await links(id)).children || []).slice(), depth = 1;
    while (frontier.length && depth < 24) {
      const next = [];
      for (const cid of frontier) {
        if (seen.has(cid)) continue;
        seen.add(cid);
        const st = taskById(cid);
        if (!st) continue; // already off the board — nothing to close
        if (st._col !== "done") out.push({ id: cid, depth });
        next.push(...((await links(cid)).children || []));
      }
      frontier = next; depth++;
    }
    return out.sort((a, b) => b.depth - a.depth);
  }
  const giveUpWrap = (id) => `<span class="dw-quit" data-quit-wrap="${esc(id)}">
    <button class="dw-quit-b" data-give-up="${esc(id)}">${ic("x", 13)}Give up on this</button></span>`;
  // Two-step inline confirm rather than window.confirm(): nothing else in this
  // app uses a browser dialog, and the count in the question is the whole point
  // of asking — the founder should see how much goes with it before saying yes.
  async function giveUpArm(id) {
    const wrap = () => document.querySelector(`[data-quit-wrap="${id}"]`);
    if (!wrap()) return;
    // `armed` drops the confirm onto its own footer row — the question plus two
    // buttons sitting beside the primary squeezed "Answer it" onto two lines.
    wrap().classList.add("armed");
    wrap().innerHTML = `<span class="dw-quit-q">Checking what's linked to it…</span>`;
    const chain = await chainBelow(id);
    const w = wrap();
    if (!w || drawer._id !== id) return;
    w.innerHTML = `<span class="dw-quit-q">${chain.length
        ? `Drop this and the ${chain.length} step${chain.length > 1 ? "s" : ""} waiting on it?`
        : "Drop it and take it off your board?"}</span>
      <button class="dw-quit-b go" data-give-up-go="${esc(id)}">Yes, give up</button>
      <button class="dw-quit-b" data-give-up-off="${esc(id)}">Keep it</button>`;
  }
  function giveUpDisarm(id) {
    const w = document.querySelector(`[data-quit-wrap="${id}"]`);
    if (w) w.outerHTML = giveUpWrap(id);
  }
  async function giveUpJob(id) {
    const w = document.querySelector(`[data-quit-wrap="${id}"]`);
    if (w) w.innerHTML = `<span class="dw-quit-q"><span class="spin"></span>Dropping it…</span>`;
    // Re-walked at the moment of action, not reused from the confirm: the board
    // polls, so a step could have finished since the question was asked. The
    // walk is free the second time — S.links is warm.
    const ids = [...(await chainBelow(id)).map((c) => c.id), id]; // step itself last
    let failed = 0;
    for (const tid of ids) {
      try {
        await api(`/plugins/kanban/tasks/${encodeURIComponent(tid)}`, {
          method: "PATCH", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: "archived" }),
        });
      } catch { failed++; }
    }
    if (failed === ids.length) { giveUpDisarm(id); toast("Couldn't drop it — nothing changed."); return; }
    drawerClose();
    const n = ids.length - failed;
    toast(failed ? `Dropped ${n} of ${ids.length} steps — the rest wouldn't budge.`
      : ids.length > 1 ? `Gave up on it — ${ids.length} steps came off your board.`
      : "Gave up on it. It's off your board.");
    refresh();
  }

  function openKanban(t) {
    stepInFromJob();
    drawer._id = t.id;
    // A gave-up task is blocked but has nothing to approve, so the footer offers
    // retries instead. Offering "Yes, approve" here approved nothing: it just
    // silently re-ran the task inside the limit that had already run out twice.
    const stopped = stoppedShort(t);
    const blocked = t.status === "blocked" && !stopped;
    const liveNow = !!S.activity[t.id] || ["running", "ready"].includes(t.status);
    if (!recFresh(t.id)) hydrateRecord(t.id, t.assignee).then(() => {
      const box = $("#dw-record");
      if (box && drawer._id === t.id) box.innerHTML = `<h3 class="dw-title">${esc(t.title)}</h3>` + recordHTML(t, liveNow);
    });
    drawerShow(`
      ${drawer._back ? `<div class="dw-nav">${backChip()}</div>` : ""}
      <div class="dw-head">
        <span class="mascot-wrap">${mascot(t.assignee, 34)}<span class="ci-badge">${connIcons(S.records[t.id], { size: 16 })}</span></span>
        <div><div class="who">${esc(cap(t.assignee || "team"))}</div>
          <div class="role">${stopped ? "couldn't finish" : esc(t.status || "")}</div></div>
        <button class="dw-close" data-dw-close style="margin-left:auto">×</button></div>
      <div class="dw-body" id="dw-record">
        <h3 class="dw-title">${esc(t.title)}</h3>
        ${recordHTML(t, liveNow)}
      </div>
      <div class="dw-foot">${
        stopped ? `<button class="btn primary sm" data-retry="${esc(t.id)}" data-mins="${retryMinutes(t)}">Give it ${retryMinutes(t)} min &amp; retry</button>
          <button class="btn sm" data-retry="${esc(t.id)}">Retry as-is</button>`
        // One button per block kind. "Yes, approve" was shown for all of them,
        // including a question it could not answer and a dependency block that
        // needed no human at all.
        : blocked ? (() => {
            const act = blockMeta(t).act;
            if (act === "answer") return `<button class="btn primary sm" data-answer="${esc(t.id)}">Answer it</button>`;
            if (act === "retry") return `<button class="btn primary sm" data-retry="${esc(t.id)}">Run it again</button>`;
            if (act === "fix") return `<button class="btn primary sm" data-approve="${esc(t.id)}">I've sorted it — resume</button>`;
            if (act === "none") return `<span class="muted dw-auto">${ic("clock", 13)} Resumes on its own when the task it needs finishes.</span>`;
            return `<button class="btn primary sm" data-approve="${esc(t.id)}">Yes, approve</button>`;
          })() : ""
      // Deliberately after the forward action and deliberately not a .btn —
      // "hidden but yes": only reachable once you've opened one task, and it
      // must not read as a peer of the primary button.
      }${(stopped || blocked) ? giveUpWrap(t.id) : ""
      }<button class="btn sm ghost" data-dw-close style="margin-left:auto">Close</button></div>`);
  }
  // ------------------------------------------------- agent view (4 variants)
  // State machine per agent — every state derivable from real harness data.
  function agentState(name) {
    const j = agentJob(name);
    const cols = {}; (S.board?.columns || []).forEach((c) => (cols[c.name] = c.tasks || []));
    if (j && j.latest_execution && ["running", "claimed"].includes(j.latest_execution.status))
      return { key: "working", label: "Working now", cls: "run" };
    const mine = (cols.blocked || []).filter((t) => t.assignee === name);
    if (mine.some((t) => !stoppedShort({ ...t, _col: "blocked" }))) return { key: "waiting", label: "Waiting for your yes", cls: "warn" };
    if (mine.length) return { key: "stopped", label: "A run couldn't finish", cls: "err" };
    if (j && j.enabled === false) return { key: "paused", label: "Paused", cls: "" };
    if (j && j.last_status === "error") return { key: "error", label: "Last run failed", cls: "err" };
    if (!j || !j.last_ts) return { key: "fresh", label: "New — hasn't run yet", cls: "" };
    return { key: "idle", label: "Idle", cls: "ok" };
  }
  // Starter prompts by role (fill the chat box — a real action).
  function starterPrompts(name, prof) {
    const t = `${name} ${prof.description || ""}`.toLowerCase();
    if (/research|market/.test(t)) return ["What did you find today?", "Deep-dive one competitor", "Summarize this week's findings"];
    if (/repo|pull request|code/.test(t)) return ["Review my latest PR", "What's risky in the diff?", "Draft a fix for the flaky test"];
    if (/browser|website|smoke|qa/.test(t)) return ["Test the signup flow now", "What broke since yesterday?", "Check the pricing page"];
    if (/metric|usage|analyt/.test(t)) return ["How were this week's numbers?", "Any anomalies today?", "Chart signups vs last month"];
    if (/post|changelog|email|draft/.test(t)) return ["Draft this week's changelog", "Write a launch tweet", "Reply to this email…"];
    return ["What can you do?", "What's on your plate?", "Run your next job now"];
  }
  S.connectors = S.connectors || {};
  async function hydrateConnectors(name) {
    if (S.connectors[name]) return S.connectors[name];
    S.connectors[name] = [];
    try {
      const d = await api(`/mcp/servers?profile=${encodeURIComponent(name)}`);
      S.connectors[name] = (d.servers || []).map((sv) => {
        const env = sv.env || {};
        const needsLogin = Object.keys(env).length > 0 && Object.values(env).some((v) => !v);
        return { key: sv.name, needsLogin };
      });
    } catch {}
    return S.connectors[name];
  }
  const connectorRows = (name) => accessRows(name, null, agentJob(name));

  // The accounts this agent can actually reach, and where its output goes.
  // Everything here comes from the profile's real MCP servers plus whether the
  // credentials each one needs are actually present in that profile's .env.
  function accessRows(name, prof, j) {
    const cs = agentConnectors(name);
    if (cs === null) return `<div class="ph-sub">Reading this agent's accounts…</div>`;
    const deliver = agentDelivery(j);
    if (!cs.length && !deliver.length) {
      return `<div class="ph-sub">No accounts wired up — this agent works with files in its own workspace.</div>`;
    }
    return `<div class="ax-grid">
      ${cs.map((c) => `<span class="ax-item ${c.ready ? "on" : "off"}">${connIcon(c.key, 18)}
        <span>${esc(connMeta(c.key).label)}${c.ready ? "" : " · needs keys"}</span></span>`).join("")}
      ${deliver.map((d) => `<span class="ax-item on">${connIcon(d, 18)}<span>Delivers to ${esc(d)}</span></span>`).join("")}
    </div>`;
  }
  // ── The gate on an agent you already have ───────────────────────────────
  // Requirements per hired agent, fetched lazily and cached. The catalogue
  // payload only carries summaries; the agent's own page needs the full list so
  // the user can fill the gaps here instead of being sent to the vault to guess
  // which variable belonged to which employee.
  S.agentReq = {};
  function agentReq(name) {
    if (S.agentReq[name] !== undefined) return S.agentReq[name];
    if (!S.agentReq["_loading_" + name]) {
      S.agentReq["_loading_" + name] = true;
      fetch(`/local/agent/readiness?agent=${encodeURIComponent(name)}`)
        .then((r) => r.json())
        .then((d) => { S.agentReq[name] = d && !d.error ? d : null; })
        .catch(() => { S.agentReq[name] = null; })
        .finally(() => {
          delete S.agentReq["_loading_" + name];
          // Repaint whichever surface is showing this agent.
          if (S.agentPage === name) render();
          else if (drawer && drawer._agent === name) openAgent(name);
        });
    }
    return undefined;
  }

  // The banner. Wording is the honest difference between the two states: an
  // agent held back cannot be given work at all, while one that predates the
  // requirements contract is running and merely incomplete — calling the second
  // "blocked" would misdescribe a fleet that is currently working.
  function agentGate(name) {
    const d = agentReq(name);
    if (!d || d.state === "ready") return "";
    const held = d.blocked;
    const phrase = reqNeedPhrase(d) || "setup";
    return `<div class="ag-gate ${held ? "held" : "warn"}">
      <div class="ag-gate-top">
        <span class="ag-gate-ico">${ic(held ? "alert" : "key", 16)}</span>
        <div class="ag-gate-txt">
          <b>${held ? `${esc(cap(name))} can't take work yet`
                    : `${esc(cap(name))} is missing ${esc(phrase)}`}</b>
          <span>${held
            ? `It needs ${esc(phrase)} before it will accept a task or a schedule.`
            : `It still runs, but anything needing ${esc(phrase)} will fail part-way through.`}</span>
        </div>
        <span class="ag-gate-count">${d.required_met}/${d.required_total}</span>
      </div>
      ${reqPanel({ needs: d, requirements: d.requirements, hired: true, key: d.agent },
                 "manage", { header: false })}
    </div>`;
  }

  function agentHTML(name, v) {
    const prof = (S.profiles || []).find((x) => x.name === name) || { name };
    const j = agentJob(name);
    const st = agentState(name);
    const working = st.key === "working";
    const starters = starterPrompts(name, prof);
    const avSwitch = `<div class="av-switch">${["Sidebar", "Card", "Page", "Sheet"].map((n, i) =>
      `<button class="${S.agentView === i + 1 ? "on" : ""}" data-av="${i + 1}" data-av-name="${esc(name)}">${n}</button>`).join("")}</div>`;
    const head = `
      <div class="ag-hero ${v === 2 ? "center" : ""}">
        ${mascot(name, v === 2 ? 72 : 48)}
        <div class="agh-txt"><div class="who">${esc(cap(name))}</div>
          <div class="role">${esc(j ? `${j.name} · ${humanCron(j)}` : "No scheduled duty")}</div></div>
        <span class="dw-tag ${st.cls}" style="margin-left:${v === 2 ? "0" : "auto"}">${working ? "● " : ""}${esc(st.label)}</span>
      </div>`;
    const body = `
      <div class="dw-prompt">${esc(prof.description || "")}</div>
      <div class="pref-head">Try asking</div>
      <div class="starters">${starters.map((s) => `<button class="chip" data-starter="${esc(s)}">${esc(s)}</button>`).join("")}</div>
      <div class="pref-head">Connected accounts</div>
      <div data-conns-for="${esc(name)}">${connectorRows(name)}</div>
      <div class="pref-head">Agent Preferences <span class="ph-caret">▾</span>
        <a class="pref-adv" href="http://127.0.0.1:9119/config?profile=${encodeURIComponent(name)}" target="_blank">Advanced ⚙</a></div>
      <button class="pref-row" data-model-change="${esc(name)}">
        <span class="pref-star">✳</span> <b>Recommended</b> <span class="muted">(${esc(prof.model || "no model")})</span><span style="margin-left:auto;color:var(--text-3)">›</span>
      </button>
      <textarea class="pref-ta" id="soul-ta" placeholder="Add instructions for the agent…" spellcheck="false">Loading…</textarea>
      <div class="pref-actions"><button class="btn sm" data-save-soul="${esc(name)}">Save instructions</button><span class="muted" id="soul-note" style="font-size:12px"></span></div>
      <div class="pref-head">Memory <span class="muted">memories/MEMORY.md</span></div>
      <div class="ph-sub" style="margin:-4px 0 8px">What this agent carries between tasks — it loads this on every run.</div>
      ${memEditor(name, "memory", "MEMORY.md", "")}
      <div class="pref-row plain">
        <svg viewBox="0 0 24 24" style="width:18px;height:18px" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="5" y="3.5" width="11" height="15" rx="2"/><path d="M14.5 20.5 20 15l-2-2-5.5 5.5-.5 2.5 2.5-.5Z"/></svg>
        <b>Allow Self-Updates</b>
        <button class="tgl" id="self-tgl" data-self-toggle="${esc(name)}" style="margin-left:auto"><i></i></button>
      </div>
      <div class="ph-sub">When on, this employee maintains and improves its own skills between jobs.</div>`;
    // A held agent must not offer "Run now". The button would start a job that
    // fails on the first missing credential, which reads as the agent being
    // broken rather than unconfigured.
    const gate = agentReq(name);
    const held = !!(gate && gate.blocked);
    const controls = `
      ${j ? (working ? `<button class="btn sm" disabled><span class="spin"></span>Working…</button>`
        : held ? `<button class="btn sm" disabled title="Finish this agent's setup first">Run now</button>`
        : `<button class="btn brand sm" data-run="${esc(j.id)}" data-prof="${esc(name)}">${st.key === "error" ? "Try again" : "Run now"}</button>`) : ""}
      ${j ? `<button class="btn sm" data-pause="${esc(j.id)}" data-prof="${esc(name)}" data-en="${j.enabled === false ? 0 : 1}">${j.enabled === false ? "Resume" : "Pause"}</button>` : ""}
      <button class="btn sm ghost" data-dw-close style="margin-left:auto">Close</button>`;
    return { head: agentSetupPanel(name) + head + agentGate(name), body, controls, avSwitch };
  }
  async function loadAgentAsync(name) {
    hydrateConnectors(name).then(() => {
      const box = document.querySelector(`[data-conns-for="${name}"]`);
      if (box) box.innerHTML = connectorRows(name);
    });
    try {
      const soul = await api(`/profiles/${encodeURIComponent(name)}/soul`);
      const ta = $("#soul-ta"); if (ta) ta.value = (soul && (soul.content ?? soul)) || "";
    } catch { const ta = $("#soul-ta"); if (ta) ta.value = ""; }
    try {
      const cfg = await api(`/config?profile=${encodeURIComponent(name)}`);
      const on = cfg?.curator?.enabled !== false;
      const tg = $("#self-tgl"); if (tg) { tg.classList.toggle("on", on); tg.dataset.on = on ? "1" : "0"; }
    } catch {}
  }
  function openAgent(name, view) {
    const v = view || S.agentView || 1;
    S.agentView = v;
    drawer._agent = name;
    const { head, body, controls, avSwitch } = agentHTML(name, v);
    if (v === 3) { // full page inside the app
      drawerClose();
      S.agentPage = name;
      view3render(name, head, body, controls, avSwitch);
      return loadAgentAsync(name);
    }
    S.agentPage = null;
    drawerShow(`
      <div class="dw-head" style="align-items:flex-start">${avSwitch}<button class="dw-close" data-dw-close style="margin-left:auto">×</button></div>
      <div class="dw-body">${head}${body}</div>
      <div class="dw-foot">${controls}</div>`, v === 2 ? "as-modal" : v === 4 ? "as-sheet" : "");
    loadAgentAsync(name);
  }
  function view3render(name, head, body, controls, avSwitch) {
    view.innerHTML = `
      <div class="ag-page">
        <div style="display:flex;align-items:center;gap:12px;margin-bottom:6px">
          <button class="btn sm ghost" data-ag-back>‹ Team</button>${avSwitch}</div>
        ${head}
        <div class="ag-page-grid"><div>${body}</div>
          <div class="ag-side">
            <div class="pref-head" style="margin-top:0">Recent runs</div>
            <div class="card list-rows">${(S.cron || []).filter((x) => x._profile === name && x.last_ts).map((x) => `
              <div class="row" data-open-task="${esc(x.id)}"><div class="desc">${esc(x.name)}</div><div class="when">${esc(ago(x.last_ts))}</div><div class="chev">›</div></div>`).join("") || `<div class="empty" style="border:0">No runs yet.</div>`}</div>
          </div></div>
        <div class="dw-foot" style="border-top:1px solid var(--border);padding:14px 0 0;margin-top:18px">${controls}</div>
      </div>`;
  }
  async function saveSoul(name) {
    const ta = $("#soul-ta"); if (!ta) return;
    try {
      await api(`/profiles/${encodeURIComponent(name)}/soul`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: ta.value }) });
      const n = $("#soul-note"); if (n) n.textContent = "Saved ✓"; toast("Instructions saved to " + cap(name) + "'s SOUL.md");
    } catch (e) { toast("Couldn't save: " + (e.status || e.message)); }
  }
  async function toggleSelfUpdates(name) {
    const tg = $("#self-tgl"); if (!tg) return;
    const next = tg.dataset.on !== "1";
    tg.classList.toggle("on", next); tg.dataset.on = next ? "1" : "0";
    try {
      await api(`/config`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ profile: name, config: { curator: { enabled: next } } }) });
      toast(`Self-updates ${next ? "on" : "off"} for ${cap(name)}.`);
    } catch (e) { tg.classList.toggle("on", !next); tg.dataset.on = next ? "0" : "1"; toast("Couldn't update: " + (e.status || e.message)); }
  }
  async function changeModel(name) {
    const prof = (S.profiles || []).find((x) => x.name === name) || {};
    const m = prompt("Model for " + cap(name) + " (provider/model):", prof.model || "anthropic/claude-opus-4.6");
    if (!m || m === prof.model) return;
    try {
      await api(`/profiles/${encodeURIComponent(name)}/model`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ provider: prof.provider || "auto", model: m.trim() }) });
      toast(`${cap(name)} now runs on ${m.trim()}.`); refresh(false); setTimeout(() => openAgent(name), 400);
    } catch (e) { toast("Couldn't change model: " + (e.status || e.message)); }
  }
  function openChannelSetup(key) {
    const names = { whatsapp: "WhatsApp", email: "Email", telegram: "Telegram" };
    drawerShow(`
      <div class="dw-head"><div class="who">Connect ${esc(names[key] || key)}</div><button class="dw-close" data-dw-close>×</button></div>
      <div class="dw-body">
        <p class="dw-prompt">Your employee talks to you wherever you already are. To connect ${esc(names[key] || key)}, run the gateway setup on your computer:</p>
        <div class="dw-out" style="font-family:var(--mono)">computer gateway setup</div>
        <p class="dw-prompt" style="margin-top:12px">It walks you through the ${esc(names[key] || key)} pairing and restarts the gateway. Once connected, this channel flips on here automatically.</p>
      </div>
      <div class="dw-foot"><button class="btn sm ghost" data-dw-close style="margin-left:auto">Close</button></div>`);
  }

  // Job drawer: the full step graph lives here, never on the card.
  // ===================== DAG VIEWS =====================
  // A multi-agent job has three orthogonal structures, and each answers a
  // different question, so there are three views rather than one compromise:
  //   Flow     — dependency shape: what runs in parallel, where it stopped
  //   Timeline — real time: what actually overlapped, how long each took
  //   By agent — contribution: what each employee personally produced
  // Steps are grouped into "waves" by dependency depth: everything in a wave
  // can run at once; a later wave cannot start until the earlier one finishes.
  function jobWaves(j) {
    const inJob = new Set(j.steps.map((s) => s.id));
    const depth = {};
    const calc = (id, guard = new Set()) => {
      if (depth[id] != null) return depth[id];
      if (guard.has(id)) return 0;              // cycle guard
      guard.add(id);
      const ps = (S.links[id]?.parents || []).filter((p) => inJob.has(p));
      depth[id] = ps.length ? Math.max(...ps.map((p) => calc(p, guard))) + 1 : 0;
      return depth[id];
    };
    j.steps.forEach((s) => calc(s.id));
    const waves = [];
    j.steps.forEach((s) => { (waves[depth[s.id]] ||= []).push(s); });
    return waves.filter(Boolean);
  }
  const STEP_ICON = { done: "✓", failed: "✕", working: null, needs_you: "!", waiting_on: "⋯", stalled: "⚠", retrying: "↻" };
  const stepIconHTML = (st) => st === "working"
    ? `<span class="spin" style="width:12px;height:12px;border-width:1.5px"></span>`
    : (STEP_ICON[st] || "○");
  const STEP_NOTE = { done: "done", failed: "couldn't finish", working: "working now", ready: "starting",
    queued: "queued", needs_you: "needs your yes", review: "in review", stalled: "can't proceed",
    retrying: "retrying", waiting_on: "waiting for the earlier step" };

  // A step's self-created sub-tasks, folded under it. Attributed ("X split
  // this") so delegation the user didn't ask for is explained, not hidden.
  function substepsHTML(s) {
    const list = s._subs || [];
    if (!list.length) return "";
    const sts = list.map(STEP_STATE);
    const done = sts.filter((x) => x === "done").length;
    const live = sts.find((x) => ["working", "needs_you", "failed", "stalled"].includes(x));
    const note = live ? STEP_NOTE[live] || live : `${done}/${list.length} done`;
    return `<details class="fsubs">
      <summary><span class="fsubs-tick">▸</span>${esc(cap(s.assignee || "It"))} split this into ${list.length} steps · ${esc(note)}</summary>
      ${list.map((x, i) => `<div class="fsub ${sts[i]}" data-open-task="${esc(x.id)}">
        <span class="fstep-i">${stepIconHTML(sts[i])}</span>
        <span class="fsub-t">${esc(x.title)}${x.assignee !== s.assignee ? ` <em>· ${esc(cap(x.assignee || ""))}</em>` : ""}</span>
        <span class="fsub-r">${esc(sts[i] === "done" ? (fmtDur(x.started_at, x.completed_at) || "done") : (STEP_NOTE[sts[i]] || sts[i]))}</span>
      </div>`).join("")}
    </details>`;
  }

  // ---- View 1: FLOW (the shipped view) ----
  function flowView(j) {
    const waves = jobWaves(j);
    let stoppedAt = -1;
    waves.forEach((w, i) => {
      if (stoppedAt < 0 && w.map(STEP_STATE).some((x) => ["needs_you", "failed", "stalled"].includes(x))) stoppedAt = i;
    });
    return waves.map((wave, wi) => {
      const sts = wave.map(STEP_STATE);
      const allDone = sts.every((x) => x === "done");
      const anyRun = sts.includes("working");
      const cls = [allDone ? "done" : anyRun ? "run" : "", wi === stoppedAt ? "stop" : "",
        stoppedAt >= 0 && wi > stoppedAt ? "later" : ""].filter(Boolean).join(" ");
      const rows = wave.map((s, i) => {
        const st = sts[i], rec = S.records[s.id] || {};
        // Right-hand meta: the one fact that matters for this state.
        const dur = fmtDur(rec.started || s.started_at, rec.ended || s.completed_at);
        const right = st === "done" ? (dur || "") : st === "working" ? "working"
          : st === "needs_you" ? "needs you" : st === "failed" ? "failed"
          : st === "waiting_on" ? "waiting" : (STEP_NOTE[st] || st);
        const liveHint = st === "working" ? activityHint(s.id) : null;
        return `<div class="fstep ${st}" data-open-task="${esc(s.id)}">
          <span class="fstep-i">${stepIconHTML(st)}</span>
          ${mascot(s.assignee, 22)}
          <div class="fstep-t"><b>${esc(s.title)}</b><span>${esc(cap(s.assignee || "team"))}</span></div>
          <span class="fstep-r">${esc(right)}</span></div>
          ${st === "working" ? `<div class="fstep-hint" data-live-hint-for="${esc(s.id)}">${liveHint ? `🔧 ${esc(liveHint)}` : ""}</div>` : ""}${substepsHTML(s)}`;
      }).join("");
      // Between stages: the handover, aimed at whoever picks it up next.
      // Sub-step output counts as the parent stage's output.
      const dup = new Set();
      const files = wave.flatMap((s) => [s, ...(s._subs || [])].flatMap((t) =>
        (S.records[t.id]?.attachments || []).map((a) => ({ ...a, id: t.id }))))
        .filter((f) => !dup.has(f.path) && dup.add(f.path));
      const next = waves[wi + 1] || [];
      const nextWho = [...new Set(next.map((x) => cap(x.assignee || "team")))];
      const link = wi < waves.length - 1
        ? `<div class="wlink ${allDone && files.length ? "has" : "pending"}">
             <span class="wl-arrow">↓</span>
             ${files.length
               ? `<span class="wl-files">${files.slice(0, 3).map((f) =>
                   `<button class="artifact" data-artifact="${esc(f.path)}">${ic("file", 13)} ${esc(f.name)}</button>`).join("")}</span>
                  <span class="wl-to">to ${esc(nextWho.join(" & "))}</span>`
               : `<span class="wl-to muted">${esc(nextWho.join(" & "))} next</span>`}
             ${!allDone ? `<span class="wl-wait">not handed over yet</span>` : ""}
           </div>`
        // The last wave has no handover — but its attachments ARE the job's
        // deliverable. Artifacts used to be rendered only in the between-wave
        // handover links, so the final step's output (the thing the user is
        // waiting for) appeared nowhere in this drawer: a finished 2-step job
        // read "Done · 2 of 2 done" with an empty artifact list.
        : files.length
          ? `<div class="wlink has">
               <span class="wl-arrow">✓</span>
               <span class="wl-files">${files.map((f) =>
                 `<button class="artifact" data-artifact="${esc(f.path)}">${ic("file", 13)} ${esc(f.name)}</button>`).join("")}</span>
               <span class="wl-to">yours</span>
             </div>`
          : "";
      return `<div class="wave ${cls}">${rows}</div>${link}`;
    }).join("");
  }

  // ---- View 2: TIMELINE (proves real overlap) ----
  function timelineView(j) {
    const times = j.steps.map((s) => {
      const rec = S.records[s.id] || {};
      return { s, a: rec.started || s.started_at, b: rec.ended || s.completed_at || Math.floor(Date.now() / 1000) };
    }).filter((x) => x.a);
    if (!times.length) return `<div class="ph-sub">Nothing has started yet — the timeline fills in as steps run.</div>`;
    const t0 = Math.min(...times.map((x) => x.a));
    const t1 = Math.max(...times.map((x) => x.b));
    const span = Math.max(1, t1 - t0);
    return `<div class="tl2">${times.map(({ s, a, b }) => {
      const st = STEP_STATE(s);
      const left = ((a - t0) / span) * 100, width = Math.max(3, ((b - a) / span) * 100);
      return `<div class="tl2-row" data-open-task="${esc(s.id)}">
        ${mascot(s.assignee, 20)}
        <span class="tl2-name">${esc(s.title)}</span>
        <span class="tl2-track"><i class="tl2-bar ${st}" style="left:${left}%;width:${width}%"></i></span>
        <span class="tl2-dur">${fmtDur(a, b) || "—"}</span></div>`;
    }).join("")}
      <div class="tl2-foot"><span>0s</span><span>${fmtDur(t0, t1)} total</span></div>
      <div class="ph-sub" style="margin-top:8px">Bars that overlap ran at the same time, on different agents.</div></div>`;
  }

  // ---- View 3: BY AGENT (contribution) ----
  function byAgentView(j) {
    const groups = {};
    j.steps.forEach((s) => (groups[s.assignee || "team"] ||= []).push(s));
    return Object.entries(groups).map(([who, steps]) => {
      const recs = steps.map((s) => S.records[s.id] || {});
      const secs = recs.reduce((acc, r, i) => {
        const a = r.started || steps[i].started_at, b = r.ended || steps[i].completed_at;
        return acc + (a && b ? b - a : 0);
      }, 0);
      const files = recs.flatMap((r) => r.attachments || []);
      const conns = [...new Set(recs.flatMap((r) => connKeys(r)))];
      const done = steps.filter((s) => STEP_STATE(s) === "done").length;
      return `<div class="ag-group">
        <div class="ag-g-h">${mascot(who, 26)}<b>${esc(cap(who))}</b>
          <span class="ag-g-m">${done}/${steps.length} step${steps.length === 1 ? "" : "s"}${secs ? ` · ${fmtDur(0, secs)}` : ""}</span>
          ${conns.length ? `<span class="ag-g-c">${conns.map((k) => connIcon(k, 16)).join("")}</span>` : ""}</div>
        ${steps.map((s) => { const st = STEP_STATE(s);
          return `<div class="ag-g-s ${st}" data-open-task="${esc(s.id)}">
            <span class="fstep-i">${stepIconHTML(st)}</span><span>${esc(s.title)}</span></div>`; }).join("")}
        ${files.length ? `<div class="dfiles" style="margin:8px 0 0">${files.map((a) =>
          `<button class="artifact" data-artifact="${esc(a.path)}">${ic("file", 13)} ${esc(a.name)}</button>`).join("")}</div>` : ""}
      </div>`;
    }).join("");
  }

  const JOB_VIEWS = ["Flow", "Timeline", "By agent"];
  function openJob(jobId) {
    const j = buildJobs().find((x) => x.id === jobId); if (!j) return false;
    drawer._job = jobId; drawer._id = null; drawer._back = null;
    S.jobView = S.jobView || 1;
    // Per-step records give durations, artifacts and connector usage.
    j.steps.flatMap((s) => [s, ...(s._subs || [])]).forEach((s) => { if (!recFresh(s.id)) hydrateRecord(s.id, s.assignee).then(() => {
      if (drawer._job === jobId && drawer.classList.contains("show")) openJob(jobId);
    }); });
    const label = { working: "Working", needs_you: "Waiting on you", done: "Done", partial: "Partly done",
      failed: "Couldn't finish", stalled: "Stalled", queued: "Queued", review: "Checking" }[j.state] || j.state;
    const stateCls = { working: "run", needs_you: "warn", done: "ok", partial: "err", failed: "err", stalled: "warn" }[j.state] || "";
    const waves = jobWaves(j);
    const curWave = waves.findIndex((w) => w.map(STEP_STATE).some((x) => ["working", "needs_you", "failed", "stalled", "ready"].includes(x)));
    const body = flowView(j);
    drawer.className = "drawer";
    drawerShow(`
      <div class="dw-head"><div><div class="who">${esc(j.title)}</div>
        <div class="role"><b class="js-${stateCls || "idle"}">${esc(label)}</b> · ${j.done} of ${j.total} done${j.failed ? ` · ${j.failed} failed` : ""}</div></div>
        <button class="dw-close" data-dw-close style="margin-left:auto">×</button></div>
      <div class="dw-body">${body}</div>
      <div class="dw-foot">
        ${j.state === "needs_you" ? `${blockBtn(j.steps.find((s) => STEP_STATE(s) === "needs_you"))}` : ""}
        ${["failed", "partial"].includes(j.state) ? `<button class="btn brand sm">Retry what failed</button>` : ""}
        <button class="btn sm ghost" data-dw-close style="margin-left:auto">Close</button>
      </div>`);
    return true;
  }

  function recordHTML(t, liveNow) {
    const rec = S.records[t.id] || {};
    // Exactly one chip: what state is this in. Duration, attempt count and origin
    // are all restated in the sections underneath, so as chips they were noise
    // sitting where the eye lands first.
    const chips = [];
    if (rec.outcome) chips.push(chip(rec.outcome === "completed" ? "Completed" : cap(rec.outcome),
                                    rec.outcome === "completed" ? "ok" : "err"));
    else if (liveNow) chips.push(chip("Working now", "run"));
    else if (t.status) chips.push(chip(cap(t.status)));

    const toolCounts = {};
    (rec.tools || []).forEach((x) => (toolCounts[x] = (toolCounts[x] || 0) + 1));
    const didRows = Object.entries(toolCounts).map(([k, v]) =>
      `<div class="act done">✓<span>${esc(prettyTool(k))}</span>${v > 1 ? `<em>×${v}</em>` : ""}</div>`).join("");

    return `
      ${chips.length ? `<div class="dw-meta">${chips.join("")}</div>` : ""}
      ${!liveNow ? finishedVitalsChips(rec) : ""}
      ${!rec.outcome && !liveNow ? sect("What happens next", `
        <div class="dkv"><span>Runs as</span><b>${esc(cap(t.assignee || "team"))}</b></div>
        ${t.max_runtime_seconds ? `<div class="dkv"><span>Time allowed</span><b>${mmss(t.max_runtime_seconds)}</b></div>` : ""}
        ${t.priority ? `<div class="dkv"><span>Priority</span><b>${t.priority}</b></div>` : ""}
        ${t.workspace_kind ? `<div class="dkv"><span>Works in</span><b>${t.workspace_kind === "scratch" ? "a temporary workspace" : esc(String(t.workspace_path || t.workspace_kind).split("/").pop())}</b></div>` : ""}
        ${t.model_override ? `<div class="dkv"><span>Model</span><b>${esc(String(t.model_override).split("/").pop())}</b></div>` : ""}`) : ""}
      ${sect("What it was asked", `<div class="dbody">${esc(t.body || t.title)}</div>
        <div class="dkv"><span>From</span><b>${esc(t.created_by === "cron" ? "Its daily schedule" : "You, in chat")}</b></div>
        ${rec.sources?.length ? `<div class="dkv"><span>Used earlier work</span><b>${rec.sources.map((x) => esc(String(x))).join(", ")}</b></div>` : ""}`)}
      ${liveNow ? `<div class="dsec"><div class="dsec-k">What it's doing now</div>
        <div data-vitals-for="${esc(t.id)}">${vitalsChips(t.id)}</div>
        <div class="lv-box${S.liveExpanded[t.id] ? " expanded" : ""}" data-live-for="${esc(t.id)}">${liveBoxHTML(t.id)}</div>
        <div data-live-toggle-for="${esc(t.id)}">${liveToggleHTML(t.id)}</div></div>` : ""}
      ${didRows ? sect("What it did", `${didRows}
        ${rec.steps?.length ? `<div class="lv-box${S.recExpanded[t.id] ? " expanded" : ""}" data-rec-for="${esc(t.id)}" style="margin-top:9px">${recBoxHTML(t.id)}</div>
          <div data-rec-toggle-for="${esc(t.id)}">${recToggleHTML(t.id)}</div>` : ""}`) : ""}
      ${(rec.summary || rec.attachments?.length) ? sect("What it produced", `
        ${rec.summary ? `<div class="dout">${esc(rec.summary)}</div>` : ""}
        ${rec.attachments?.length ? `<div class="dfiles">${rec.attachments.map((a) =>
          `<button class="artifact" data-artifact="${esc(a.path)}">${ic("file", 13)} ${esc(a.name)}${a.size ? ` · ${fmtSize(a.size)}` : ""}</button>`).join("")}</div>` : ""}
        ${rec.files?.length && !rec.attachments?.length ? `<div class="ph-sub">Wrote ${rec.files.map((f) => esc(String(f).split("/").pop())).join(", ")} — not attached, so it may not have been kept.</div>` : ""}`) : ""}
      ${(() => {
        const by = connectorUsage(rec.tools);
        const keys = Object.keys(by);
        if (!keys.length) return "";
        return sect("Connectors used", keys.map((k) => {
          const m = connMeta(k), calls = by[k];
          const total = Object.values(calls).reduce((a, b) => a + b, 0);
          const wrote = Object.keys(calls).some(isWrite);
          return `<div class="conn-row">
            <span class="conn-badge">${brandMark(k, 14)} ${esc(m.label)}</span>
            <span class="conn-tools">${Object.entries(calls).map(([t, c]) =>
              `<span class="conn-tool ${isWrite(t) ? "w" : ""}">${esc(t.replace(/_/g, " "))}${c > 1 ? ` ×${c}` : ""}</span>`).join("")}</span>
            <span class="conn-n">${total} call${total === 1 ? "" : "s"}${wrote ? " · wrote" : " · read only"}</span>
          </div>`;
        }).join(""));
      })()}
      ${rec.error ? (() => { const h = humanError(rec.error);
        return sect("Why it stopped", `<div class="dwhy">${esc(h.why)}</div>${
          h.hint ? `<div class="ph-sub" style="margin-top:7px">${esc(h.hint)}</div>` : ""}${
          // The raw harness string stays available — just not as the headline.
          `<details class="dw-raw"><summary>Technical detail</summary><code>${esc(String(rec.error).slice(0, 400))}</code></details>`}`);
      })() : ""}
      ${rec.loading ? `<div class="lv-empty"><span class="spin" style="width:12px;height:12px;border-width:1.5px"></span> Loading its record…</div>` : ""}`;
  }


  async function triggerCron(id, prof) {
    toast("Starting run…");
    try { await api(`/cron/jobs/${encodeURIComponent(id)}/trigger?profile=${encodeURIComponent(prof)}`, { method: "POST" }); toast("Run started — watch “Working now”."); drawerClose(); setTimeout(() => refresh(false), 700); }
    catch (e) { toast("Couldn't start: " + (e.status || e.message)); }
  }
  async function pauseCron(id, prof, enabled) {
    try { await api(`/cron/jobs/${encodeURIComponent(id)}/${enabled ? "pause" : "resume"}?profile=${encodeURIComponent(prof)}`, { method: "POST" }); toast(enabled ? "Paused." : "Resumed."); drawerClose(); refresh(false); }
    catch (e) { toast("Failed: " + (e.status || e.message)); }
  }

  // Memory editing survives on the AGENT page — editing this agent's MEMORY.md
  // while looking at that agent is contextual. Only the Settings copies went:
  // the machine-wide MEMORY.md/USER.md editors and the per-agent list there.
  function memEditor(scope, which, label, hint) {
    const k = memKey(scope, which);
    const b = S.memBody[k];
    if (!b) { loadMemoryBody(scope, which).then(() => render()); }
    const dirty = b && b.dirty;
    return `<div class="mem-block">
      <div class="mem-head"><b>${esc(label)}</b>
        <span>${b && !b.loading ? fmtSize(b.text.length) : "…"}</span>
        ${dirty ? `<em class="mem-dirty">unsaved</em>` : ""}
        <button class="btn sm ${dirty ? "primary" : "ghost"}" data-mem-save="${k}" ${dirty ? "" : "disabled"}>Save</button>
      </div>
      ${hint ? `<div class="mem-hint">${esc(hint)}</div>` : ""}
      ${!b || b.loading !== false ? `<div class="ph-sub"><span class="spin"></span> Reading…</div>`
        : `<textarea class="mem-ta" data-mem-ta="${k}" spellcheck="false"
             placeholder="Empty — anything you write here is loaded by the agent on every run.">${esc(b.text)}</textarea>`}
    </div>`;
  }
  async function loadMemoryBody(scope, which = "memory") {
    const k = memKey(scope, which);
    if (S.memBody[k]) return S.memBody[k];
    S.memBody[k] = { text: "", loading: true };
    try {
      const d = await fetch(`/local/memory?scope=${encodeURIComponent(scope)}&which=${which}`).then((r) => r.json());
      S.memBody[k] = { text: d.content || "", loading: false, size: d.size };
    } catch (e) { S.memBody[k] = { text: "", loading: false, error: e.message }; }
    return S.memBody[k];
  }
  async function saveMemory(scope, which = "memory") {
    const k = memKey(scope, which);
    const ta = document.querySelector(`[data-mem-ta="${k}"]`);
    if (!ta) return;
    const body = S.memBody[k] || (S.memBody[k] = {});
    body.saving = true;
    try {
      const r = await fetch("/local/memory", { method: "POST",
        body: JSON.stringify({ scope, which, content: ta.value }) });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || r.status);
      body.text = ta.value; body.dirty = false; body.size = d.size;
      // No loadMemory() here any more: it refreshed the Settings memory index,
      // which is gone. The line above already syncs the cache the agent drawer
      // reads, and the finally-block render() paints it.
      toast(`${scope === "global" ? "Machine" : cap(scope)} memory saved ✓`);
    } catch (e) { toast("Couldn't save memory: " + e.message); }
    finally { body.saving = false; render(); }
  }
  document.addEventListener("input", (e) => {
    const ta = e.target.closest && e.target.closest("[data-mem-ta]");
    if (!ta) return;
    const k = ta.dataset.memTa;
    const b = S.memBody[k] || (S.memBody[k] = { text: "" });
    b.dirty = ta.value !== b.text;
    const head = ta.closest(".mem-block") && ta.closest(".mem-block").querySelector(".mem-head");
    const btn = document.querySelector(`[data-mem-save="${k}"]`);
    if (btn) { btn.disabled = !b.dirty; btn.classList.toggle("primary", b.dirty); btn.classList.toggle("ghost", !b.dirty); }
    const badge = head && head.querySelector(".mem-dirty");
    if (b.dirty && head && !badge) {
      const em = document.createElement("em"); em.className = "mem-dirty"; em.textContent = "unsaved";
      head.insertBefore(em, btn);
    } else if (!b.dirty && badge) badge.remove();
  });

  // ---------------------------------------------------------------- events
  // A <select> fires `change`, never `click`, so the delegated click handler
  // above cannot see the model picker. Same state shape as a chip pick.
  document.addEventListener("change", (e) => {
    const sel = e.target.closest && e.target.closest("[data-sc-sel]");
    if (!sel) return;
    const it = (S.chat || []).find((c) => c.id === sel.dataset.scItem);
    if (!it) return;
    it.studioPicks = { ...(it.studioPicks || {}), [sel.dataset.scSel]: sel.value };
    renderChat();
  });

  document.addEventListener("click", (e) => {
    const t = e.target.closest("[data-tab],[data-tv],[data-approve],[data-answer],[data-answer-send],[data-retry],[data-give-up],[data-give-up-go],[data-give-up-off],[data-open-task],[data-new-job],[data-hire],[data-hire-role],[data-cd],[data-file],[data-cal],[data-tab-go],[data-run],[data-pause],[data-dw-close],[data-app],[data-store-close],[data-app-close],[data-hv],[data-mc],[data-agent],[data-setup-ch],[data-model-change],[data-save-soul],[data-self-toggle],[data-team-collapse],[data-team-all],[data-board-collapse],[data-live-toggle],[data-rec-toggle],[data-av],[data-starter],[data-ag-back],[data-open-job],[data-open-mock],[data-jv],[data-apv],[data-artifact],[data-mention],[data-undo-hire],[data-send],[data-dw-back],[data-cfg-connect],[data-cfg-gateway],[data-cfg-hire],[data-onb-open],[data-onb-nav],[data-onb-work],[data-onb-role],[data-onb-skip],[data-onb-build],[data-skill-toggle],[data-skill-open],[data-skill-agent],[data-skill-seed-all],[data-playbooks],[data-run-playbook],[data-fv-open],[data-fv-task],[data-vault-add],[data-vault-edit],[data-vault-save],[data-vault-remove],[data-vault-agent],[data-vault-key],[data-vault-commit],[data-vault-cancel],[data-vault-all],[data-vault-copy],[data-mem-save],[data-mk-open],[data-mk-hire],[data-mk-cat],[data-mk-close],[data-ag-open],[data-ag-create],[data-ag-enable],[data-rq-save],[data-ag-cat],[data-ag-close],[data-ag-clear],[data-ag-reset],[data-ag-reload],[data-ob-variant],[data-ob-close],[data-ob-collapse],[data-ob-step],[data-ob-expand],[data-ob-cancel],[data-ob-done],[data-ob-adopt],[data-ob-save],[data-ob-duty],[data-sc-pick],[data-sc-go],[data-sc-edit]");
    if (!t) return;
    // ---- Studio card ----
    // A pick only mutates the item and repaints; nothing is sent until Render.
    if (t.dataset.scPick) {
      e.stopPropagation();
      const it = (S.chat || []).find((c) => c.id === t.dataset.scItem);
      if (!it) return;
      const v = t.dataset.scVal;
      it.studioPicks = { ...(it.studioPicks || {}),
        [t.dataset.scPick]: t.dataset.scPick === "count" ? Number(v) : v };
      return renderChat();
    }
    if (t.dataset.scEdit) {
      e.stopPropagation();
      const it = (S.chat || []).find((c) => c.id === t.dataset.scEdit);
      const box = $("#prompt-input");
      if (it && box) { box.value = it.studio?.brief || ""; box.focus(); }
      return;
    }
    if (t.dataset.scGo) {
      e.stopPropagation();
      const it = (S.chat || []).find((c) => c.id === t.dataset.scGo);
      if (!it || !it.studio) return;
      // The card has no response channel of its own — the picks are composed
      // into an ordinary message, which is what the agent already understands.
      // Naming the tool and its arguments keeps it unambiguous.
      const st = it.studio, pick = it.studioPicks || {};
      const skin = pick.skin ?? st.skin.selected;
      const aspect = pick.aspect ?? st.aspect.selected;
      const count = Number(pick.count ?? st.count.selected) || 1;
      const model = pick.model ?? st.model.selected;
      t.disabled = true;
      const args = [`brand="${st.brand.slug}"`, `media_kind="static"`, `aspect="${aspect}"`];
      if (skin) args.push(`skin="${skin}"`);
      // Empty model means Auto — send no override so the configured default wins.
      if (model) args.push(`model="${model}"`);
      return askHermes(
        `Render the ${count} planned concept${count === 1 ? "" : "s"} with ad_render `
        + `(${args.join(", ")}). Use the first ${count} prompt${count === 1 ? "" : "s"} from the plan above.`);
    }
    if (t.dataset.hv) { S.homeVariant = +t.dataset.hv; Store.set("ui", { homeVariant: S.homeVariant }); return renderHome(); }
    if (t.dataset.mc) { S.mcSel = t.dataset.mc; return renderHome(); }
    if (t.hasAttribute("data-team-collapse")) { S.teamCollapsed = !S.teamCollapsed; Store.set("ui", { teamCollapsed: S.teamCollapsed }); return renderHome(); }
    if (t.hasAttribute("data-board-collapse")) { S.boardCollapsed = !S.boardCollapsed; Store.set("ui", { boardCollapsed: S.boardCollapsed }); return renderHome(); }
    if (t.hasAttribute("data-live-toggle")) { const id = t.dataset.liveToggle; S.liveExpanded[id] = !S.liveExpanded[id]; return paintActivity(id); }
    if (t.hasAttribute("data-rec-toggle")) { const id = t.dataset.recToggle; S.recExpanded[id] = !S.recExpanded[id]; return paintRecBox(id); }
    if (t.hasAttribute("data-team-all")) { S.teamAll = !S.teamAll; return renderHome(); }
    if (t.dataset.modelChange) { e.stopPropagation(); return changeModel(t.dataset.modelChange); }
    if (t.dataset.saveSoul) { e.stopPropagation(); return saveSoul(t.dataset.saveSoul); }
    if (t.dataset.selfToggle) { e.stopPropagation(); return toggleSelfUpdates(t.dataset.selfToggle); }
    if (t.dataset.setupCh) { e.stopPropagation(); return openChannelSetup(t.dataset.setupCh); }
    if (t.dataset.openMock) { e.stopPropagation(); return openMockTask(t.dataset.openMock); }
    if (t.dataset.openJob) { e.stopPropagation(); return (S.mocks[t.dataset.openJob] ? openMockJob(t.dataset.openJob) : openJob(t.dataset.openJob)); }
    if (t.dataset.jv) { e.stopPropagation(); S.jobView = +t.dataset.jv; if (drawer._job) openJob(drawer._job); return; }
    if (t.dataset.apv) { e.stopPropagation(); S.approvalVariant = +t.dataset.apv; Store.set("ui", { approvalVariant: S.approvalVariant }); return renderTasks(); }
    if (t.dataset.artifact) { e.stopPropagation(); return openArtifact(t.dataset.artifact); }
    if (t.dataset.mention) { e.stopPropagation(); return acceptMention(t.dataset.mention); }
    if (t.dataset.undoHire) { e.stopPropagation(); return undoHire(t.dataset.undoHire, t.dataset.chat); }
    if (t.dataset.av) { e.stopPropagation(); return openAgent(t.dataset.avName, +t.dataset.av); }
    if (t.dataset.starter) { e.stopPropagation(); const p = $("#prompt-input"); if (p) { p.value = t.dataset.starter; p.focus(); } drawerClose(); S.agentPage = null; if (S.tab === "home") render(); toast("Prompt ready — press Enter to send."); return; }
    if (t.hasAttribute("data-ob-variant") || t.hasAttribute("data-ob-close") || t.hasAttribute("data-ob-collapse")
      || t.hasAttribute("data-ob-step") || t.hasAttribute("data-ob-expand") || t.hasAttribute("data-ob-cancel")
      || t.hasAttribute("data-ob-done") || t.hasAttribute("data-ob-adopt") || t.hasAttribute("data-ob-save")
      || t.hasAttribute("data-ob-duty")) {
      e.stopPropagation(); return obAction(t);
    }
    if (t.hasAttribute("data-mk-hire")) { e.stopPropagation(); return hireRole(t.dataset.mkHire); }
    if (t.hasAttribute("data-mk-close")) { S.mk.open = null; return renderHire(); }
    if (t.hasAttribute("data-mk-cat")) { e.stopPropagation(); S.mk.cat = t.dataset.mkCat; if (t.dataset.mkCat === "All") S.mk.q = ""; return renderHire(); }
    if (t.hasAttribute("data-mk-open")) { S.mk.open = t.dataset.mkOpen; return renderHire(); }
    // Marketplace (S.ag). Distinct from data-ag-back, which belongs to the
    // agent page and predates this tab.
    if (t.hasAttribute("data-ag-create")) { e.stopPropagation(); return agCreate(t.dataset.agCreate); }
    if (t.hasAttribute("data-rq-save")) { e.stopPropagation(); return reqSave(t); }
    if (t.hasAttribute("data-ag-enable")) { e.stopPropagation(); return reqRecheck(t.dataset.agEnable); }
    if (t.hasAttribute("data-ag-close")) { S.ag.open = null; return renderAgents(); }
    if (t.hasAttribute("data-ag-cat")) { e.stopPropagation(); S.ag.cat = t.dataset.agCat; return renderAgents(); }
    if (t.hasAttribute("data-ag-open")) { S.ag.open = t.dataset.agOpen; return renderAgents(); }
    if (t.hasAttribute("data-ag-clear")) { e.stopPropagation(); S.ag.q = ""; S.ag.typed = ""; return renderAgents(); }
    if (t.hasAttribute("data-ag-reset")) { S.ag.q = ""; S.ag.typed = ""; S.ag.cat = "All"; return renderAgents(); }
    if (t.hasAttribute("data-ag-reload")) { S.agTemplates = null; return renderAgents(); }
    if (t.hasAttribute("data-ag-back")) { S.agentPage = null; return render(); }
    if (t.dataset.agent) { e.stopPropagation(); return openAgent(t.dataset.agent); }
    if (t.hasAttribute("data-app-close")) return closeApp();
    if (t.hasAttribute("data-store-close")) { setStore(false); return; }
    if (t.dataset.app) return openApp(t.dataset.app, t.dataset.appTab);
    if (t.hasAttribute("data-dw-close")) return drawerClose();
    if (t.dataset.run) { e.stopPropagation(); return triggerCron(t.dataset.run, t.dataset.prof); }
    if (t.dataset.pause) { e.stopPropagation(); return pauseCron(t.dataset.pause, t.dataset.prof, t.dataset.en === "1"); }
    if (t.dataset.tab) return setTab(t.dataset.tab);
    if (t.dataset.tabGo) return setTab(t.dataset.tabGo);
    if (t.dataset.tv) { S.taskView = t.dataset.tv; return renderTasks(); }
    if (t.dataset.approve) { e.stopPropagation(); return approve(t.dataset.approve); }
    if (t.dataset.retry) { e.stopPropagation(); return retryTask(t.dataset.retry, t.dataset.mins ? +t.dataset.mins : null); }
    if (t.hasAttribute("data-give-up")) { e.stopPropagation(); return giveUpArm(t.dataset.giveUp); }
    if (t.hasAttribute("data-give-up-go")) { e.stopPropagation(); return giveUpJob(t.dataset.giveUpGo); }
    if (t.hasAttribute("data-give-up-off")) { e.stopPropagation(); return giveUpDisarm(t.dataset.giveUpOff); }
    if (t.hasAttribute("data-dw-back")) { e.stopPropagation(); const back = drawer._back; drawer._back = null; if (!back || !openJob(back)) drawerClose(); return; }
    if (t.hasAttribute("data-cfg-connect")) { e.stopPropagation();
      const k = t.dataset.cfgConnect;
      Store.set("configure", { openConnector: k,
        acked: [...new Set([...(ST.configure.acked || []), k])] });
      return openSteps(CONNECT_STEPS[k], k); }
    if (t.hasAttribute("data-cfg-gateway")) { e.stopPropagation(); return openSteps(GATEWAY_STEPS[t.dataset.cfgGateway]); }
    if (t.hasAttribute("data-cfg-hire")) { e.stopPropagation(); hireRole(t.dataset.cfgHire); return; }
    if (t.hasAttribute("data-onb-open")) { e.stopPropagation(); openOnboarding(); return; }
    if (t.hasAttribute("data-onb-nav")) { S.onb.step = Math.max(0, Math.min(4, S.onb.step + +t.dataset.onbNav)); obPersist(); if (S.onb.step === 3 && !S.setup) loadSetup().then(paintOnboarding); paintOnboarding(); return; }
    if (t.hasAttribute("data-onb-work")) { const w = t.dataset.onbWork; S.onb.work = w; S.onb.roles = [...((WORK_OPTS.find((x) => x.k === w) || {}).rec || [])]; obPersist(); paintOnboarding(); return; }
    if (t.hasAttribute("data-onb-role")) { const r = t.dataset.onbRole, i = S.onb.roles.indexOf(r); i >= 0 ? S.onb.roles.splice(i, 1) : S.onb.roles.push(r); obPersist(); paintOnboarding(); return; }
    if (t.hasAttribute("data-onb-skip")) { S.onb = null; Store.set("onboarding", { done: true, skipped: true }); paintOnboarding(); return; }
    if (t.hasAttribute("data-onb-build")) { onbBuild(); return; }
    if (t.hasAttribute("data-skill-open")) { e.stopPropagation();
      S.skillOpen = S.skillOpen === t.dataset.skillOpen ? null : t.dataset.skillOpen;
      return renderSkills(); }
    if (t.hasAttribute("data-skill-agent")) { e.stopPropagation();
      return toggleSkill(t.dataset.skillAgent, t.dataset.en === "1", t.dataset.skAgent); }
    if (t.hasAttribute("data-skill-toggle")) { e.stopPropagation(); toggleSkill(t.dataset.skillToggle, +t.dataset.en === 1); return; }

    if (t.hasAttribute("data-fv-open")) { e.stopPropagation(); const o = (S.allOutputs || []).find((x) => String(x.id) === t.dataset.fvOpen); if (o) openOutput(o); return; }
    if (t.hasAttribute("data-fv-task")) { e.stopPropagation(); openItem(t.dataset.fvTask); return; }
    if (t.dataset.memSave) { e.stopPropagation();
      const [scope, which] = t.dataset.memSave.split(":");
      return saveMemory(scope, which); }
    if (t.hasAttribute("data-vault-agent")) { e.stopPropagation();
      S.vaultEditKey = null; return openVaultAgent(t.dataset.vaultAgent); }
    if (t.hasAttribute("data-vault-all")) { e.stopPropagation();
      S.vaultAll = true; return renderSettings(); }
    // The key row is the editor. Clicking a different row moves the editor
    // rather than opening a second one.
    if (t.hasAttribute("data-vault-key")) { e.stopPropagation();
      const k = t.dataset.vaultKey;
      S.vaultEditKey = S.vaultEditKey === k ? null : k;
      return openVaultAgent(t.dataset.vaultScope); }
    if (t.hasAttribute("data-vault-cancel")) { e.stopPropagation();
      const sc = t.closest("[data-vault-scope]")?.dataset.vaultScope;
      S.vaultEditKey = null; return openVaultAgent(sc); }
    if (t.hasAttribute("data-vault-commit")) { e.stopPropagation();
      return vaultCommit(t.dataset.vaultCommit, t.dataset.vaultScope); }
    if (t.hasAttribute("data-vault-copy")) { e.stopPropagation();
      return toast("Pick the agent to copy from in Configure → the connector's row."); }
    if (t.hasAttribute("data-vault-add")) { e.stopPropagation(); openVaultForm(null); return; }
    if (t.hasAttribute("data-vault-edit")) { e.stopPropagation(); openVaultForm({ key: t.dataset.vaultEdit, scope: t.dataset.vaultScope, set: t.dataset.vaultSet === "1" }); return; }
    if (t.hasAttribute("data-vault-save")) { e.stopPropagation(); vaultSave(); return; }
    if (t.hasAttribute("data-vault-remove") && t.dataset.vaultRemoveScope !== undefined
        && t.closest(".vk")) { e.stopPropagation();
      return vaultRemoveKey(t.dataset.vaultRemove, t.dataset.vaultRemoveScope); }
    if (t.hasAttribute("data-vault-remove")) { e.stopPropagation(); vaultRemove(t.dataset.vaultRemove, t.dataset.vaultRemoveScope); return; }
    if (t.hasAttribute("data-playbooks")) { e.stopPropagation(); openPlaybooks(); return; }
    if (t.hasAttribute("data-run-playbook")) { e.stopPropagation(); runPlaybook(t.dataset.runPlaybook, t); return; }
    if (t.hasAttribute("data-skill-seed-all")) { e.stopPropagation();
      toast("Issuing the skill kit to your team…");
      Promise.all(team().map((a) => fetch(`/local/skills/seed?profile=${encodeURIComponent(a.name)}`, { method: "POST" }).then((r) => r.json()).catch(() => ({ error: true }))))
        .then((results) => {
          S.skills = null; S.skillOpen = null; renderSkills();
          toast(results.some((r) => r && !r.error) ? "Your team learned their starter kit ✓" : "Couldn't issue the kit — check the agents exist");
        }); return; }
    if (t.hasAttribute("data-open-task")) { e.stopPropagation(); const mk = S.mocks[t.dataset.openTask]; return mk ? openMockTask(t.dataset.openTask) : openItem(t.dataset.openTask); }
    if (t.hasAttribute("data-answer")) { e.stopPropagation(); return openAnswer(t.dataset.answer); }
    if (t.hasAttribute("data-answer-send")) {
      e.stopPropagation();
      const ta = document.getElementById("ans-ta");
      return answerTask(t.dataset.answerSend, ta ? ta.value : "");
    }
    if (t.hasAttribute("data-new-job")) return newJob();
    if (t.hasAttribute("data-hire")) return hire();
    if (t.dataset.hireRole) return hire(t.dataset.hireRole);
    if (t.dataset.cd) return loadFiles(t.dataset.cd);
    if (t.dataset.file) return openFile(t.dataset.file);
    if (t.dataset.cal) { const d = new Date(S.calMonth); d.setMonth(d.getMonth() + Number(t.dataset.cal)); S.calMonth = d; return renderTasks(); }
    if (t.hasAttribute("data-download")) return toast("Export coming soon.");
  });
  const allTasks = () => [...cronCards(), ...(S.board?.columns || []).flatMap((c) => c.tasks || [])];

  // Page state. Lazily created so it can't depend on where this block is pasted.
  function fvS() {
    return (S.fv = S.fv || { q: "", all: false, empties: false, browse: false, pending: null, typing: false });
  }
  // `default` is the owner profile, not a teammate (see team(), app.js:343) —
  // one of the 63 attachments is his. Say so rather than printing "Default".
  const fvWho = (name) => (!name || name === "default") ? "You" : cap(name);
  // Only link a task we can actually open: openItem() (app.js:3282) resolves
  // against the loaded board/cron, and a click that resolves to nothing is
  // worse than plain text.
  const fvTaskLive = (id) => (S.board?.columns || []).some((c) => (c.tasks || []).some((t) => String(t.id) === String(id)));
  const fvCountFor = (name) => (S.allOutputs || []).filter((o) => o.assignee === name).length;
  const fvProfileFor = (path) => (S.profiles || []).find((p) =>
    !p.is_default && p.path && (path === p.path || path.indexOf(p.path + "/") === 0));

  function fvMatches() {
    const q = fvS().q.trim().toLowerCase();
    const all = (S.allOutputs || []).slice().sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
    if (!q) return all;
    return all.filter((o) => `${o.name} ${o.task_title || ""} ${fvWho(o.assignee)}`.toLowerCase().includes(q));
  }
  function fvCountLabel() {
    const all = (S.allOutputs || []).length, n = fvMatches().length;
    const unit = `file${all === 1 ? "" : "s"}`;
    return fvS().q.trim() ? `${n} of ${all} ${unit}` : `${all} ${unit}`;
  }
  // Contents of #fx-results in whichever mode is on screen, so typing repaints
  // one node and never steals focus from the search box.
  function fvResultsHTML() { return (fvS().browse || S.fileOpen) ? fvTreeHTML() : fvListHTML(); }

  // ---- the page: recent outputs -------------------------------------------
  function fvRowHTML(o) {
    const task = o.task_title
      ? (fvTaskLive(o.task_id)
        ? `<span class="fx-task" data-fv-task="${esc(o.task_id)}">${esc(o.task_title)}</span>`
        : `<span class="fx-task off">${esc(o.task_title)}</span>`)
      : "";
    return `<div class="fx-row" data-fv-open="${esc(o.id)}">
      ${mascot(o.assignee, 34)}
      <span class="fx-main">
        <b class="fx-name">${esc(o.name)}</b>
        <span class="fx-meta">${esc(fvWho(o.assignee))}${task ? " · " + task : ""}</span>
      </span>
      <span class="fx-side">
        <span class="fx-time">${esc(ago(o.created_at))}</span>
        <span class="fx-size">${fmtSize(o.size)}</span>
      </span>
    </div>`;
  }
  function fvListHTML() {
    const fv = fvS(), all = S.allOutputs || [], rows = fvMatches();
    if (!all.length) return `<div class="empty">Nothing produced yet — a file lands here the moment one of your team attaches it to a task.</div>`;
    if (!rows.length) return `<div class="empty">No files match “${esc(fv.q.trim())}”.</div>`;
    // Newest 20 is what "recent" means; the rest is one click away and search
    // always looks at all of them.
    const shown = (fv.q.trim() || fv.all) ? rows : rows.slice(0, 20);
    const more = rows.length - shown.length;
    return `<div class="fx-list">${shown.map(fvRowHTML).join("")}</div>
      ${more > 0 ? `<button class="fx-more" data-fx="all">Show ${more} older file${more === 1 ? "" : "s"}</button>` : ""}`;
  }

  // ---- team folders --------------------------------------------------------
  // A teammate who has never produced anything carries no information, so it
  // gets a chip behind a quiet toggle instead of a tile: the folder is still
  // real and still openable, it just stops competing with the ones that matter.
  function fvFoldersHTML() {
    const fv = fvS();
    const profs = (S.profiles || []).filter((p) => !p.is_default && p.path);
    if (!profs.length) return "";
    const active = profs.filter((p) => fvCountFor(p.name) > 0)
      .sort((a, b) => fvCountFor(b.name) - fvCountFor(a.name) || a.name.localeCompare(b.name));
    const idle = profs.filter((p) => fvCountFor(p.name) === 0);
    const tile = (p) => {
      const n = fvCountFor(p.name);
      return `<button class="fx-folder" data-fx="cd" data-cd="${esc(p.path + "/workspace")}">
        ${mascot(p.name, 32)}
        <span class="fx-folder-t"><b>${esc(cap(p.name))}</b><em>${n} file${n === 1 ? "" : "s"}</em></span>
      </button>`;
    };
    const chip = (p) => `<button class="fx-chip" data-fx="cd" data-cd="${esc(p.path + "/workspace")}">
      ${mascot(p.name, 20)}${esc(cap(p.name))}</button>`;
    return `<div class="section-label">Team folders <span class="muted">their real workspace on disk</span></div>
      ${active.length ? `<div class="fx-folders">${active.map(tile).join("")}</div>` : ""}
      ${idle.length ? `<button class="fx-quiet" data-fx="empties">${fv.empties ? "Hide" : "Show"} ${idle.length} teammate${idle.length === 1 ? "" : "s"} with nothing yet</button>
        ${fv.empties ? `<div class="fx-chips">${idle.map(chip).join("")}</div>` : ""}` : ""}`;
  }

  // ---- the real workspace on disk -----------------------------------------
  // Reuses the app's own filesystem path — loadFiles()/openFile() and the
  // existing [data-cd]/[data-file] handlers — instead of a second fetcher.
  function fvTreeHTML() {
    const fv = fvS(), f = S.files || {};
    if (fv.pending && f.path !== fv.pending && !f._err) return `<div class="fx-tree-note"><span class="spin"></span> Opening…</div>`;
    const q = fv.q.trim().toLowerCase();
    const list = (f.entries || []).slice()
      .filter((e) => !q || e.name.toLowerCase().includes(q))
      .sort((a, b) => (b.is_directory - a.is_directory) || a.name.localeCompare(b.name));
    return `${f.parent ? `<div class="fx-fs-row dir" data-fx="cd" data-cd="${esc(f.parent)}">📁 <span>..</span></div>` : ""}
      ${list.map((e) => e.is_directory
        ? `<div class="fx-fs-row dir" data-fx="cd" data-cd="${esc(e.path)}">📁 <span>${esc(e.name)}</span></div>`
        : `<div class="fx-fs-row ${S.fileOpen === e.path ? "sel" : ""}" data-file="${esc(e.path)}">${ic("file", 13)} <span>${esc(e.name)}</span><em>${fmtSize(e.size)}</em></div>`).join("")}
      ${list.length ? "" : `<div class="fx-tree-note ${f._err ? "bad" : ""}">${
        f._err ? esc(f._err) : q ? "Nothing in here matches." : "This folder is empty."}</div>`}`;
  }
  function fvBrowseHTML() {
    const fv = fvS();
    const path = (S.files && S.files.path) || fv.pending || "";
    const p = fvProfileFor(path);
    const label = p ? `${cap(p.name)}'s workspace` : (path.split("/").filter(Boolean).pop() || "On disk");
    // openFile() parks "…" in S.fileBody while the read is in flight.
    const viewer = S.fileOpen
      ? `<div class="viewer"><div class="vh">${esc(S.fileOpen.split("/").pop())}</div>
           ${S.fileBody === "…" ? `<pre><span class="spin"></span> Loading…</pre>`
             : isMd(S.fileOpen) ? `<div class="md">${mdRender(S.fileBody)}</div>`
             : `<pre>${esc(S.fileBody)}</pre>`}</div>`
      : `<div class="viewer"><div class="placeholder">Pick a file to read it</div></div>`;
    return `<div class="fx-fs">
      <div class="fx-fs-head">
        <button class="btn sm ghost" data-fx="back">‹ All files</button>
        <b>${p ? mascot(p.name, 22) : ""}${esc(label)}</b>
      </div>
      <div class="fx-fs-body">
        <div class="fx-tree" id="fx-results">${fvTreeHTML()}</div>
        ${viewer}
      </div>
    </div>`;
  }

  // ---- search box ----------------------------------------------------------
  function fvWire() {
    const box = document.getElementById("fx-q"); if (!box) return;
    const fv = fvS();
    box.addEventListener("focus", () => { fv.typing = true; });
    box.addEventListener("blur", () => { fv.typing = false; });
    box.addEventListener("input", () => {
      fv.q = box.value;
      const r = document.getElementById("fx-results"); if (r) r.innerHTML = fvResultsHTML();
      const c = document.getElementById("fx-count"); if (c) c.textContent = fvCountLabel();
    });
    // refresh() can repaint this tab mid-keystroke when connector state moves.
    if (fv.typing) { box.focus(); const n = box.value.length; try { box.setSelectionRange(n, n); } catch (e) {} }
  }

  // ---- this page's own clicks ---------------------------------------------
  // Same pattern v11.js used (its listener at v11.js:299): scoped to the page
  // root and using an attribute the global handler at app.js:3851 does not look
  // for, so [data-fv-open], [data-fv-task], [data-cd] and [data-file] keep
  // flowing to their existing handlers untouched. "cd" tiles carry BOTH
  // data-fx and data-cd: this sets the mode, the global handler does the fetch.
  // The repaint is deferred to a macrotask so the other listener always reads a
  // live element, whichever order the two listeners happen to be registered in.
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".fx-files")) return;
    const el = e.target.closest("[data-fx]"); if (!el) return;
    const fv = fvS();
    const act = el.dataset.fx;
    if (act === "cd") { fv.browse = true; fv.pending = el.dataset.cd || null; }
    else if (act === "back") { fv.browse = false; fv.pending = null; S.fileOpen = null; S.fileBody = ""; }
    else if (act === "all") { fv.all = true; }
    else if (act === "empties") { fv.empties = !fv.empties; }
    else return;
    setTimeout(() => { if (S.tab === "files") renderFilesVariant(); }, 0);
  });

  // ── Rail plumbing ───────────────────────────────────────────────────────
  // Horizontal scroll offsets live in state, keyed by rail id, so the 6-second
  // /local/setup poll can repaint this tab without yanking a half-scrolled rail
  // back to the start.
  S.cfgScroll = S.cfgScroll || {};
  S._cfgSig = null;   // HTML of the last paint — an unchanged poll becomes a no-op

  // One rail: compact header (name + count + the single action that matters),
  // then a real overflow-x track. The track is tabbable, so arrow keys scroll it
  // even when nothing inside it is focusable.
  function cfgRail(o) {
    return `<section class="cfg-rail ${o.cls || ""}" aria-label="${esc(o.title)}">
      <div class="cfg-rail-head">
        <span class="cfg-rail-ico">${ic(o.icon || "circle", 15)}</span><b>${esc(o.title)}</b>
        <span class="n ${o.warn ? "att" : ""}">${esc(o.sub || "")}</span>
        <span class="cfg-rail-act">
          ${o.action || ""}
          <button class="cfg-nav" data-cfg-rail="${esc(o.id)}" data-dir="-1" aria-label="Scroll ${esc(o.title)} left">‹</button>
          <button class="cfg-nav" data-cfg-rail="${esc(o.id)}" data-dir="1" aria-label="Scroll ${esc(o.title)} right">›</button>
        </span>
      </div>
      <div class="cfg-rail-track" data-rail="${esc(o.id)}" tabindex="0" role="group"
           aria-label="${esc(o.title)} — scroll sideways">${o.body}</div>
    </section>`;
  }

  // Skills are another agent's surface: call skillsRail(opts), never reimplement
  // it. `headless:true` asks it for items only — this file owns the rail chrome
  // and the scroll-restore contract. If it hands back a full track of its own
  // (detected by the .cfg-rail-track class) we use that instead of double-wrapping.
  function cfgSkillsRail(count) {
    let body = "";
    if (typeof skillsRail === "function") {
      try {
        // No cap: the rail wraps into columns and scrolls sideways, so all 73 are
        // reachable by dragging. Truncating to 24 hid two thirds of them behind a
        // separate page for no reason.
        const out = skillsRail({ headless: true, railId: "skills", limit: Infinity,
                                 trackClass: "cfg-rail-track", itemClass: "cfg-item" });
        if (typeof out === "string") body = out;
      } catch { body = ""; }
    }
    if (body.includes("cfg-rail-track")) {
      return `<section class="cfg-rail grow" aria-label="Skills">
        <div class="cfg-rail-head"><b>Skills</b>
          <span class="n"></span>
          <span class="cfg-rail-act"><button class="btn sm" data-tab-go="skills">All skills</button></span>
        </div>${body}</section>`;
    }
    return cfgRail({
      icon: "zap", id: "skills", title: "Skills", cls: "grow",
      sub: "",
      action: `<button class="btn sm" data-tab-go="skills">All skills</button>`,
      body: body || `<div class="cfg-ph">The skills rail loads here.</div>`,
    });
  }

  // Paint with the scroll position intact.
  //   1. Identical HTML → don't touch the DOM at all. This is the common case on
  //      a poll where nothing moved, and it is the only way to be certain a
  //      mid-flick rail is never disturbed.
  //   2. Otherwise read every track's scrollLeft, write the new HTML, and put the
  //      offsets straight back — same synchronous task, so the browser lays out
  //      and paints once, already scrolled. There is no visible jump.
  function cfgPaint(html) {
    if (S._cfgSig === html && view.querySelector(".cfg2")) return;
    cfgSaveScroll();
    view.innerHTML = html;
    S._cfgSig = html;
    cfgRestoreScroll();
    cfgWireRails();
  }
  function cfgSaveScroll() {
    view.querySelectorAll(".cfg-rail-track[data-rail]").forEach((tr) => {
      S.cfgScroll[tr.dataset.rail] = tr.scrollLeft;
    });
  }
  function cfgRestoreScroll() {
    view.querySelectorAll(".cfg-rail-track[data-rail]").forEach((tr) => {
      const x = S.cfgScroll[tr.dataset.rail];
      if (x) tr.scrollLeft = x;
    });
  }
  function cfgWireRails() {
    view.querySelectorAll(".cfg-rail-track[data-rail]").forEach((tr) => {
      // Belt and braces: the offset is also recorded live, so a repaint that
      // originates somewhere else (a tab switch and back) still comes back to
      // where the user left the rail.
      tr.addEventListener("scroll", () => { S.cfgScroll[tr.dataset.rail] = tr.scrollLeft; }, { passive: true });
    });
    view.querySelectorAll("[data-cfg-rail]").forEach((b) => {
      b.onclick = (ev) => {
        ev.stopPropagation();
        const tr = view.querySelector(`.cfg-rail-track[data-rail="${b.dataset.cfgRail}"]`);
        if (!tr) return;
        tr.scrollBy({ left: (+b.dataset.dir || 1) * Math.max(240, tr.clientWidth * 0.8), behavior: "smooth" });
      };
    });
    // Hide the arrows on a rail that already fits — an arrow that does nothing
    // is worse than no arrow.
    requestAnimationFrame(() => {
      view.querySelectorAll(".cfg-rail-track[data-rail]").forEach((tr) => {
        const fits = tr.scrollWidth <= tr.clientWidth + 2;
        view.querySelectorAll(`[data-cfg-rail="${tr.dataset.rail}"]`)
          .forEach((b) => b.classList.toggle("off", fits));
      });
    });
  }

  // ── Settings, folded into Configure ─────────────────────────────────────
  // The old Settings tab (Vault, global + per-agent Memory, machine health) is
  // NOT rebuilt here. Configure's header uses data-tab-go="settings", so
  // setTab() runs renderSettings() exactly as before — which matters, because
  // renderVault() re-renders on `S.tab === "settings"` and
  // would never repaint if their markup were hosted inside the Configure tab.
  // The way back is emitted by renderSettings() itself, so every repaint keeps
  // it without an observer watching the whole view for the lifetime of the app.

  // ── Per-skill icons ──────────────────────────────────────────────────────
  // Before this, every skill in a category shared one emoji: all four apple
  // skills were 🍎, all five agent skills 🕹️ — so the icon column carried zero
  // information and just made 73 identical-looking cards. Keyed on the skill
  // name from the live /skills payload (73 names across 14 categories); unique
  // within a category so the column is actually scannable. CAT_ICON stays as
  // the last resort for a skill we have never seen.
  const SKILL_ICONS = {
    // apple
    "apple-notes": "📔", "apple-reminders": "⏰", "findmy": "📍", "imessage": "💬",
    // autonomous-ai-agents
    "claude-code": "🧠", "codex": "🤖", "computer-agent": "🖥️", "computer-use": "🖱️", "opencode": "⌨️",
    // creative
    "architecture-diagram": "🏗️", "ascii-art": "🔤", "ascii-video": "📺", "baoyu-infographic": "📊",
    "claude-design": "🖌️", "comfyui": "🧬", "design-md": "📐", "excalidraw": "✏️", "humanizer": "🗣️",
    "manim-video": "🎞️", "p5js": "🌀", "popular-web-designs": "🌐", "pretext": "📜", "sketch": "🖍️",
    "songwriting-and-ai-music": "🎵", "touchdesigner-mcp": "🎛️",
    // email
    "himalaya": "📧",
    // github
    "codebase-inspection": "🔎", "github-auth": "🔑", "github-code-review": "👀",
    "github-issues": "🐛", "github-pr-workflow": "🔀", "github-repo-management": "📦",
    // media
    "gif-search": "📽️", "songsee": "🎧", "youtube-content": "▶️",
    // mlops
    "evaluating-llms-harness": "🧪", "huggingface-hub": "🤗", "llama-cpp": "🦙",
    "serving-llms-vllm": "🚀", "weights-and-biases": "📉",
    // note-taking
    "obsidian": "💎",
    // productivity
    "airtable": "🗂️", "composio": "🔌", "docx": "📄", "google-workspace": "🧰", "maps": "🗺️",
    "nano-pdf": "📕", "notion": "📓", "ocr-and-documents": "🔡", "pdf": "📑", "powerpoint": "📊",
    "teams-meeting-pipeline": "👥", "xlsx": "📈",
    // research
    "arxiv": "📚", "blogwatcher": "📰", "competitive-intelligence": "🕵️",
    "competitive-pricing-research": "💰", "llm-wiki": "📖", "polymarket": "🎲",
    "research-paper-writing": "📝", "web-research": "🌐",
    // smart-home
    "openhue": "💡",
    // social-media
    "xurl": "🐦",
    // software-development
    "computer-agent-skill-authoring": "🛠️", "dogfood": "🐕", "node-inspect-debugger": "🔬",
    "plan": "🧭", "python-debugpy": "🐍", "requesting-code-review": "🙋", "simplify-code": "🧹",
    "spike": "⚡", "systematic-debugging": "🐞", "test-driven-development": "✅",
  };
  // Family rules for skills that ship after this map was written — still far
  // better than "whatever the category emoji is".
  const SKILL_ICON_RULES = [
    [/^github-|(^|-)(git|repo|pull-request|pr)(-|$)/, "🐙"],
    [/(^|-)(mail|email|inbox|gmail|smtp)(-|$)/, "📧"],
    [/(^|-)(debug|debugger|trace)/, "🐞"],
    [/(^|-)(test|tdd|eval|benchmark)/, "🧪"],
    [/(^|-)(review|lint|audit)/, "👀"],
    [/(^|-)(video|film|movie|reel)/, "🎬"],
    [/(^|-)(music|audio|song|sound|voice|tts)/, "🎵"],
    [/(^|-)(image|photo|render|draw|design|art)/, "🎨"],
    [/(^|-)(doc|docs|pdf|sheet|slide|report)/, "📄"],
    [/(^|-)(note|notes|memo|journal)/, "📝"],
    [/(^|-)(search|research|scout|wiki|paper)/, "🔎"],
    [/(^|-)(calendar|remind|todo|task|schedule)/, "⏰"],
    [/(^|-)(chat|message|dm|sms|im)/, "💬"],
    [/(^|-)(post|tweet|social|feed)/, "📣"],
    [/(^|-)(home|light|hue|thermostat|iot)/, "🏠"],
    [/(^|-)(deploy|serve|server|host|cloud)/, "🚀"],
    [/(^|-)(auth|token|secret|key|cred)/, "🔑"],
    [/(^|-)(agent|llm|model|ai)(-|$)/, "🤖"],
  ];
  // Emoji rendered at a different weight and baseline than every other glyph in
  // the app and varied by platform. The per-name specificity the table below
  // earned is kept, but expressed in the one icon set the whole UI now uses.
  const LU_FOR_SKILL = [
    [/github/, "github"], [/mail|inbox|gmail/, "mail"], [/slack|discord|message|imessage|chat/, "chat"],
    [/sheet|table|csv|airtable|excel/, "table"], [/note|memo|doc|markdown/, "book"],
    [/remind|calendar|schedule/, "calendar"],
    [/image|photo|comfy|diagram|infographic|excalidraw|design|figma|canva/, "image"],
    [/video|movie|ffmpeg|youtube/, "video"], [/audio|voice|tts|speech|music/, "headphones"],
    [/code|codex|opencode|repo|lint|debug|docx/, "code"], [/terminal|shell|bash|cli/, "terminal"],
    [/agent|bot|llm|model|swarm|orchestrat/, "bot"], [/search|arxiv|research|scholar|crawl|scrape/, "search"],
    [/browser|web|http|url|site|blogwatch/, "globe"], [/home|hue|nest|iot/, "home"],
    [/social|twitter|linkedin|post|tweet|gif/, "share"],
    [/auth|secret|vault|token|key|security/, "key"], [/data|sql|postgres|mongo|redis/, "database"],
    [/chart|analytic|metric|dashboard|report/, "chart"], [/file|folder|storage|drive|s3/, "folder"],
    [/apple|macos|iphone|findmy/, "phoneMobile"], [/test|eval|benchmark|grade|dogfood/, "flask"],
    [/deploy|docker|k8s|infra|mlops|pipeline|comput/, "cpu"],
    [/pdf|invoice|receipt|finance|stripe|billing/, "file"], [/ascii|art/, "sparkles"],
  ];
  const LU_FOR_CAT = { apple: "phoneMobile", "autonomous-ai-agents": "bot", creative: "image",
    email: "mail", github: "github", media: "video", mlops: "cpu", "note taking": "book",
    productivity: "zap", research: "search", "smart home": "home", "social media": "share" };
  function skillIcon(s, size = 17) {
    const n = String((s && s.name) || "").toLowerCase();
    for (const [re, name] of LU_FOR_SKILL) if (re.test(n)) return ic(name, size);
    return ic(LU_FOR_CAT[s && s.category] || "sparkles", size);
  }

  // ── Three honest states ──────────────────────────────────────────────────
  // A skill is enabled PER PROFILE, so "on for 6 of 18 agents" is a real state
  // and must never be rounded to on or off. skillState() names it; the toggle
  // renders it as an indeterminate switch (half-filled track, centred knob with
  // a dash, aria-checked="mixed"), and the count chip next to it spells out the
  // exact split. Clicking a partial toggle completes the set (data-en=1).
  // Coverage is measured against every reachable agent, not just the ones that
  // happen to list the skill. A skill absent from an agent's shelf is not
  // "on for everyone" — verified live: competitive-intelligence exists on 1 of
  // 18 agents, and counting only explicit `enabled:false` rendered it as fully
  // on. Missing and disabled are different causes with the same consequence.
  const skillReach = () => ((S.skills && S.skills.agents) || []).length;
  function skillState(s) {
    const on = (s.on || []).length, off = (s.off || []).length;
    const reach = skillReach() || (on + off);
    if (!on) return "off";
    return (off || on < reach) ? "part" : "on";
  }

  // ── The one row component ────────────────────────────────────────────────
  // Shared by the full page and by skillsRail(). Everything the old card had
  // beyond icon / name / description / switch is gone: the category slug line,
  // the "used N×" counter, the "On for all N" pill (the switch says that), the
  // "Turn off for everyone" button and the "Per agent ▾" button. Per-agent
  // detail is still reachable — the count chip IS the data-skill-open trigger,
  // so that handler and the per-agent data-skill-agent / data-sk-agent toggles
  // stay live instead of becoming dead code.
  //   opts.compact  → rail mode: no count chip, no expandable tray
  function skillRow(s, opts) {
    const o = opts || {};
    const on = (s.on || []).length, off = (s.off || []).length;
    const all = skillReach() || (on + off);
    const st = skillState(s);
    const open = !o.compact && S.skillOpen === s.name;
    const pretty = s.name.replace(/-/g, " ");
    const label = st === "on" ? `On for all ${all} agent${all === 1 ? "" : "s"}`
      : st === "part" ? `On for ${on} of ${all} agents — mixed`
      : `Off for all ${all} agent${all === 1 ? "" : "s"}`;
    return `<div class="sk-row ${st}${open ? " open" : ""}">
      <div class="sk-r">
        <span class="sk-ico" aria-hidden="true">${skillIcon(s)}</span>
        <span class="sk-nm" title="${esc(pretty)}">${esc(pretty)}</span>
        <span class="sk-d" title="${esc(s.description || "")}">${esc(s.description || "")}</span>
        ${o.compact ? "" : `<button class="sk-cnt" data-skill-open="${esc(s.name)}"
          aria-expanded="${open ? "true" : "false"}"
          title="${esc(label)} — per agent">${on}<span>/${all}</span></button>`}
        <button class="tgl sk-tgl ${st}" role="switch"
          aria-checked="${st === "part" ? "mixed" : st === "on" ? "true" : "false"}"
          aria-label="${esc(pretty)} — ${esc(label)}" title="${esc(label)}"
          data-skill-toggle="${esc(s.name)}" data-en="${st === "on" ? 0 : 1}"><i></i></button>
      </div>
      ${open ? `<div class="sk-agents">${[...(s.on || []).map((a) => [a, true]), ...(s.off || []).map((a) => [a, false])]
        .sort((x, y) => x[0].localeCompare(y[0])).map(([a, en]) => `
        <div class="sk-agent">${mascot(a, 20)}<b>${esc(cap(a))}</b>
          <button class="tgl sk-tgl ${en ? "on" : "off"}" role="switch" aria-checked="${en ? "true" : "false"}"
            aria-label="${esc(pretty)} for ${esc(cap(a))}"
            data-skill-agent="${esc(s.name)}" data-sk-agent="${esc(a)}"
            data-en="${en ? 0 : 1}"><i></i></button></div>`).join("")}</div>` : ""}
    </div>`;
  }

  // ── skillsRail(opts) ─────────────────────────────────────────────────────
  // A horizontally-scrolling, single-row-height strip of the same rows, for
  // embedding in Configure alongside the Accounts and Team rails. Same row
  // component, same data-skill-toggle contract, same toggleSkill() path.
  //   opts.mount     element or selector — when given the strip is written into
  //                  it and re-registered so toggleSkill()'s trailing
  //                  renderSkills() repaints it in place. Always also RETURNS
  //                  the HTML, so a caller can inline it into a bigger string.
  //   opts.title     heading text (default "Skills")
  //   opts.limit     max rows in the strip (default 24)
  //   opts.category  category slug, or array of slugs, to restrict to
  //   opts.filter    (skill) => boolean, applied after category
  //   opts.order     "state" (default: mixed first, then on, then off, each
  //                  alphabetical) or "name"
  //   opts.more      false to hide the "All 73 ›" link
  const SK_ORDER = { part: 0, on: 1, off: 2 };
  S._skRails = S._skRails || [];
  function skillsRail(opts) {
    const o = opts || {};
    const el = typeof o.mount === "string" ? document.querySelector(o.mount) : (o.mount || null);
    const html = skillsRailHTML(o);
    if (el) {
      el.innerHTML = html;
      if (!S._skRails.some((r) => r.el === el)) S._skRails.push({ el, opts: o });
    }
    if (!S.skills && team().length) loadSkills().then(paintSkillRails);
    return html;
  }
  function skillsRailHTML(o) {
    const title = o.title || "Skills";
    if (!team().length) return "";
    if (!S.skills) {
      return `<div class="sk-rail" data-sk-rail>
        ${o.headless ? "" : `<div class="sk-rail-head"><b>${esc(title)}</b></div>`}
        <div class="sk-rail-strip loading"><span class="spin"></span>
          <span class="sk-rail-empty">Reading every agent's skill shelf…</span></div></div>`;
    }
    const cats = o.category == null ? null
      : (Array.isArray(o.category) ? o.category : [o.category]);
    let rows = S.skills.list.filter((s) =>
      (!cats || cats.includes(s.category || "other")) && (!o.filter || o.filter(s)));
    rows = rows.slice().sort(o.order === "name"
      ? (a, b) => a.name.localeCompare(b.name)
      : (a, b) => (SK_ORDER[skillState(a)] - SK_ORDER[skillState(b)]) || a.name.localeCompare(b.name));
    const shown = rows.slice(0, o.limit == null ? 24 : o.limit);
    const onCount = S.skills.list.filter((s) => skillState(s) !== "off").length;
    return `<div class="sk-rail" data-sk-rail>
      ${o.headless ? "" : `<div class="sk-rail-head"><b>${esc(title)}</b>
        <span class="muted">${onCount} of ${S.skills.list.length} on</span>
        ${o.more === false ? "" : `<span class="right" data-tab="skills">All ${S.skills.list.length} ›</span>`}</div>`}
      ${shown.length
        ? `<div class="sk-rail-strip">${shown.map((s) => skillRow(s, { compact: true })).join("")}</div>`
        : `<div class="sk-rail-strip"><span class="sk-rail-empty">No skills issued yet.</span></div>`}
    </div>`;
  }
  // Repaint every mounted rail in place; forget the ones whose node is gone.
  function paintSkillRails() {
    if (!S._skRails || !S._skRails.length) return;
    S._skRails = S._skRails.filter((r) => r.el && r.el.isConnected);
    S._skRails.forEach((r) => { r.el.innerHTML = skillsRailHTML(r.opts); });
  }

  // ── Icons: Lucide, inlined ───────────────────────────────────────────────
  // One icon system for the whole app, replacing ~100 emoji that rendered at
  // different weights and sizes on every platform and looked like clip art next
  // to the UI. Paths are Lucide (ISC) copied in rather than pulled from a CDN:
  // the app is served both from Vercel and from a local tunnel, and a blocked or
  // offline CDN would leave every button empty. 24×24, stroke-based, so they
  // inherit currentColor and optical weight from whatever they sit in.
  const LU = {
    mail: { vb: "0 0 24 24", d: '<path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7m2-3h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' },
    drive: '<line x1="22" x2="2" y1="12" y2="12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/><line x1="6" x2="6.01" y1="16" y2="16"/><line x1="10" x2="10.01" y1="16" y2="16"/>',
    table: { vb: "0 0 20 20", d: '<path d="M9.99869 3.33409V16.6673M16.6654 7.7783H3.33203M16.6654 12.2229H3.33203M15.5543 3.33398H4.44314C3.8295 3.33398 3.33203 3.83145 3.33203 4.4451V15.5562C3.33203 16.1699 3.8295 16.6673 4.44314 16.6673H15.5543C16.1679 16.6673 16.6654 16.1699 16.6654 15.5562V4.4451C16.6654 3.83145 16.1679 3.33398 15.5543 3.33398Z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' },
    chat: { vb: "0 0 16 16", d: '<path d="m2 14 1.267-3.8A5.667 5.667 0 1 1 5.8 12.732L2 13.999Z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' },
    hash: '<line x1="4" x2="20" y1="9" y2="9"/><line x1="4" x2="20" y1="15" y2="15"/><line x1="10" x2="8" y1="3" y2="21"/><line x1="16" x2="14" y1="3" y2="21"/>',
    send: { vb: "0 0 24 24", d: '<path d="M10.6154 13.3846L3 9.92308L21 3L14.0769 21L10.6154 13.3846ZM10.6154 13.3846L14.7692 9.23077" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/>' },
    phone: { vb: "0 0 20 20", d: '<path d="M18.333 14.1v2.5a1.667 1.667 0 0 1-1.816 1.667 16.492 16.492 0 0 1-7.192-2.559 16.252 16.252 0 0 1-5-5 16.492 16.492 0 0 1-2.558-7.225 1.666 1.666 0 0 1 1.658-1.816h2.5A1.667 1.667 0 0 1 7.592 3.1c.105.8.3 1.586.583 2.342A1.667 1.667 0 0 1 7.8 7.2L6.742 8.258a13.334 13.334 0 0 0 5 5L12.8 12.2a1.667 1.667 0 0 1 1.758-.375c.756.282 1.542.478 2.342.583a1.666 1.666 0 0 1 1.433 1.692Z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' },
    link: { vb: "0 0 16 16", d: '<path stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" d="M6.793 8.604a3.018 3.018 0 0 0 4.55.326l1.81-1.812A3.021 3.021 0 0 0 11.01 2a3.015 3.015 0 0 0-2.122.848L7.849 3.88m1.358 3.515a3.018 3.018 0 0 0-4.55-.326l-1.81 1.812A3.022 3.022 0 0 0 4.99 14a3.015 3.015 0 0 0 2.122-.848l1.032-1.033"/>' },
    // ↓ geometry verbatim from chatly-web packages/icons/src/<name>/index.tsx
    check: { vb: "0 0 14 15", d: '<path d="M11.083 4.625 5.468 10.24 2.916 7.687" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/>' },
    x: { vb: "0 0 20 20", d: '<g id="cross-Cross" clip-path="url(#cross-clip0_371_153189)"> <g id="cross-Cross_2"> <path id="cross-Vector" d="M4.695 4.695 10 10m0 0 5.303 5.303M9.999 9.999l-5.304 5.303M10 9.999l5.303-5.304" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" fill="currentColor"/> </g> </g> <defs> <clipPath id="cross-clip0_371_153189"> <path fill="currentColor" d="M0 0h20v20H0z"/> </clipPath> </defs>' },
    plus: { vb: "0 0 18 18", d: '<path d="M3.75 9h10.5M9 3.75v10.5" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/>' },
    right: { vb: "0 0 20 21", d: '<path d="m7.5 15.082 5-5-5-5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' },
    left: { vb: "0 0 24 24", d: '<path d="m15 18-6-6 6-6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' },
    down: { vb: "0 0 18 19", d: '<path d="m4.5 7.105 4.5 4.5 4.5-4.5" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/>' },
    arrow: { vb: "0 0 19 18", d: '<path d="M4.25 9h10.5m0 0L9.5 3.75M14.75 9 9.5 14.25" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' },
    search: { vb: "0 0 20 20", d: '<path d="m17.5 17.5-3.583-3.583m1.916-4.75a6.667 6.667 0 1 1-13.333 0 6.667 6.667 0 0 1 13.333 0Z" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/>' },
    key: '<path d="m15.5 7.5 2.3 2.3a1 1 0 0 0 1.4 0l2.1-2.1a1 1 0 0 0 0-1.4L19 4"/><path d="m21 2-9.6 9.6"/><circle cx="7.5" cy="15.5" r="5.5"/>',
    database: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5V19A9 3 0 0 0 21 19V5"/><path d="M3 12A9 3 0 0 0 21 12"/>',
    cpu: { vb: "0 0 16 16", d: '<path stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.333" d="M3.729 9.74H2m12 0h-1.729M3.73 6.26H2m12 0h-1.729M6.26 3.729V2m0 12v-1.729M9.74 3.73V2m0 12v-1.729m1.582-8.542H4.678a.95.95 0 0 0-.95.949v6.644c0 .524.426.95.95.95h6.644a.95.95 0 0 0 .95-.95V4.678a.95.95 0 0 0-.95-.95m-5.536 4.51c-.267-.047-.267-.43 0-.477a2.42 2.42 0 0 0 1.946-1.864l.016-.074c.058-.264.434-.265.494-.002l.02.086a2.43 2.43 0 0 0 1.951 1.853c.269.046.269.432 0 .478a2.43 2.43 0 0 0-1.952 1.853l-.02.086c-.06.263-.435.262-.493-.002l-.016-.074a2.42 2.42 0 0 0-1.946-1.864"/>' },
    users: { vb: "0 0 18 18", d: '<path d="M10.5 14.25A4.5 4.5 0 0 0 6 9.75m0 0a4.5 4.5 0 0 0-4.5 4.5M6 9.75a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm10.5 4.5a4.5 4.5 0 0 0-4.5-4.5 3 3 0 0 0 0-6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' },
    plug: { vb: "0 0 18 18", d: '<path stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" d="m2.25 15.75 1.688-1.687m0 0a3.18 3.18 0 0 0 4.5 0l1.124-1.126-4.5-4.5-1.125 1.126a3.18 3.18 0 0 0 0 4.5M15.75 2.25l-1.687 1.688m0 0a3.18 3.18 0 0 1 0 4.5l-1.126 1.124-4.5-4.5 1.126-1.125a3.18 3.18 0 0 1 4.5 0M6.187 9.561l1.688-1.687m.563 3.938 1.687-1.688"/>' },
    zap: { vb: "0 0 16 16", d: '<path d="M8.667 1.332 2 9.332h6l-.667 5.333 6.667-8H8l.667-5.333Z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' },
    file: { vb: "0 0 20 20", d: '<path d="M11.666 1.667v5h5m-3.333 4.166H6.666m6.667 3.333H6.666M8.333 7.5H6.666m5.417-5.833H5a1.667 1.667 0 0 0-1.667 1.666v13.334A1.667 1.667 0 0 0 5 18.332h10a1.667 1.667 0 0 0 1.666-1.666V6.25l-4.583-4.583Z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' },
    folder: { vb: "0 0 16 16", d: '<path stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" d="M3.333 3H6l2 2h4.667A1.333 1.333 0 0 1 14 6.333v5.334A1.334 1.334 0 0 1 12.667 13H3.333A1.334 1.334 0 0 1 2 11.667V4.333A1.333 1.333 0 0 1 3.333 3"/>' },
    clock: { vb: "0 0 24 24", d: '<path stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" d="M12 7.154V12h3.461M3.69 8.538A9.003 9.003 0 0 1 21 12a9 9 0 0 1-17.76 2.077m-.24-9v3.461h3.462"/>' },
    play: { vb: "0 0 20 20", d: '<path d="M6.5 4.5v11l9-5.5-9-5.5Z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' },
    retry: { vb: "0 0 38 38", d: '<path stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" d="M32.316 13.51a14.34 14.34 0 0 0-13.232-8.76C11.168 4.75 4.75 11.13 4.75 19s6.418 14.25 14.334 14.25c7.167 0 13.105-5.228 14.166-12.058m-7.917-6.942h7.917V6.333"/>' },
    alert: { vb: "0 0 20 18", d: '<path stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" d="M9.764 10.017V7.043m-.002 5.981v-.048m6.994 3.774H2.748c-1.534 0-2.493-1.64-1.726-2.952L8.07 1.735c.77-1.317 2.695-1.312 3.458.009l6.96 12.063c.757 1.312-.203 2.943-1.732 2.943Z"/>' },
    circle: { vb: "0 0 12 13", d: '<path d="M6 11.543a5 5 0 1 0 0-10 5 5 0 0 0 0 10Z" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/>' },
    terminal: { vb: "0 0 24 24", d: '<path stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" d="m5 16.375 5.25-5.25L5 5.875m7 12.25h7"/>' },
    code: { vb: "0 0 20 20", d: '<path d="M6.28617 13.9769L2.5 9.99968L6.28617 6.0224M13.7138 13.9769L17.5 9.99968L13.7138 6.0224M7.88477 16.6663L12.1157 3.33301" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' },
    bot: { vb: "0 0 20 20", d: '<path d="M9.99811 5.19231C10.7416 5.19231 11.3443 4.58962 11.3443 3.84616C11.3443 3.10269 10.7416 2.5 9.99811 2.5C9.25465 2.5 8.65196 3.10269 8.65196 3.84616C8.65196 4.58962 9.25465 5.19231 9.99811 5.19231ZM9.99811 5.19231L9.99851 7.78838M12.0177 13.8701C12.0177 13.8701 11.3831 14.5433 9.99851 14.5433C8.61389 14.5433 7.97928 13.8701 7.97928 13.8701M7.75222 11.035H7.69216M12.2707 11.035H12.2106M7.73927 11.2783C7.60413 11.2783 7.49451 11.1687 7.49451 11.0335C7.49451 10.8983 7.60413 10.7888 7.73927 10.7888C7.87441 10.7888 7.98403 10.8983 7.98403 11.0335C7.98403 11.1687 7.87441 11.2783 7.73927 11.2783ZM12.2577 11.2783C12.1226 11.2783 12.013 11.1687 12.013 11.0335C12.013 10.8983 12.1226 10.7888 12.2577 10.7888C12.3929 10.7888 12.5025 10.8983 12.5025 11.0335C12.5025 11.1687 12.3929 11.2783 12.2577 11.2783ZM3.65234 15.1923V10.0961C3.65234 8.82155 4.68553 7.78836 5.96004 7.78836H14.037C15.3115 7.78836 16.3447 8.82155 16.3447 10.0961V15.1923C16.3447 16.4668 15.3115 17.5 14.037 17.5H5.96004C4.68553 17.5 3.65234 16.4668 3.65234 15.1923Z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' },
    image: { vb: "0 0 24 24", d: '<path stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" d="M8.753 21.002C8.101 15.66 15.538 13 21 12.669m0-4.642v7.953c0 2.946-1.843 5.024-4.788 5.024H7.778C4.833 21.004 3 18.926 3 15.979V8.028c0-2.946 1.843-5.023 4.778-5.023h8.434C19.157 3.004 21 5.08 21 8.027M10.829 9.783a1.697 1.697 0 1 1-3.395.001 1.697 1.697 0 0 1 3.395-.001"/>' },
    video: { vb: "0 0 24 24", d: '<path stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" d="M21 8.027v7.953c0 2.946-1.843 5.024-4.788 5.024H7.778C4.833 21.004 3 18.926 3 15.979V8.028c0-2.946 1.843-5.023 4.778-5.023h8.434C19.157 3.004 21 5.08 21 8.027" clip-rule="evenodd"/> <path stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" d="M14.674 13.066a9.6 9.6 0 0 1-2.8 1.757c-.905.356-1.662-.088-1.774-.979a17.5 17.5 0 0 1 0-3.746c.122-.925.957-1.32 1.773-.975a9.4 9.4 0 0 1 2.801 1.758c.697.631.714 1.528 0 2.185" clip-rule="evenodd"/>' },
    globe: { vb: "0 0 24 24", d: '<path stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" d="M12 21a9 9 0 0 0 9-9m-9 9a9 9 0 0 1-9-9m9 9a15.54 15.54 0 0 0 3.461-9A15.54 15.54 0 0 0 12 3m0 18a15.54 15.54 0 0 1-3.462-9A15.54 15.54 0 0 1 12 3m9 9a9 9 0 0 0-9-9m9 9H3m9-9a9 9 0 0 0-9 9"/>' },
    home: { vb: "0 0 24 24", d: '<path d="M12 3.2 21 11h-2.2v8.8h-4.6v-5.4H9.8v5.4H5.2V11H3l9-7.8Z" fill="currentColor"/>', fill: true },
    share: { vb: "0 0 18 18", d: '<path stroke="currentColor" d="M5.996 7.067H5.39C4.07 7.067 3 8.237 3 9.68v3.458c0 1.442 1.07 2.612 2.39 2.612h7.22c1.32 0 2.39-1.17 2.39-2.612V9.673c0-1.44-1.067-2.605-2.383-2.606h-.611M8.999 2.25v8.539m1.892-6.462L8.999 2.25 7.11 4.327"/>' },
    sparkles: { vb: "0 0 14 14", d: '<path d="M5.41494 0.600098C6.11695 3.04912 7.9219 4.96575 10.2283 5.71111C7.9219 6.45656 6.11695 8.37319 5.41494 10.8222C4.71295 8.37319 2.90795 6.45656 0.601562 5.71111C2.90795 4.96575 4.71295 3.04912 5.41494 0.600098Z" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/> <path d="M10.9588 8.43727C11.2859 9.57836 12.1269 10.4714 13.2016 10.8187C12.1269 11.166 11.2859 12.0591 10.9588 13.2001C10.6317 12.0591 9.79074 11.166 8.71612 10.8187C9.79074 10.4714 10.6317 9.57836 10.9588 8.43727Z" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/>' },
    book: { vb: "0 0 18 18", d: '<path d="M9 5.57692C9 5.57692 10.8757 2.75003 14.627 2.25838C15.2432 2.17762 15.75 2.69198 15.75 3.31624V11.2286C15.75 11.8529 15.2432 12.3507 14.627 12.4314C10.8757 12.9231 9 15.75 9 15.75M9 5.57692V15.75M9 5.57692C9 5.57692 7.12431 2.75003 3.37294 2.25838C2.75684 2.17762 2.25 2.69198 2.25 3.31624V11.2286C2.25 11.8529 2.75684 12.3507 3.37294 12.4314C7.12431 12.9231 9 15.75 9 15.75" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/>' },
    calendar: { vb: "0 0 16 16", d: '<path stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" d="M5.166 2v3m5.667-3v3M5.339 8h-.006m2.673 0h-.007m2.674 0h-.007m-5.327 3.333h-.006m2.673 0h-.007m-4.444-8a.84.84 0 0 0-.629.298c-.166.19-.26.449-.26.718v8.635c0 .27.094.528.26.719.167.19.393.297.629.297h8.889a.84.84 0 0 0 .628-.297c.167-.191.26-.45.26-.719V4.35c0-.27-.093-.528-.26-.718a.84.84 0 0 0-.628-.298z"/>' },
    github: '<path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4"/><path d="M9 18c-4.51 2-5-2-7-2"/>',
    shield: { vb: "0 0 16 16", d: '<path stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" d="m6.163 7.785 1.338 1.34 2.756-2.757M8 14.667s5.425-1.643 5.425-6.171c0-4.53.197-4.883-.238-5.318C12.752 2.742 8.712 1.333 8 1.333c-.71 0-4.75 1.409-5.186 1.845-.435.435-.239.789-.239 5.318 0 4.528 5.425 6.17 5.425 6.17Z"/>' },
    pencil: { vb: "0 0 18 18", d: '<path d="M13.076 7.71779L10.2822 4.92398M2.25 15.75L4.61382 15.4874C4.90262 15.4553 5.04702 15.4392 5.18199 15.3955C5.30174 15.3568 5.4157 15.302 5.52077 15.2327C5.63921 15.1546 5.74194 15.0519 5.94742 14.8464L15.1714 5.62243C15.9429 4.85094 15.9429 3.60011 15.1714 2.82862C14.3999 2.05713 13.1491 2.05713 12.3776 2.82862L3.15361 12.0526C2.94814 12.2581 2.8454 12.3608 2.7673 12.4792C2.69801 12.5843 2.64324 12.6983 2.60447 12.818C2.56078 12.953 2.54474 13.0974 2.51265 13.3862L2.25 15.75Z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' },
    chart: { vb: "0 0 24 24", d: '<path d="M3 21V3H8.99994V21L9 10.5H14.9999V21L15 6.75H21V21" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' },
    target: '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/>',
    usercheck: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><polyline points="16 11 18 13 22 9"/>',
    headphones: '<path d="M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-5a9 9 0 0 1 18 0v5a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3"/>',
    briefcase: { vb: "0 0 16 16", d: '<path d="M2 8.44447H14M5.23077 5.33335V3.55558C5.23077 3.06466 5.64405 2.66669 6.15385 2.66669H9.84615C10.356 2.66669 10.7692 3.06466 10.7692 3.55558V5.33335M13.0769 5.33335H2.92308C2.41328 5.33335 2 5.73133 2 6.22224V12.4445C2 12.9354 2.41328 13.3334 2.92308 13.3334H13.0769C13.5867 13.3334 14 12.9354 14 12.4445V6.22224C14 5.73133 13.5867 5.33335 13.0769 5.33335Z" stroke="currentColor" stroke-width="1" stroke-linecap="round" stroke-linejoin="round"/>' },
    megaphone: { vb: "0 0 20 20", d: '<path d="M4.80769 11.9189V14.2421C4.80769 15.581 5.84088 16.6663 7.11538 16.6663C8.38989 16.6663 9.42308 15.581 9.42308 14.2421V13.3331M2.5 10.3027V8.48452C2.5 7.94581 2.83846 7.47172 3.33077 7.32089L16.2077 3.37543C16.2995 3.34729 16.3947 3.33301 16.4904 3.33301C17.0479 3.33301 17.5 3.80786 17.5 4.39361V14.3936C17.5 14.9793 17.0479 15.4542 16.4904 15.4542C16.3947 15.4542 16.2995 15.4399 16.2077 15.4118L3.33077 11.4663C2.83846 11.3155 2.5 10.8414 2.5 10.3027Z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' },
    flask: '<path d="M10 2v7.527a2 2 0 0 1-.211.896L4.72 20.55a1 1 0 0 0 .9 1.45h12.76a1 1 0 0 0 .9-1.45l-5.069-10.127A2 2 0 0 1 14 9.527V2"/><path d="M8.5 2h7"/><path d="M7 16h10"/>',
    settings: { vb: "0 0 20 20", d: '<path d="M17.3372 6.35305L16.8185 5.45298C16.3797 4.69138 15.4073 4.42864 14.6446 4.86564C14.2816 5.07949 13.8484 5.14017 13.4406 5.03428C13.0328 4.92839 12.6838 4.66464 12.4707 4.30118C12.3336 4.07017 12.2599 3.80704 12.2571 3.53841C12.2695 3.10773 12.107 2.69038 11.8067 2.38143C11.5064 2.07249 11.0938 1.89826 10.6629 1.89844H9.61791C9.1958 1.89844 8.79109 2.06664 8.49333 2.36583C8.19557 2.66502 8.02931 3.07053 8.03134 3.49264C8.01883 4.36415 7.30873 5.06405 6.43714 5.06396C6.16851 5.06117 5.90538 4.98749 5.67436 4.85038C4.91172 4.41339 3.93926 4.67612 3.50045 5.43772L2.94362 6.35305C2.50534 7.1137 2.7645 8.08555 3.52333 8.52697C4.01658 8.81174 4.32044 9.33803 4.32044 9.90759C4.32044 10.4771 4.01658 11.0034 3.52333 11.2882C2.76546 11.7267 2.50602 12.6961 2.94362 13.4545L3.46994 14.3622C3.67554 14.7332 4.0205 15.007 4.42849 15.1229C4.83648 15.2389 5.27386 15.1875 5.64385 14.9801C6.00757 14.7678 6.44099 14.7097 6.84778 14.8185C7.25457 14.9274 7.60103 15.1942 7.81013 15.5598C7.94725 15.7908 8.02092 16.0539 8.02371 16.3225C8.02371 17.203 8.73746 17.9167 9.61791 17.9167H10.6629C11.5404 17.9167 12.2529 17.2076 12.2571 16.3302C12.2551 15.9067 12.4224 15.5001 12.7218 15.2006C13.0212 14.9012 13.4279 14.7339 13.8513 14.736C14.1193 14.7431 14.3814 14.8165 14.6141 14.9495C15.3748 15.3878 16.3466 15.1287 16.788 14.3698L17.3372 13.4545C17.5498 13.0896 17.6081 12.6551 17.4993 12.247C17.3905 11.839 17.1235 11.4912 16.7575 11.2806C16.3915 11.07 16.1245 10.7222 16.0157 10.3142C15.9069 9.90613 15.9652 9.47156 16.1778 9.10668C16.316 8.86532 16.5161 8.66521 16.7575 8.52697C17.5118 8.08579 17.7703 7.11962 17.3372 6.36068V6.35305Z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/> <path d="M10.1442 12.1044C11.3575 12.1044 12.341 11.1208 12.341 9.90759C12.341 8.69433 11.3575 7.7108 10.1442 7.7108C8.93097 7.7108 7.94743 8.69433 7.94743 9.90759C7.94743 11.1208 8.93097 12.1044 10.1442 12.1044Z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' },
    phoneMobile: { vb: "0 0 20 20", d: '<g id="smart-phone-icon-smartphone"> <path id="smart-phone-icon-Vector" d="M10.001 15h.009M5.835 1.667h8.333c.92 0 1.667.746 1.667 1.667v13.333c0 .92-.747 1.667-1.667 1.667H5.835c-.92 0-1.667-.747-1.667-1.667V3.334c0-.92.746-1.667 1.667-1.667Z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/> </g>' },
    wrench: { vb: "0 0 20 20", d: '<path d="M8.44558 8.12834L8.83208 6.37413C8.86267 6.23526 8.82033 6.09038 8.71983 5.98984L5.76321 3.03322C7.85115 2.03603 10.3409 2.46321 11.9771 4.09934C13.6132 5.73548 14.0403 8.22524 13.0432 10.3132L16.9346 14.2046C17.6885 14.9585 17.6885 16.1808 16.9346 16.9346C16.1808 17.6885 14.9585 17.6885 14.2046 16.9346L10.3132 13.0432C8.22525 14.0403 5.73548 13.6132 4.09934 11.9771C2.46321 10.3409 2.03603 7.85115 3.03322 5.76321L5.98984 8.71983C6.09038 8.82033 6.23526 8.86267 6.37413 8.83208L8.12834 8.44558C8.28686 8.41067 8.41067 8.28686 8.44558 8.12834Z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' },
    inbox: '<polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
  };
  // `ic("mail", 18)` → an inline SVG. Unknown names fall back to a dot rather
  // than rendering an empty box, so a missing mapping is visible but harmless.
  // An LU entry is either a path string drawn on a 24 grid (the original set) or
  // {d, vb} when the geometry came verbatim from a chatly icon component, which
  // are authored on 14/16/18/20 grids. Copying a 20-grid path into a 24 viewBox
  // would shrink and off-centre it, so the viewBox travels with the path.
  function ic(name, size = 18, cls = "") {
    const e = LU[name] || LU.circle;
    const d = typeof e === "string" ? e : e.d;
    const vb = typeof e === "string" ? "0 0 24 24" : e.vb;
    // A few Imagine glyphs ship as solid fills with no outline variant in the
    // source set. They carry their own fill="currentColor", so the wrapper must
    // not force stroke on them — that renders the shape as a bold blob.
    const paint = (typeof e === "object" && e.fill)
      ? 'fill="currentColor"'
      : 'fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"';
    return `<svg class="lu ${cls}" width="${size}" height="${size}" viewBox="${vb}"
      ${paint} aria-hidden="true" focusable="false">${d}</svg>`;
  }
  // Connector → icon. Brand colour stays (it aids recognition); the glyph is now
  // consistent with the rest of the UI instead of a platform emoji.
  const CONN_ICON = { gmail: "mail", drive: "drive", sheets: "table", slack: "hash",
    notes: "book", github: "github", linear: "zap", telegram: "send",
    whatsapp: "phone", email: "mail", local: "folder", origin: "chat", discord: "chat",
    signal: "chat", all: "globe" };
  // Role → icon. The catalogue ships an emoji per role; these keep the same
  // meaning in the one icon set the rest of the UI uses.
  const ROLE_ICON = { prospector: "target", recruiter: "usercheck", bookkeeper: "file",
    scribe: "pencil", compliance: "shield", seo: "search", success: "users",
    wrangler: "table", concierge: "inbox", rolodex: "book", renewals: "retry",
    partnerships: "share", briefer: "megaphone", librarian: "folder", validator: "flask",
    ghostwriter: "pencil", chief: "briefcase", docsmith: "book", watchdog: "chart",
    auditor: "search", researcher: "search", analyst: "chart", editor: "pencil",
    social: "share", support: "headphones", writer: "pencil", ops: "settings",
    employee: "users", docwriter: "book" };
  const roleIcon = (key, size = 20) => ic(ROLE_ICON[String(key || "").toLowerCase()] || "sparkles", size);

  // ── Brand marks ──────────────────────────────────────────────────────────
  // Real logos in real colours for the services that ARE that service. These do
  // not take currentColor — a brand mark that changes colour with the text is
  // not the brand mark. Sized by the wrapper, drawn on a neutral tile.
  //
  // Deliberately absent: "drive". That connector is
  // @modelcontextprotocol/server-filesystem pointed at the agent's own workspace
  // folder — it is not Google Drive, and giving it Drive's logo would advertise
  // an integration that does not exist. It gets a folder glyph and the label
  // "Files" instead.
  const BRAND = {
    gmail: {
      label: "Gmail",
      svg: `<path fill="#4285F4" d="M3.36345 20H6.54541V12.2723L1.99982 8.86328V18.6364C1.99982 19.3895 2.61036 20 3.36345 20Z"/>
        <path fill="#34A853" d="M17.4545 20H20.6365C21.3897 20 22.0002 19.3895 22.0002 18.6364V8.86328L17.4545 12.2723V20Z"/>
        <path fill="#FBBC04" d="M17.4544 6.36363V12.2722L22.0002 8.86316V7.0454C22.0002 5.91572 21.0844 5 19.9546 5C19.5121 5 19.0815 5.14349 18.7274 5.40904L17.4544 6.36363Z"/>
        <path fill="#EA4335" d="M6.54547 12.2722V6.36365L12 10.4544L17.4545 6.36365V12.2722L12 16.3631L6.54547 12.2722Z"/>
        <path fill="#C5221F" d="M2 7.04555V8.86331L6.54569 12.2723V6.36378L5.27271 5.4092C4.36897 4.73139 3.08685 4.91459 2.40904 5.81833C2.14358 6.17238 2 6.60302 2 7.04555Z"/>`,
    },
    slack: {
      label: "Slack",
      vb: "0 0 2447.6 2452.5",
      svg: `<g clip-rule="evenodd" fill-rule="evenodd">
        <path fill="#36c5f0" d="m897.4 0c-135.3.1-244.8 109.9-244.7 245.2-.1 135.3 109.5 245.1 244.8 245.2h244.8v-245.1c.1-135.3-109.5-245.1-244.9-245.3.1 0 .1 0 0 0m0 654h-652.6c-135.3.1-244.9 109.9-244.8 245.2-.2 135.3 109.4 245.1 244.7 245.3h652.7c135.3-.1 244.9-109.9 244.8-245.2.1-135.4-109.5-245.2-244.8-245.3z"/>
        <path fill="#2eb67d" d="m2447.6 899.2c.1-135.3-109.5-245.1-244.8-245.2-135.3.1-244.9 109.9-244.8 245.2v245.3h244.8c135.3-.1 244.9-109.9 244.8-245.3zm-652.7 0v-654c.1-135.2-109.4-245-244.7-245.2-135.3.1-244.9 109.9-244.8 245.2v654c-.2 135.3 109.4 245.1 244.7 245.3 135.3-.1 244.9-109.9 244.8-245.3z"/>
        <path fill="#ecb22e" d="m1550.1 2452.5c135.3-.1 244.9-109.9 244.8-245.2.1-135.3-109.5-245.1-244.8-245.2h-244.8v245.2c-.1 135.2 109.5 245 244.8 245.2zm0-654.1h652.7c135.3-.1 244.9-109.9 244.8-245.2.2-135.3-109.4-245.1-244.7-245.3h-652.7c-135.3.1-244.9 109.9-244.8 245.2-.1 135.4 109.4 245.2 244.7 245.3z"/>
        <path fill="#e01e5a" d="m0 1553.2c-.1 135.3 109.5 245.1 244.8 245.2 135.3-.1 244.9-109.9 244.8-245.2v-245.2h-244.8c-135.3.1-244.9 109.9-244.8 245.2zm652.7 0v654c-.2 135.3 109.4 245.1 244.7 245.3 135.3-.1 244.9-109.9 244.8-245.2v-653.9c.2-135.3-109.4-245.1-244.7-245.3-135.4 0-244.9 109.8-244.8 245.1 0 0 0 .1 0 0"/>
        </g>`,
    },
    whatsapp: {
      label: "WhatsApp",
      svg: `<circle cx="12" cy="12" r="11" fill="#25D366"/>
        <path fill="#fff" d="M16.2 14.2c-.24-.12-1.42-.7-1.64-.78-.22-.08-.38-.12-.54.12-.16.24-.62.78-.78.94-.16.16-.32.18-.56.06-.24-.12-1.01-.37-1.93-1.19-.71-.63-1.19-1.42-1.33-1.66-.14-.24-.01-.37.1-.49.11-.11.28-.31.42-.47.14-.16.19-.27.28-.44.09-.18.05-.33-.02-.45-.06-.12-.54-1.3-.74-1.78-.19-.46-.39-.4-.54-.41h-.46c-.16 0-.42.06-.64.3-.22.24-.84.82-.84 2 0 1.18.86 2.32.98 2.48.12.16 1.69 2.58 4.09 3.62.57.25 1.02.39 1.37.5.57.18 1.1.16 1.51.1.46-.07 1.42-.58 1.62-1.14.2-.56.2-1.04.14-1.14-.06-.1-.22-.16-.46-.28z"/>`,
    },
    telegram: {
      label: "Telegram",
      svg: `<circle cx="12" cy="12" r="11" fill="#229ED9"/>
        <path fill="#fff" d="M17.6 7.3 15.7 17c-.14.63-.52.79-1.05.49l-2.9-2.14-1.4 1.35c-.15.15-.28.28-.58.28l.2-2.95 5.4-4.88c.24-.21-.05-.32-.36-.11l-6.67 4.2-2.87-.9c-.63-.2-.64-.63.13-.93l11.2-4.32c.52-.19.98.12.8.93z"/>`,
    },
    sheets: {
      label: "Google Sheets",
      svg: `<path fill="#0F9D58" d="M6 2h8l6 6v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z"/>
        <path fill="#0B8043" d="M14 2l6 6h-6z"/>
        <path fill="#fff" d="M7.4 11.6h9.2v8.2H7.4z"/>
        <path fill="#0F9D58" d="M8.4 12.6h3.1v1.9H8.4zm4.1 0h3.1v1.9h-3.1zm-4.1 2.9h3.1v1.9H8.4zm4.1 0h3.1v1.9h-3.1zm-4.1 2.9h3.1v1.4H8.4zm4.1 0h3.1v1.4h-3.1z"/>`,
    },
    github: {
      label: "GitHub",
      svg: `<path fill="#181717" d="M12 .3a12 12 0 0 0-3.8 23.4c.6.1.8-.3.8-.6v-2c-3.3.7-4-1.6-4-1.6-.6-1.4-1.4-1.8-1.4-1.8-1.1-.8.1-.8.1-.8 1.2.1 1.9 1.2 1.9 1.2 1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.8-1.6-2.7-.3-5.5-1.3-5.5-6 0-1.2.5-2.3 1.2-3.1-.1-.3-.5-1.5.1-3.2 0 0 1-.3 3.3 1.2a11.5 11.5 0 0 1 6 0C17.3 4.9 18.3 5.2 18.3 5.2c.6 1.7.2 2.9.1 3.2.8.8 1.2 1.9 1.2 3.1 0 4.7-2.8 5.7-5.5 6 .4.4.8 1.1.8 2.2v3.3c0 .3.2.7.8.6A12 12 0 0 0 12 .3z"/>`,
    },
    notion: {
      label: "Notion",
      vb: "0 0 256 268",
      svg: `<path fill="#FFF" d="M16.092 11.538 164.09.608c18.179-1.56 22.85-.508 34.28 7.801l47.243 33.282C253.406 47.414 256 48.975 256 55.207v182.527c0 11.439-4.155 18.205-18.696 19.24L65.44 267.378c-10.913.517-16.11-1.043-21.825-8.327L8.826 213.814C2.586 205.487 0 199.254 0 191.97V29.726c0-9.352 4.155-17.153 16.092-18.188Z"/>
        <path d="M164.09.608 16.092 11.538C4.155 12.573 0 20.374 0 29.726v162.245c0 7.284 2.585 13.516 8.826 21.843l34.789 45.237c5.715 7.284 10.912 8.844 21.825 8.327l171.864-10.404c14.532-1.035 18.696-7.801 18.696-19.24V55.207c0-5.911-2.336-7.614-9.21-12.66l-1.185-.856L198.37 8.409C186.94.1 182.27-.952 164.09.608ZM69.327 52.22c-14.033.945-17.216 1.159-25.186-5.323L23.876 30.778c-2.06-2.086-1.026-4.69 4.163-5.207l142.274-10.395c11.947-1.043 18.17 3.12 22.842 6.758l24.401 17.68c1.043.525 3.638 3.637.517 3.637L71.146 52.095l-1.819.125Zm-16.36 183.954V81.222c0-6.767 2.077-9.887 8.3-10.413L230.02 60.93c5.724-.517 8.31 3.12 8.31 9.879v153.917c0 6.767-1.044 12.49-10.387 13.008l-161.487 9.361c-9.343.517-13.489-2.594-13.489-10.921ZM212.377 89.53c1.034 4.681 0 9.362-4.681 9.897l-7.783 1.542v114.404c-6.758 3.637-12.981 5.715-18.18 5.715-8.308 0-10.386-2.604-16.609-10.396l-50.898-80.079v77.476l16.1 3.646s0 9.362-12.989 9.362l-35.814 2.077c-1.043-2.086 0-7.284 3.63-8.318l9.351-2.595V109.823l-12.98-1.052c-1.044-4.68 1.55-11.439 8.826-11.965l38.426-2.585 52.958 81.113v-71.76l-13.498-1.552c-1.043-5.733 3.111-9.896 8.3-10.404l35.84-2.087Z"/>`,
    },
    googlecalendar: {
      label: "Google Calendar",
      vb: "0 0 15 15",
      svg: `<path fill="#fff" d="M11.447 3.553H3.553v7.894h7.894z"/>
        <path fill="#ea4335" d="M11.447 15 15 11.447l-1.776-.303-1.777.303-.324 1.625z"/>
        <path fill="#188038" d="M0 11.447v2.369C0 14.47.53 15 1.184 15h2.369l.364-1.776-.364-1.777-1.936-.303z"/>
        <path fill="#1967d2" d="M15 3.553V1.184C15 .53 14.47 0 13.816 0h-2.369q-.324 1.322-.324 1.945 0 .624.324 1.608 1.179.337 1.777.337T15 3.553"/>
        <path fill="#fbbc04" d="M15 3.553h-3.553v7.894H15z"/>
        <path fill="#34a853" d="M11.447 11.447H3.553V15h7.894z"/>
        <path fill="#4285f4" d="M11.447 0H1.184C.53 0 0 .53 0 1.184v10.263h3.553V3.553h7.894z"/>
        <path fill="#4285f4" d="M5.172 9.677q-.444-.299-.61-.875l.684-.283q.093.355.326.551a.84.84 0 0 0 .56.194.86.86 0 0 0 .578-.204.65.65 0 0 0 .241-.52.65.65 0 0 0-.254-.527 1 1 0 0 0-.638-.204h-.396V7.13h.356q.328 0 .553-.178a.59.59 0 0 0 .225-.486.54.54 0 0 0-.2-.44.78.78 0 0 0-.511-.164q-.301 0-.48.16a.94.94 0 0 0-.258.396l-.678-.282q.134-.382.496-.674.362-.291.926-.292.416 0 .748.16.331.162.52.447.187.285.187.64 0 .362-.174.614-.175.252-.43.386v.04c.22.09.41.24.551.43q.215.288.215.69 0 .404-.204.719-.205.315-.564.496-.36.181-.808.182a1.67 1.67 0 0 1-.961-.298m4.207-3.399-.752.544-.376-.57L9.6 5.279h.517v4.59H9.38z"/>`,
    },
    googledocs: {
      label: "Google Docs",
      svg: `<path fill="#4285F4" d="M14.727 6.727H14V0H4.91c-.905 0-1.637.732-1.637 1.636v20.728c0 .904.732 1.636 1.636 1.636h14.182c.904 0 1.636-.732 1.636-1.636V6.727h-6zm-.545 10.455H7.09v-1.364h7.09v1.364zm2.727-3.273H7.091v-1.364h9.818v1.364zm0-3.273H7.091V9.273h9.818v1.363zM14.727 6h6l-6-6v6z"/>`,
    },
    googleslides: {
      label: "Google Slides",
      svg: `<path fill="#FBBC04" d="M16.09 15.273H7.91v-4.637h8.18v4.637zm1.728-8.523h2.91v15.614c0 .904-.733 1.636-1.637 1.636H4.909a1.636 1.636 0 0 1-1.636-1.636V1.636C3.273.732 4.005 0 4.909 0h9.068v6.75h3.841zm-.363 2.523H6.545v7.363h10.91V9.273zm-2.728-5.979V6h6.001l-6-6v3.294z"/>`,
    },
    linear: {
      label: "Linear",
      svg: `<path fill="#5E6AD2" d="M2.886 4.18A11.982 11.982 0 0 1 11.99 0C18.624 0 24 5.376 24 12.009c0 3.64-1.62 6.903-4.18 9.105L2.887 4.18ZM1.817 5.626l16.556 16.556c-.524.33-1.075.62-1.65.866L.951 7.277c.247-.575.537-1.126.866-1.65ZM.322 9.163l14.515 14.515c-.71.172-1.443.282-2.195.322L0 11.358a12 12 0 0 1 .322-2.195Zm-.17 4.862 9.823 9.824a12.02 12.02 0 0 1-9.824-9.824Z"/>`,
    },
    jira: {
      label: "Jira",
      svg: `<path fill="#0052CC" d="M11.571 11.513H0a5.218 5.218 0 0 0 5.232 5.215h2.13v2.057A5.215 5.215 0 0 0 12.575 24V12.518a1.005 1.005 0 0 0-1.005-1.005zm5.723-5.756H5.736a5.215 5.215 0 0 0 5.215 5.214h2.129v2.058a5.218 5.218 0 0 0 5.215 5.214V6.758a1.001 1.001 0 0 0-1.001-1.001zM23.013 0H11.455a5.215 5.215 0 0 0 5.215 5.215h2.129v2.057A5.215 5.215 0 0 0 24 12.483V1.005A1.001 1.001 0 0 0 23.013 0Z"/>`,
    },
    asana: {
      label: "Asana",
      svg: `<path fill="#F06A6A" d="M18.78 12.653c-2.882 0-5.22 2.336-5.22 5.22s2.338 5.22 5.22 5.22 5.22-2.34 5.22-5.22-2.336-5.22-5.22-5.22zm-13.56 0c-2.88 0-5.22 2.337-5.22 5.22s2.338 5.22 5.22 5.22 5.22-2.338 5.22-5.22-2.336-5.22-5.22-5.22zm12-6.525c0 2.883-2.337 5.22-5.22 5.22-2.882 0-5.22-2.337-5.22-5.22 0-2.88 2.338-5.22 5.22-5.22 2.883 0 5.22 2.34 5.22 5.22z"/>`,
    },
    hubspot: {
      label: "HubSpot",
      svg: `<path fill="#FF7A59" d="M18.164 7.93V5.084a2.198 2.198 0 001.267-1.978v-.067A2.2 2.2 0 0017.238.845h-.067a2.2 2.2 0 00-2.193 2.193v.067a2.196 2.196 0 001.252 1.973l.013.006v2.852a6.22 6.22 0 00-2.969 1.31l.012-.01-7.828-6.095A2.497 2.497 0 104.3 4.656l-.012.006 7.697 5.991a6.176 6.176 0 00-1.038 3.446c0 1.343.425 2.588 1.147 3.607l-.013-.02-2.342 2.343a1.968 1.968 0 00-.58-.095h-.002a2.033 2.033 0 102.033 2.033 1.978 1.978 0 00-.1-.595l.005.014 2.317-2.317a6.247 6.247 0 104.782-11.134l-.036-.005zm-.964 9.378a3.206 3.206 0 113.215-3.207v.002a3.206 3.206 0 01-3.207 3.207z"/>`,
    },
    stripe: {
      label: "Stripe",
      svg: `<path fill="#635BFF" d="M13.976 9.15c-2.172-.806-3.356-1.426-3.356-2.409 0-.831.683-1.305 1.901-1.305 2.227 0 4.515.858 6.09 1.631l.89-5.494C18.252.975 15.697 0 12.165 0 9.667 0 7.589.654 6.104 1.872 4.56 3.147 3.757 4.992 3.757 7.218c0 4.039 2.467 5.76 6.476 7.219 2.585.92 3.445 1.574 3.445 2.583 0 .98-.84 1.545-2.354 1.545-1.875 0-4.965-.921-6.99-2.109l-.9 5.555C5.175 22.99 8.385 24 11.714 24c2.641 0 4.843-.624 6.328-1.813 1.664-1.305 2.525-3.236 2.525-5.732 0-4.128-2.524-5.851-6.594-7.305h.003z"/>`,
    },
    quickbooks: {
      label: "QuickBooks",
      svg: `<path fill="#2CA01C" d="M12 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0zm.642 4.1335c.9554 0 1.7296.776 1.7296 1.7332v9.0667h1.6c1.614 0 2.9275-1.3156 2.9275-2.933 0-1.6173-1.3136-2.9333-2.9276-2.9333h-.6654V7.3334h.6654c2.5722 0 4.6577 2.0897 4.6577 4.667 0 2.5774-2.0855 4.6666-4.6577 4.6666H12.642zM7.9837 7.333h3.3291v12.533c-.9555 0-1.73-.7759-1.73-1.7332V9.0662H7.9837c-1.6146 0-2.9277 1.316-2.9277 2.9334 0 1.6175 1.3131 2.9333 2.9277 2.9333h.6654v1.7332h-.6654c-2.5725 0-4.6577-2.0892-4.6577-4.6665 0-2.5771 2.0852-4.6666 4.6577-4.6666Z"/>`,
    },
    intercom: {
      label: "Intercom",
      svg: `<path fill="#6AFDEF" d="M21 0H3C1.343 0 0 1.343 0 3v18c0 1.658 1.343 3 3 3h18c1.658 0 3-1.342 3-3V3c0-1.657-1.342-3-3-3zm-5.801 4.399c0-.44.36-.8.802-.8.44 0 .8.36.8.8v10.688c0 .442-.36.801-.8.801-.443 0-.802-.359-.802-.801V4.399zM11.2 3.994c0-.44.357-.799.8-.799s.8.359.8.799v11.602c0 .44-.357.8-.8.8s-.8-.36-.8-.8V3.994zm-4 .405c0-.44.359-.8.799-.8.443 0 .802.36.802.8v10.688c0 .442-.36.801-.802.801-.44 0-.799-.359-.799-.801V4.399zM3.199 6c0-.442.36-.8.802-.8.44 0 .799.358.799.8v7.195c0 .441-.359.8-.799.8-.443 0-.802-.36-.802-.8V6zM20.52 18.202c-.123.105-3.086 2.593-8.52 2.593-5.433 0-8.397-2.486-8.521-2.593-.335-.288-.375-.792-.086-1.128.285-.334.79-.375 1.125-.09.047.041 2.693 2.211 7.481 2.211 4.848 0 7.456-2.186 7.479-2.207.334-.289.839-.25 1.128.086.289.336.25.84-.086 1.128zm.281-5.007c0 .441-.36.8-.801.8-.441 0-.801-.36-.801-.8V6c0-.442.361-.8.801-.8.441 0 .801.357.801.8v7.195z"/>`,
    },
    zendesk: {
      label: "Zendesk",
      svg: `<path fill="#03363D" d="M12.914 2.904V16.29L24 2.905H12.914zM0 2.906C0 5.966 2.483 8.45 5.543 8.45s5.542-2.484 5.543-5.544H0zm11.086 4.807L0 21.096h11.086V7.713zm7.37 7.84c-3.063 0-5.542 2.48-5.542 5.543H24c0-3.06-2.48-5.543-5.543-5.543z"/>`,
    },
    discord: {
      label: "Discord",
      svg: `<path fill="#5865F2" d="M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z"/>`,
    },
    x: {
      label: "X",
      svg: `<path fill="#000000" d="M14.234 10.162 22.977 0h-2.072l-7.591 8.824L7.251 0H.258l9.168 13.343L.258 24H2.33l8.016-9.318L16.749 24h6.993zm-2.837 3.299-.929-1.329L3.076 1.56h3.182l5.965 8.532.929 1.329 7.754 11.09h-3.182z"/>`,
    },
    youtube: {
      label: "YouTube",
      svg: `<path fill="#FF0000" d="M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 0 0 .502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z"/>`,
    },
    reddit: {
      label: "Reddit",
      svg: `<path fill="#FF4500" d="M12 0C5.373 0 0 5.373 0 12c0 3.314 1.343 6.314 3.515 8.485l-2.286 2.286C.775 23.225 1.097 24 1.738 24H12c6.627 0 12-5.373 12-12S18.627 0 12 0Zm4.388 3.199c1.104 0 1.999.895 1.999 1.999 0 1.105-.895 2-1.999 2-.946 0-1.739-.657-1.947-1.539v.002c-1.147.162-2.032 1.15-2.032 2.341v.007c1.776.067 3.4.567 4.686 1.363.473-.363 1.064-.58 1.707-.58 1.547 0 2.802 1.254 2.802 2.802 0 1.117-.655 2.081-1.601 2.531-.088 3.256-3.637 5.876-7.997 5.876-4.361 0-7.905-2.617-7.998-5.87-.954-.447-1.614-1.415-1.614-2.538 0-1.548 1.255-2.802 2.803-2.802.645 0 1.239.218 1.712.585 1.275-.79 2.881-1.291 4.64-1.365v-.01c0-1.663 1.263-3.034 2.88-3.207.188-.911.993-1.595 1.959-1.595Zm-8.085 8.376c-.784 0-1.459.78-1.506 1.797-.047 1.016.64 1.429 1.426 1.429.786 0 1.371-.369 1.418-1.385.047-1.017-.553-1.841-1.338-1.841Zm7.406 0c-.786 0-1.385.824-1.338 1.841.047 1.017.634 1.385 1.418 1.385.785 0 1.473-.413 1.426-1.429-.046-1.017-.721-1.797-1.506-1.797Zm-3.703 4.013c-.974 0-1.907.048-2.77.135-.147.015-.241.168-.183.305.483 1.154 1.622 1.964 2.953 1.964 1.33 0 2.47-.81 2.953-1.964.057-.137-.037-.29-.184-.305-.863-.087-1.795-.135-2.769-.135Z"/>`,
    },
    obsidian: {
      label: "Obsidian",
      svg: `<path fill="#7C3AED" d="M19.355 18.538a68.967 68.959 0 0 0 1.858-2.954.81.81 0 0 0-.062-.9c-.516-.685-1.504-2.075-2.042-3.362-.553-1.321-.636-3.375-.64-4.377a1.707 1.707 0 0 0-.358-1.05l-3.198-4.064a3.744 3.744 0 0 1-.076.543c-.106.503-.307 1.004-.536 1.5-.134.29-.29.6-.446.914l-.31.626c-.516 1.068-.997 2.227-1.132 3.59-.124 1.26.046 2.73.815 4.481.128.011.257.025.386.044a6.363 6.363 0 0 1 3.326 1.505c.916.79 1.744 1.922 2.415 3.5zM8.199 22.569c.073.012.146.02.22.02.78.024 2.095.092 3.16.29.87.16 2.593.64 4.01 1.055 1.083.316 2.198-.548 2.355-1.664.114-.814.33-1.735.725-2.58l-.01.005c-.67-1.87-1.522-3.078-2.416-3.849a5.295 5.295 0 0 0-2.778-1.257c-1.54-.216-2.952.19-3.84.45.532 2.218.368 4.829-1.425 7.531zM5.533 9.938c-.023.1-.056.197-.098.29L2.82 16.059a1.602 1.602 0 0 0 .313 1.772l4.116 4.24c2.103-3.101 1.796-6.02.836-8.3-.728-1.73-1.832-3.081-2.55-3.831zM9.32 14.01c.615-.183 1.606-.465 2.745-.534-.683-1.725-.848-3.233-.716-4.577.154-1.552.7-2.847 1.235-3.95.113-.235.223-.454.328-.664.149-.297.288-.577.419-.86.217-.47.379-.885.46-1.27.08-.38.08-.72-.014-1.043-.095-.325-.297-.675-.68-1.06a1.6 1.6 0 0 0-1.475.36l-4.95 4.452a1.602 1.602 0 0 0-.513.952l-.427 2.83c.672.59 2.328 2.316 3.335 4.711.09.21.175.43.253.653z"/>`,
    },
    airtable: {
      label: "Airtable",
      svg: `<path fill="#18BFFF" d="M11.992 1.966c-.434 0-.87.086-1.28.257L1.779 5.917c-.503.208-.49.908.012 1.116l8.982 3.558a3.266 3.266 0 0 0 2.454 0l8.982-3.558c.503-.196.503-.908.012-1.116l-8.957-3.694a3.255 3.255 0 0 0-1.272-.257zM23.4 8.056a.589.589 0 0 0-.222.045l-10.012 3.877a.612.612 0 0 0-.38.564v8.896a.6.6 0 0 0 .821.552L23.62 18.1a.583.583 0 0 0 .38-.551V8.653a.6.6 0 0 0-.6-.596zM.676 8.095a.644.644 0 0 0-.48.19C.086 8.396 0 8.53 0 8.69v8.355c0 .442.515.737.908.54l6.27-3.006.307-.147 2.969-1.436c.466-.22.43-.908-.061-1.092L.883 8.138a.57.57 0 0 0-.207-.044z"/>`,
    },
    spotify: {
      label: "Spotify",
      svg: `<path fill="#1ED760" d="M12 0C5.4 0 0 5.4 0 12s5.4 12 12 12 12-5.4 12-12S18.66 0 12 0zm5.521 17.34c-.24.359-.66.48-1.021.24-2.82-1.74-6.36-2.101-10.561-1.141-.418.122-.779-.179-.899-.539-.12-.421.18-.78.54-.9 4.56-1.021 8.52-.6 11.64 1.32.42.18.479.659.301 1.02zm1.44-3.3c-.301.42-.841.6-1.262.3-3.239-1.98-8.159-2.58-11.939-1.38-.479.12-1.02-.12-1.14-.6-.12-.48.12-1.021.6-1.141C9.6 9.9 15 10.561 18.72 12.84c.361.181.54.78.241 1.2zm.12-3.36C15.24 8.4 8.82 8.16 5.16 9.301c-.6.179-1.2-.181-1.38-.721-.18-.601.18-1.2.72-1.381 4.26-1.26 11.28-1.02 15.721 1.621.539.3.719 1.02.419 1.56-.299.421-1.02.599-1.559.3z"/>`,
    },
    homeassistant: {
      label: "Home Assistant",
      svg: `<path fill="#18BCF2" d="M22.939 10.627 13.061.749a1.505 1.505 0 0 0-2.121 0l-9.879 9.878C.478 11.21 0 12.363 0 13.187v9c0 .826.675 1.5 1.5 1.5h9.227l-4.063-4.062a2.034 2.034 0 0 1-.664.113c-1.13 0-2.05-.92-2.05-2.05s.92-2.05 2.05-2.05 2.05.92 2.05 2.05c0 .233-.041.456-.113.665l3.163 3.163V9.928a2.05 2.05 0 0 1-1.15-1.84c0-1.13.92-2.05 2.05-2.05s2.05.92 2.05 2.05a2.05 2.05 0 0 1-1.15 1.84v8.127l3.146-3.146A2.051 2.051 0 0 1 18 12.239c1.13 0 2.05.92 2.05 2.05s-.92 2.05-2.05 2.05c-.25 0-.488-.047-.709-.13L12.9 20.602v3.088h9.6c.825 0 1.5-.675 1.5-1.5v-9c0-.825-.477-1.977-1.061-2.561z"/>`,
    },
    figma: {
      label: "Figma",
      svg: `<path fill="#F24E1E" d="M15.852 8.981h-4.588V0h4.588c2.476 0 4.49 2.014 4.49 4.49s-2.014 4.491-4.49 4.491zM12.735 7.51h3.117c1.665 0 3.019-1.355 3.019-3.019s-1.355-3.019-3.019-3.019h-3.117V7.51zm0 1.471H8.148c-2.476 0-4.49-2.014-4.49-4.49S5.672 0 8.148 0h4.588v8.981zm-4.587-7.51c-1.665 0-3.019 1.355-3.019 3.019s1.354 3.02 3.019 3.02h3.117V1.471H8.148zm4.587 15.019H8.148c-2.476 0-4.49-2.014-4.49-4.49s2.014-4.49 4.49-4.49h4.588v8.98zM8.148 8.981c-1.665 0-3.019 1.355-3.019 3.019s1.355 3.019 3.019 3.019h3.117V8.981H8.148zM8.172 24c-2.489 0-4.515-2.014-4.515-4.49s2.014-4.49 4.49-4.49h4.588v4.441c0 2.503-2.047 4.539-4.563 4.539zm-.024-7.51a3.023 3.023 0 0 0-3.019 3.019c0 1.665 1.365 3.019 3.044 3.019 1.705 0 3.093-1.376 3.093-3.068v-2.97H8.148zm7.704 0h-.098c-2.476 0-4.49-2.014-4.49-4.49s2.014-4.49 4.49-4.49h.098c2.476 0 4.49 2.014 4.49 4.49s-2.014 4.49-4.49 4.49zm-.097-7.509c-1.665 0-3.019 1.355-3.019 3.019s1.355 3.019 3.019 3.019h.098c1.665 0 3.019-1.355 3.019-3.019s-1.355-3.019-3.019-3.019h-.098z"/>`,
    },
    supabase: {
      label: "Supabase",
      svg: `<path fill="#3FCF8E" d="M11.9 1.036c-.015-.986-1.26-1.41-1.874-.637L.764 12.05C-.33 13.427.65 15.455 2.409 15.455h9.579l.113 7.51c.014.985 1.259 1.408 1.873.636l9.262-11.653c1.093-1.375.113-3.403-1.645-3.403h-9.642z"/>`,
    },
    shopify: {
      label: "Shopify",
      svg: `<path fill="#7AB55C" d="M15.337 23.979l7.216-1.561s-2.604-17.613-2.625-17.73c-.018-.116-.114-.192-.211-.192s-1.929-.136-1.929-.136-1.275-1.274-1.439-1.411c-.045-.037-.075-.057-.121-.074l-.914 21.104h.023zM11.71 11.305s-.81-.424-1.774-.424c-1.447 0-1.504.906-1.504 1.141 0 1.232 3.24 1.715 3.24 4.629 0 2.295-1.44 3.76-3.406 3.76-2.354 0-3.54-1.465-3.54-1.465l.646-2.086s1.245 1.066 2.28 1.066c.675 0 .975-.545.975-.932 0-1.619-2.654-1.694-2.654-4.359-.034-2.237 1.571-4.416 4.827-4.416 1.257 0 1.875.361 1.875.361l-.945 2.715-.02.01zM11.17.83c.136 0 .271.038.405.135-.984.465-2.064 1.639-2.508 3.992-.656.213-1.293.405-1.889.578C7.697 3.75 8.951.84 11.17.84V.83zm1.235 2.949v.135c-.754.232-1.583.484-2.394.736.466-1.777 1.333-2.645 2.085-2.971.193.501.309 1.176.309 2.1zm.539-2.234c.694.074 1.141.867 1.429 1.755-.349.114-.735.231-1.158.366v-.252c0-.752-.096-1.371-.271-1.871v.002zm2.992 1.289c-.02 0-.06.021-.078.021s-.289.075-.714.21c-.423-1.233-1.176-2.37-2.508-2.37h-.115C12.135.209 11.669 0 11.265 0 8.159 0 6.675 3.877 6.21 5.846c-1.194.365-2.063.636-2.16.674-.675.213-.694.232-.772.87-.075.462-1.83 14.063-1.83 14.063L15.009 24l.927-21.166z"/>`,
    },
    zoom: {
      label: "Zoom",
      vb: "0 0 18 18",
      svg: `<path fill="#0b5cff" d="M12.694 0H5.306A5.31 5.31 0 0 0 0 5.306v7.388A5.31 5.31 0 0 0 5.306 18h7.388A5.31 5.31 0 0 0 18 12.694V5.306A5.31 5.31 0 0 0 12.694 0m-1.551 11.308c0 .383-.31.692-.692.692H4.716A1.716 1.716 0 0 1 3 10.284V6.263c0-.382.31-.692.692-.692h5.735c.947 0 1.716.769 1.716 1.717zM15 11.227c0 .336-.37.542-.656.363l-2.143-1.339A.43.43 0 0 1 12 9.888V7.684c0-.148.076-.285.201-.363l2.143-1.34a.428.428 0 0 1 .656.364z"/>`,
    },
    linkedin: {
      label: "LinkedIn",
      svg: `<path fill="#fff" d="M3 5C3 3.89543 3.89543 3 5 3H19C20.1046 3 21 3.89543 21 5V19C21 20.1046 20.1046 21 19 21H5C3.89543 21 3 20.1046 3 19V5Z"/>
        <path fill="#0A66C2" d="M18.3375 18.3375H15.6705V14.16C15.6705 13.164 15.6525 11.8815 14.283 11.8815C12.894 11.8815 12.681 12.9675 12.681 14.0865V18.3375H10.014V9.74702H12.5745V10.9215H12.6105C13.1325 10.0305 14.1045 9.49652 15.1365 9.53402C17.8395 9.53402 18.339 11.3115 18.339 13.626L18.3375 18.3375ZM7.005 8.57252C6.59531 8.57055 6.20294 8.40703 5.9131 8.11748C5.62327 7.82792 5.45937 7.43571 5.457 7.02602C5.457 6.17702 6.156 5.47802 7.005 5.47802C7.854 5.47802 8.5515 6.17702 8.553 7.02602C8.553 7.87502 7.854 8.57252 7.005 8.57252ZM8.3385 18.3375H5.6685V9.74702H8.3385V18.3375ZM19.665 3.00002H4.3275C3.97973 2.998 3.64521 3.13331 3.39663 3.37655C3.14806 3.61978 3.00553 3.95129 3 4.29902V19.701C3.00553 20.0488 3.14806 20.3803 3.39663 20.6235C3.64521 20.8667 3.97973 21.002 4.3275 21H19.6665C20.0151 21.0028 20.3507 20.868 20.6004 20.6247C20.8501 20.3815 20.9937 20.0496 21 19.701V4.29752C20.9937 3.94926 20.85 3.61762 20.6002 3.37486C20.3504 3.1321 20.0148 2.9979 19.6665 3.00152L19.665 3.00002Z"/>`,
    },
  };
  // Simple Icons dropped LinkedIn, Slack, Salesforce, Apple Health and Polymarket
  // (trademark requests), so there is no CC0 mark to vendor for these. Slack and
  // LinkedIn now come from Imagine's own icon set above. For the rest a wordmark
  // plate is the honest option: nobody mistakes a letter for a logo, and it
  // beats an emoji that only rhymes with the product. Brand hex only where it is
  // well published; the two we cannot source a colour for stay on a neutral
  // plate rather than guess.
  const LETTER = {
    salesforce: { label: "Salesforce", text: "S", bg: "#00A1E0" },
    applehealth: { label: "Apple Health", text: "H" },
    polymarket: { label: "Polymarket", text: "P" },
  };
  function letterTile(key, size = 34) {
    const l = LETTER[key];
    if (!l) return brandTile(key, size);
    const fs = Math.max(9, Math.round(size * (l.text.length > 1 ? 0.34 : 0.42)));
    const style = l.bg ? `background:${l.bg};border-color:${l.bg};color:#fff` : "";
    return `<span class="bt bt-l" title="${esc(l.label)}"
      style="width:${size}px;height:${size}px;font-size:${fs}px;${style}"
      ><i>${esc(l.text)}</i></span>`;
  }
  // A brand tile: the logo on a light plate, the way app grids show integrations.
  function brandTile(key, size = 34) {
    const b = BRAND[key];
    const inner = Math.round(size * 0.6);
    if (!b) {
      // Not a branded service — a glyph is the honest representation.
      return `<span class="bt" style="width:${size}px;height:${size}px"
        title="${esc(connMeta(key).label)}">${ic(CONN_ICON[key] || "link", inner)}</span>`;
    }
    return `<span class="bt" style="width:${size}px;height:${size}px" title="${esc(b.label)}">
      <svg width="${inner}" height="${inner}" viewBox="${b.vb || "0 0 24 24"}" aria-hidden="true"
        focusable="false">${b.svg}</svg></span>`;
  }
  // Inline mark with no plate, for dense rows.
  function brandMark(key, size = 16) {
    const b = BRAND[key];
    if (!b) return ic(CONN_ICON[key] || "link", size);
    return `<svg class="bm" width="${size}" height="${size}" viewBox="${b.vb || "0 0 24 24"}"
      aria-hidden="true" focusable="false"><title>${esc(b.label)}</title>${b.svg}</svg>`;
  }

  async function vaultCommit(key, scope) {
    const el = $("#vk-in");
    const value = (el && el.value || "").trim();
    if (!value) { toast("Nothing to save — paste a value first."); el?.focus(); return; }
    try {
      const r = await fetch("/local/vault", { method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key, scope, value }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || r.status);
      // Re-read rather than assume: the write may land differently than asked
      // (the host normalises the key), and a stale local copy would then lie.
      S.vault = null; S.setup = null; S.readiness = null; S.vaultEditKey = null;
      await Promise.all([loadVault(), loadSetup()]);
      toast(`${key} saved on ${scope === "global" ? "the machine" : cap(scope)}`);
      openVaultAgent(scope); renderSettings();
    } catch (err) { toast("Couldn't save: " + (err.message || err)); }
  }
  async function vaultRemoveKey(key, scope) {
    try {
      const r = await fetch(`/local/vault?key=${encodeURIComponent(key)}&scope=${encodeURIComponent(scope)}`,
        { method: "DELETE" });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.status);
      S.vault = null; S.setup = null; S.readiness = null; S.vaultEditKey = null;
      await Promise.all([loadVault(), loadSetup()]);
      toast(`Removed ${key}`); openVaultAgent(scope); renderSettings();
    } catch (err) { toast("Couldn't remove: " + (err.message || err)); }
  }

  // ── Markdown ─────────────────────────────────────────────────────────────
  // Deliverables are .md files and were shown as raw <pre>, so a briefing with
  // headings and tables read as one monospace wall. Escapes first, then formats,
  // so nothing in a file can inject markup. Presentation lives entirely in the
  // .md stylesheet, which is a transcription of the Chatly typography doc.
  function mdRender(src) {
    const lines = String(src || "").replace(/\r\n?/g, "\n").split("\n");
    const out = [];
    let i = 0, para = [], listStack = [];
    const inline = (t) => esc(t)
      .replace(/`([^`]+)`/g, (m, c) => `<code>${c}</code>`)
      .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (m, a, u) => `<img alt="${a}" src="${u}">`)
      .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, a, u) =>
        `<a href="${u}" target="_blank" rel="noopener">${a}</a>`)
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|\W)\*([^*\n]+)\*(?=\W|$)/g, "$1<em>$2</em>");
    // Each block carries chatly's `data-markdown` name. Vertical rhythm in the
    // stylesheet is keyed on the (previous, next) pair rather than per-element
    // margins, so these attributes are what produce the spacing — dropping one
    // makes that block collapse against its neighbour.
    const flushPara = () => { if (para.length) { out.push(`<p data-markdown="paragraph">${inline(para.join(" "))}</p>`); para = []; } };
    const closeLists = (toDepth = 0) => {
      while (listStack.length > toDepth) out.push(`</${listStack.pop()}>`);
    };
    const flush = () => { flushPara(); closeLists(); };

    while (i < lines.length) {
      const raw = lines[i], line = raw.trim();
      // fenced code
      if (/^```/.test(line)) {
        flush();
        const buf = []; i++;
        while (i < lines.length && !/^```/.test(lines[i].trim())) buf.push(lines[i++]);
        i++;
        out.push(`<pre data-markdown="code-block"><code>${esc(buf.join("\n"))}</code></pre>`);
        continue;
      }
      // table: a header row followed by a |---| separator
      if (line.startsWith("|") && /^\|[\s:|-]+\|$/.test((lines[i + 1] || "").trim())) {
        flush();
        const cells = (r) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
        const head = cells(line); i += 2;
        const body = [];
        while (i < lines.length && lines[i].trim().startsWith("|")) body.push(cells(lines[i++]));
        out.push(`<table data-markdown="table"><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead>`
          + `<tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`);
        continue;
      }
      let m;
      if ((m = line.match(/^(#{1,6})\s+(.*)$/))) {
        flush(); out.push(`<h${m[1].length} data-markdown="heading-${m[1].length}">${inline(m[2])}</h${m[1].length}>`); i++; continue;
      }
      if (/^([-*_])\1{2,}$/.test(line)) { flush(); out.push(`<hr data-markdown="horizontal-rule">`); i++; continue; }
      if ((m = line.match(/^>\s?(.*)$/))) {
        flush(); const buf = [];
        while (i < lines.length && /^>/.test(lines[i].trim())) buf.push(lines[i++].trim().replace(/^>\s?/, ""));
        // The quote renders as a flex row: a rail beside ONE content column.
        // Without this wrapper each paragraph becomes its own flex item and they
        // sit side by side instead of stacking.
        out.push(`<blockquote data-markdown="blockquote"><div class="bq-body">${
          buf.filter(Boolean).map((b) => `<p data-markdown="paragraph">${inline(b)}</p>`).join("")}</div></blockquote>`);
        continue;
      }
      if ((m = raw.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/))) {
        flushPara();
        const depth = Math.floor(m[1].replace(/\t/g, "  ").length / 2) + 1;
        const tag = /\d/.test(m[2]) ? "ol" : "ul";
        while (listStack.length > depth) out.push(`</${listStack.pop()}>`);
        if (listStack.length < depth) {
          out.push(`<${tag} data-markdown="${tag === "ol" ? "ordered" : "unordered"}-list">`); listStack.push(tag);
        }
        out.push(`<li data-markdown="list-item">${inline(m[3])}</li>`);
        i++; continue;
      }
      if (!line) { flushPara(); closeLists(); i++; continue; }
      para.push(line); i++;
    }
    flush();
    return out.join("\n");
  }
  const isMd = (path) => /\.(md|markdown|txt)$/i.test(String(path || ""));

  // ---------------------------------------------------------------- boot
  document.querySelectorAll("#nav button").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));

  // Chatly shell: real greeting, window clock, prompt → real task
  const heroEl = $("#hero-title"); if (heroEl) heroEl.textContent = `Hey ${USER}, what do you want to work on?`;
  function tickClock() {
    // Chatly's MenuBarClock is two separate spans 16px apart (gap-4), not one
    // string: "Wed, August 13" then "8:29 PM". Refreshed every 30s.
    const d = new Date();
    const day = d.toLocaleDateString("en-US", { weekday: "short", month: "long", day: "numeric" });
    const time = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
    document.querySelectorAll(".clock").forEach((el) => {
      el.innerHTML = `<span>${esc(day)}</span><span>${esc(time)}</span>`;
    });
  }
  tickClock(); setInterval(tickClock, 30000);

  function paintDockBadge() {
    // "Waiting on you" count on the Foreman dock tile - same source as the board.
    const b = document.getElementById("dock-badge"); if (!b) return;
    let n = 0; try { n = columns().needsYes.length; } catch {}
    b.hidden = !n; if (n) b.textContent = n > 99 ? "99+" : String(n);
  }
  // ---- chatly home surface + dock ------------------------------------------
  // Welcome heading: NBSP-joined name so a tight line wraps the whole name.
  {
    const wn = $("#welcome-name");
    if (wn) {
      const nm = (ST.identity.owner || USER || "").trim();
      if (nm) wn.textContent = nm.replace(/ /g, "\u00a0"); else wn.remove();
    }
  }
  // Dock: collapsed to the notch by default; hover expands, leaving collapses
  // after 300ms (chatly's DOCK_COLLAPSE_DELAY_MS); the notch pins it open and
  // the preference persists.
  const dockWrap = $("#dockwrap"), dockNotch = $("#docknotch");
  let dockPinned = false; try { dockPinned = localStorage.getItem("dockPin") === "1"; } catch {}
  let dockT = null;
  if (dockWrap) {
    if (dockPinned) dockWrap.classList.add("expanded");
    dockWrap.addEventListener("pointerenter", () => { clearTimeout(dockT); dockWrap.classList.add("expanded"); });
    dockWrap.addEventListener("pointerleave", () => {
      if (dockPinned) return;
      clearTimeout(dockT); dockT = setTimeout(() => dockWrap.classList.remove("expanded"), 300);
    });
    if (dockNotch) dockNotch.addEventListener("click", (e) => {
      e.stopPropagation();
      const wasExpanded = dockWrap.classList.contains("expanded");
      dockPinned = !dockPinned; try { localStorage.setItem("dockPin", dockPinned ? "1" : "0"); } catch {}
      if (dockPinned) dockWrap.classList.add("expanded");
      else if (!dockWrap.matches(":hover")) dockWrap.classList.remove("expanded");
      // Pinning an already-open dock plays chatly's press bounce on the pill
      // (DOCK_PIN_PRESS_KEYFRAMES, 200ms ease-in-out).
      const pill = $("#dock");
      if (dockPinned && wasExpanded && pill && pill.animate) {
        pill.animate([
          { transform: "translateY(0) scale(1)" },
          { transform: "translateY(10px) scale(0.94)" },
          { transform: "translateY(0) scale(1)" },
        ], { duration: 200, easing: "ease-in-out" });
      }
    });
  }
  // Launcher: filter the tiles as you type, and click-outside-the-card closes —
  // both straight from chatly's tools modal.
  {
    const asq = $("#as-q"), grid = document.querySelector(".as-grid"),
      empty = document.querySelector(".as-empty"), store = $("#appstore");
    if (asq && grid) asq.addEventListener("input", () => {
      const s = asq.value.trim().toLowerCase();
      let hits = 0;
      grid.querySelectorAll(".as-app").forEach((row) => {
        const name = (row.querySelector(".as-name") || {}).textContent || "";
        const hit = !s || name.toLowerCase().includes(s);
        row.hidden = !hit; if (hit) hits++;
      });
      if (empty) empty.hidden = hits > 0;
    });
    if (store) store.addEventListener("click", (e) => {
      if (e.target === store) setStore(false);
    });
  }
  // The home surface animates in on first paint too, not only on return.
  { const h = $("#oshome"); if (h) h.classList.add("stagger"); }

  // ---- resizable split (chatly artifact-drawer geometry) -------------------
  // Drag the 16px strip between chat and the OS panel. newWidth counts from the
  // shell's right edge; clamps are chatly's: panel >= 400px, chat keeps 516px.
  // Width persists per browser. Transitions are CSS-only and disabled during a
  // drag via .chatly.dragging, so live drags track the pointer 1:1.
  (function splitInit() {
    const shell = document.querySelector(".chatly"), os = document.querySelector(".os"),
      grip = $("#split");
    if (!shell || !os || !grip) return;
    const CHAT_MIN = 516, OS_MIN = 400, GRIP_W = 16;
    const railW = () => { const r = shell.querySelector(".rail"); return r ? r.offsetWidth : 0; };
    const clampW = (w) => {
      const max = shell.clientWidth - railW() - GRIP_W - CHAT_MIN;
      return Math.max(OS_MIN, Math.min(w, Math.max(OS_MIN, max)));
    };
    const apply = (w) => { os.style.width = clampW(w) + "px"; };
    const saved = parseInt(localStorage.getItem("osW") || "", 10);
    apply(saved || Math.floor((shell.clientWidth - railW()) * 0.5));
    grip.addEventListener("pointerdown", (e) => {
      e.preventDefault(); grip.setPointerCapture(e.pointerId);
      shell.classList.add("dragging");
      document.body.style.cursor = "col-resize"; document.body.style.userSelect = "none";
      const move = (ev) => apply(shell.getBoundingClientRect().right - ev.clientX - GRIP_W / 2);
      const up = () => {
        shell.classList.remove("dragging");
        document.body.style.cursor = ""; document.body.style.userSelect = "";
        localStorage.setItem("osW", parseInt(os.style.width, 10) || "");
        grip.removeEventListener("pointermove", move);
        grip.removeEventListener("pointerup", up); grip.removeEventListener("pointercancel", up);
      };
      grip.addEventListener("pointermove", move);
      grip.addEventListener("pointerup", up); grip.addEventListener("pointercancel", up);
    });
    // window resizes re-clamp so the chat column never dips under its minimum
    window.addEventListener("resize", () => { const w = parseInt(os.style.width, 10); if (w) apply(w); });
  })();
  const promptEl = $("#prompt-input");
  // Chatly only renders the submit button once there is a prompt — upstream a mic
  // occupies that slot while the box is empty, and the button springs in on the
  // first character. It also draws the brand glow ring on the agent-dashboard
  // routes, which is what this screen is, and a glowing submit flips to the light
  // fill with a dark glyph. Both are pure class toggles.
  function syncComposer() {
    const box = document.querySelector(".prompt-box");
    const wrap = document.querySelector(".pa-send-wrap");
    const model = document.querySelector(".pa-model");
    if (box) box.classList.toggle("has-text", !!(promptEl && promptEl.value.trim()));
    if (wrap) wrap.classList.toggle("glow", /ultra/i.test((model && model.textContent) || ""));
  }
  // Chatly send button: the 32px circle submits exactly like Enter.
  const sendBtn = $("#prompt-send");
  if (sendBtn) sendBtn.addEventListener("click", () => {
    if (!promptEl) return;
    const text = promptEl.value.trim(); if (!text) return;
    promptEl.value = ""; if (mentionEl) mentionEl.hidden = true; syncComposer();
    handleSend(text);
  });
  if (promptEl) {
    promptEl.addEventListener("input", updateMention);
    promptEl.addEventListener("input", syncComposer);
    promptEl.addEventListener("keydown", (ev) => {
      const open = mentionEl && !mentionEl.hidden && mentionMatches.length;
      if (open && ["ArrowDown", "ArrowUp", "Tab", "Escape"].includes(ev.key)) {
        ev.preventDefault();
        if (ev.key === "Escape") { mentionEl.hidden = true; return; }
        if (ev.key === "Tab") return acceptMention(mentionMatches[mentionIdx].name);
        mentionIdx = (mentionIdx + (ev.key === "ArrowDown" ? 1 : mentionMatches.length - 1)) % mentionMatches.length;
        return updateMention();
      }
      if (ev.key === "Enter") {
        if (open) { ev.preventDefault(); return acceptMention(mentionMatches[mentionIdx].name); }
        const text = promptEl.value.trim(); if (!text) return;
        promptEl.value = ""; if (mentionEl) mentionEl.hidden = true; syncComposer();
        handleSend(text);
      }
    });
  }
  syncComposer();
  document.querySelectorAll(".hero .chip").forEach((c) => c.addEventListener("click", () => {
    if (c.dataset.send) return handleSend(c.dataset.send);
    if (promptEl) { promptEl.value = c.dataset.fill || c.textContent.trim(); promptEl.focus(); promptEl.dispatchEvent(new Event("input", { bubbles: true })); }
  }));

  // deep-link: #ai (open app), #home/1..5 (home variant), #tasks, #tasks/calendar,
  // #files, #hire, #configure. No hash = desktop.
  // #skills and #settings are retired but still bookmarked — they resolve to
  // Configure (which absorbed both) rather than opening a blank app.
  S.homeVariant = Math.min(5, Math.max(1, ST.ui.homeVariant || 1));
  S.teamCollapsed = !!ST.ui.teamCollapsed;
  S.approvalVariant = Math.min(5, Math.max(1, ST.ui.approvalVariant || 1));
  (function fromHash() {
    const raw = location.hash.replace(/^#/, "");
    const [t, v, w] = raw.split("/");
    // TAB_ALIAS is the same map setTab() uses, so a bookmark and a button can
    // never disagree about where a retired tab goes.
    const tab = TAB_ALIAS[t] || t;
    const tabs = ROUTABLE;
    if (tabs.includes(tab)) S.tab = tab;
    if (tab === "home" && /^[1-5]$/.test(v || "")) S.homeVariant = +v;
    if (t === "agent" && v) { S.tab = "home"; S._openAgent = v; if (/^[1-4]$/.test(w || "")) S.agentView = +w; }
    // #onboard/<agent>[/1-4] — review the post-hire setup flow on a real agent
    // without having to hire someone again. Experiment chrome only.
    if (t === "onboard" && v) { S.tab = "home"; S._openOnboard = v; S.obExperiment = true;
      if (/^[1-4]$/.test(w || "")) S.obVariant = +w; }
    if (v && ["board", "calendar", "list"].includes(v)) S.taskView = v;
    document.querySelectorAll("#nav button").forEach((b) => b.classList.toggle("active", b.dataset.tab === S.tab));
    if (raw && (tabs.includes(tab) || t === "ai" || t === "agent" || t === "onboard")) S._openOnBoot = true;
  })();
  // A hash-only change is a same-document navigation: no reload, so fromHash()
  // above never runs again. Without this, pasting #tasks into the address bar of
  // an already-open app silently does nothing.
  window.addEventListener("hashchange", () => {
    const t = (location.hash.replace(/^#/, "").split("/")[0] || "").trim();
    if (!t || t === "ai") return;
    const tab = TAB_ALIAS[t] || t;
    if (ROUTABLE.includes(tab) && tab !== S.tab) setTab(tab);
  });
  if (S._openOnBoot) openApp("ai");
  setConn(false, "connecting…");
  refresh(true).then(() => { render(); if (S._openAgent) { openAgent(S._openAgent); S._openAgent = null; }
    if (S._openOnboard) { const a = S._openOnboard; S._openOnboard = null; loadPresets().then(() => {
      const pr = (S.presets || []).find((x) => x.key === a);
      openAgentSetup(a, pr ? pr.title : cap(a), pr ? pr.icon : "\u{1F9D1}\u200D\u{1F4BC}"); }); }
    maybeOnboard(); });
  // Idle background poll — the WebSocket push (/live) only works on a same-origin
  // deploy (proxy_server serving the SPA itself). On a split deploy (static site
  // on Vercel, backend behind a tunnel) there's no live socket, so without this
  // the board only updates on tab switches / manual actions. Skip a tick when the
  // tighter 2s active-task poll already has one in flight, to avoid doubling up.
  setInterval(() => { if (!S._activePoll) refresh(false); }, 6000);
  window.S = S;   // dev handle: inspect live state from the console
  connectLive();
  // Push handles freshness; polling is only a safety net (and the sole path if
  // the socket can't open at all).
  S.poll = setInterval(() => {
    if (document.visibilityState !== "visible") return;
    if (S.live && !Object.keys(S.activity).length) return;
    refresh(false);
  }, 5000);
})();
