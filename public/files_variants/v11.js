/* Files variant 11 — "Overview": the flagship Files+Outputs experience.
   Combines Search's fast filtering with a real dashboard layout (categories,
   per-agent folders, recent list, storage breakdown) AND real filesystem
   browsing into each agent's actual workspace directory — not just kanban
   attachments. Every number here is derived from a real endpoint:
     - GET /local/outputs        (task attachments -> task/agent, unchanged)
     - GET /api/files?path=...   (the real filesystem, same as the harness)
     - GET /local/storage        (real `du` over each agent's workspace)
   No fabricated rows, counts, or sizes anywhere — an empty bucket is omitted,
   not padded. */
(() => {
  const EXT = {
    documents: ["md", "txt", "docx", "doc", "pdf", "rtf"],
    images: ["png", "jpg", "jpeg", "gif", "svg", "webp"],
    data: ["csv", "json", "xlsx", "xls", "yaml", "yml"],
  };
  const CAT_META = {
    documents: { label: "Documents", icon: "📄", color: "var(--brand)" },
    images: { label: "Images", icon: "🖼️", color: "var(--info)" },
    data: { label: "Data", icon: "📊", color: "var(--success)" },
    other: { label: "Other", icon: "🗂️", color: "var(--warning)" },
  };
  function bucketOf(name) {
    const ext = String(name || "").split(".").pop().toLowerCase();
    for (const [k, list] of Object.entries(EXT)) if (list.includes(ext)) return k;
    return "other";
  }

  // ---- module state -------------------------------------------------------
  let _list = [], _ctx = null;
  let _query = "", _category = null;
  let _folder = null;    // { profile, root, cur:{path,parent,entries}, open:{path,text} }
  let _storage = null;   // /local/storage result, fetched once

  function categories() {
    const by = {};
    _list.forEach((o) => { const k = bucketOf(o.name); (by[k] ||= { count: 0, size: 0, items: [] }); by[k].count++; by[k].size += (o.size || 0); by[k].items.push(o); });
    return by;
  }
  function filteredOutputs() {
    const q = _query.trim().toLowerCase();
    return _list
      .filter((o) => !_category || bucketOf(o.name) === _category)
      .filter((o) => !q || (o.name + " " + (o.task_title || "") + " " + (o.assignee || "")).toLowerCase().includes(q));
  }

  // ---- categories row -------------------------------------------------
  function catsHTML() {
    const by = categories();
    const tiles = Object.entries(CAT_META).filter(([k]) => by[k]).map(([k, m]) => `
      <button class="fv11-cat ${_category === k ? "on" : ""}" data-fv11-cat="${k}" style="--cc:${m.color}">
        <span class="fv11-cat-ico">${m.icon}</span>
        <span class="fv11-cat-t"><b>${m.label}</b><em>${by[k].count} file${by[k].count === 1 ? "" : "s"} · ${_ctx.fmtSize(by[k].size)}</em></span>
      </button>`).join("");
    return tiles || `<div class="ph-sub">No outputs yet — categories fill in as your team attaches files.</div>`;
  }

  // ---- team folders row -------------------------------------------------
  function foldersHTML() {
    const profiles = (_ctx.profiles() || []).filter((p) => !p.is_default);
    if (!profiles.length) return `<div class="ph-sub">No teammates yet.</div>`;
    return profiles.map((p) => {
      const n = _list.filter((o) => o.assignee === p.name).length;
      const kb = _storage && _storage.by_agent && _storage.by_agent[p.name];
      return `<button class="fv11-folder ${_folder && _folder.profile === p.name ? "on" : ""}" data-fv11-folder="${_ctx.esc(p.name)}">
        ${_ctx.mascot(p.name, 30)}
        <span class="fv11-folder-t"><b>${_ctx.esc(_ctx.cap(p.name))}</b>
          <em>${n} output${n === 1 ? "" : "s"}${kb != null ? ` · ${_ctx.fmtSize(kb)} on disk` : ""}</em></span>
        <span class="fv11-folder-go">📁</span>
      </button>`;
    }).join("");
  }

  // ---- recent outputs list (default stream) -------------------------------------------------
  function fileIcon(o) { return CAT_META[bucketOf(o.name)].icon; }
  function recentHTML() {
    const rows = filteredOutputs();
    if (!_list.length) return `<div class="empty">Nothing produced yet — outputs appear here the moment an agent attaches a file to a task.</div>`;
    if (!rows.length) return `<div class="empty">No files match${_query ? ` “${_ctx.esc(_query)}”` : ""}${_category ? ` in ${CAT_META[_category].label}` : ""}.</div>`;
    return `<div class="fv11-list">${rows.map((o) => `
      <div class="fv11-row" data-fv-open="${o.id}">
        <span class="fv11-row-ico">${fileIcon(o)}</span>
        <span class="fv11-row-name">${_ctx.esc(o.name)}</span>
        <span class="fv11-row-meta">${_ctx.mascot(o.assignee, 16)}${_ctx.esc(_ctx.cap(o.assignee || ""))} · ${_ctx.esc(o.task_title || "")}</span>
        <span class="fv11-row-sz">${_ctx.fmtSize(o.size)}</span>
        <span class="fv11-row-time">${_ctx.esc(_ctx.ago(o.created_at))}</span>
      </div>`).join("")}</div>`;
  }

  // ---- real filesystem browser (when a folder tile is opened) -------------------------------------------------
  async function openFolder(profileName) {
    const prof = (_ctx.profiles() || []).find((p) => p.name === profileName);
    if (!prof) return;
    const root = prof.path + "/workspace";
    _folder = { profile: profileName, root, cur: null, open: null };
    paintStream();
    await loadDir(root);
  }
  function closeFolder() { _folder = null; paintStream(); }
  async function loadDir(path) {
    try {
      const d = await fetch("/api/files?path=" + encodeURIComponent(path)).then((r) => r.json());
      _folder.cur = { path: d.path || path, parent: d.parent, entries: d.entries || [] };
    } catch (e) { _folder.cur = { path, parent: null, entries: [], err: String(e.message || e) }; }
    _folder.open = null;
    paintStream();
  }
  function decodeDataUrl(dataUrl) {
    const i = dataUrl.indexOf(",");
    const b64 = i >= 0 ? dataUrl.slice(i + 1) : dataUrl;
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
    try { return new TextDecoder("utf-8").decode(bytes); } catch (e) { return bin; }
  }
  async function openFileInFolder(path) {
    _folder.open = { path, text: null };
    paintStream();
    try {
      const d = await fetch("/api/files/read?path=" + encodeURIComponent(path)).then((r) => r.json().catch(() => r.text()));
      _folder.open.text = typeof d === "string" ? d
        : typeof d.content === "string" ? d.content
        : typeof d.data_url === "string" ? decodeDataUrl(d.data_url)
        : JSON.stringify(d, null, 2);
    } catch (e) { _folder.open.text = "Could not open this file: " + (e.message || e); }
    paintStream();
  }
  function folderHTML() {
    const f = _folder;
    if (!f.cur) return `<div class="fv11-fs"><div class="fv11-fs-tree"><span class="spin"></span> Opening ${_ctx.esc(_ctx.cap(f.profile))}'s workspace…</span></div></div>`;
    const q = _query.trim().toLowerCase();
    const entries = (f.cur.entries || []).slice()
      .filter((e) => !q || e.name.toLowerCase().includes(q))
      .sort((a, b) => (b.is_directory - a.is_directory) || a.name.localeCompare(b.name));
    const tree = `
      <div class="fv11-crumb">${_ctx.esc(f.cur.path || "")}</div>
      ${f.cur.parent ? `<div class="fv11-fs-row fv11-fs-dir" data-fv11-cd="${_ctx.esc(f.cur.parent)}">📁 ..</div>` : ""}
      ${entries.map((e) => e.is_directory
        ? `<div class="fv11-fs-row fv11-fs-dir" data-fv11-cd="${_ctx.esc(e.path)}">📁 ${_ctx.esc(e.name)}</div>`
        : `<div class="fv11-fs-row ${f.open && f.open.path === e.path ? "sel" : ""}" data-fv11-open-file="${_ctx.esc(e.path)}">📄 ${_ctx.esc(e.name)}<span class="fv11-fs-sz">${_ctx.fmtSize(e.size)}</span></div>`).join("")}
      ${!entries.length ? `<div class="fv11-fs-empty">Empty folder.</div>` : ""}
      ${f.cur.err ? `<div class="fv11-fs-empty" style="color:var(--danger)">${_ctx.esc(f.cur.err)}</div>` : ""}`;
    const viewer = !f.open ? `<div class="fv11-fs-empty">Select a file to view its contents.</div>`
      : f.open.text == null ? `<span class="spin"></span> Loading…`
      : `<div class="fv11-vh">${_ctx.esc(f.open.path.split("/").pop())}</div><pre class="fv11-pre">${_ctx.esc(f.open.text)}</pre>`;
    return `<div class="fv11-fs">
      <div class="fv11-fs-head"><button class="btn sm ghost" data-fv11-close-folder>‹ Back to overview</button>
        <b>${_ctx.mascot(f.profile, 18)}${_ctx.esc(_ctx.cap(f.profile))}'s real workspace</b></div>
      <div class="fv11-fs-body"><div class="fv11-fs-tree">${tree}</div><div class="fv11-fs-viewer">${viewer}</div></div>
    </div>`;
  }

  function streamHTML() { return _folder ? folderHTML() : recentHTML(); }
  function paintStream() { const el = document.getElementById("fv11-stream"); if (el) el.innerHTML = streamHTML(); }
  function paintTop() {
    const c = document.getElementById("fv11-cats"); if (c) c.innerHTML = catsHTML();
    const f = document.getElementById("fv11-folders-list"); if (f) f.innerHTML = foldersHTML();
  }

  // ---- storage sidebar (real byte sums; fetched once for the du panel) -------------------------------------------------
  function sideHTML() {
    const by = categories();
    const total = Object.values(by).reduce((a, x) => a + x.size, 0);
    const segs = Object.entries(CAT_META).filter(([k]) => by[k]);
    let acc = 0;
    const gradient = segs.length
      ? segs.map(([k, m]) => { const pct = (by[k].size / (total || 1)) * 100; const from = acc; acc += pct; return `${m.color} ${from}% ${acc}%`; }).join(", ")
      : "var(--border) 0% 100%";
    const wsTotal = _storage ? _storage.workspaces_total : null;
    return `
      <div class="card fv11-side-card">
        <div class="fv11-side-head">Output footprint</div>
        <div class="fv11-donut-wrap">
          <div class="fv11-donut" style="background:conic-gradient(${gradient})"><div class="fv11-donut-hole"><b>${_ctx.fmtSize(total)}</b><em>total</em></div></div>
          <div class="fv11-donut-legend">
            ${segs.length ? segs.map(([k, m]) => `<div class="fv11-leg-row"><i style="background:${m.color}"></i>${m.label}<span>${by[k].count}</span></div>`).join("")
              : `<div class="ph-sub">Nothing produced yet.</div>`}
          </div>
        </div>
      </div>
      <div class="card fv11-side-card">
        <div class="fv11-side-head">Team workspaces on disk</div>
        ${wsTotal == null ? `<div class="ph-sub"><span class="spin" style="width:12px;height:12px;border-width:1.5px"></span> Reading…</div>`
          : `<div class="fv11-ws-total">${_ctx.fmtSize(wsTotal)}</div>
             <div class="ph-sub" style="margin-top:2px">Scratch workspace only — attachments (shown above) are stored separately, so this number can look small even when the team's been busy.</div>`}
      </div>`;
  }
  async function loadStorage() {
    try { _storage = await fetch("/local/storage").then((r) => r.json()); }
    catch { _storage = { by_agent: {}, workspaces_total: 0 }; }
    const el = document.getElementById("fv11-side"); if (el) el.innerHTML = sideHTML();
    paintTop(); // agent folder tiles show their real on-disk size once storage lands
  }

  function render(list, ctx) {
    _list = list || []; _ctx = ctx;
    if (!_storage) loadStorage();
    return `
      <style id="fv11-style">
        .fv11-root{display:flex;flex-direction:column;gap:16px;}
        .fv11-search{position:relative;}
        .fv11-search input{width:100%;height:44px;border:1px solid var(--border);border-radius:var(--r);
          padding:0 16px 0 40px;font:inherit;font-size:14px;background:var(--surface);outline:none;}
        .fv11-search input:focus{border-color:var(--brand);background:var(--bg);box-shadow:var(--ring);}
        .fv11-search::before{content:"🔍";position:absolute;left:14px;top:50%;transform:translateY(-50%);font-size:13px;opacity:.6;}
        .fv11-layout{display:grid;grid-template-columns:1fr 300px;gap:18px;align-items:start;}
        .fv11-main{min-width:0;} .fv11-side{min-width:0;}
        .fv11-section-head{font-size:12px;font-weight:650;color:var(--text-2);text-transform:uppercase;letter-spacing:.03em;margin:2px 0 10px;}
        .fv11-cats{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:10px;margin-bottom:22px;}
        .fv11-cat{display:flex;align-items:center;gap:10px;padding:13px 14px;border:1px solid var(--border);border-radius:var(--r);
          background:var(--bg);cursor:pointer;text-align:left;font:inherit;border-left:3px solid var(--cc);}
        .fv11-cat:hover{background:var(--surface);}
        .fv11-cat.on{background:color-mix(in srgb, var(--cc) 10%, var(--bg));border-color:var(--cc);}
        .fv11-cat-ico{font-size:19px;}
        .fv11-cat-t b{display:block;font-size:13px;} .fv11-cat-t em{font-style:normal;font-size:11px;color:var(--text-3);}
        .fv11-folders{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px;margin-bottom:24px;}
        .fv11-folder{display:flex;align-items:center;gap:10px;padding:11px 12px;border:1px solid var(--border);border-radius:var(--r);
          background:var(--bg);cursor:pointer;text-align:left;font:inherit;}
        .fv11-folder:hover{border-color:var(--border-2);background:var(--surface);}
        .fv11-folder.on{border-color:var(--brand);background:var(--brand-soft);}
        .fv11-folder .tm-ava{position:static;}
        .fv11-folder-t{flex:1;min-width:0;} .fv11-folder-t b{display:block;font-size:13px;}
        .fv11-folder-t em{font-style:normal;font-size:11px;color:var(--text-3);}
        .fv11-folder-go{flex:none;font-size:13px;opacity:.5;}
        .fv11-list{display:flex;flex-direction:column;border:1px solid var(--border);border-radius:var(--r-lg);overflow:hidden;}
        .fv11-row{display:flex;align-items:center;gap:10px;padding:10px 14px;border-bottom:1px solid var(--border);cursor:pointer;background:var(--bg);}
        .fv11-row:last-child{border-bottom:0;} .fv11-row:hover{background:var(--surface);}
        .fv11-row-ico{font-size:15px;flex:none;}
        .fv11-row-name{font-size:13px;font-weight:560;flex:none;width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
        .fv11-row-meta{flex:1;min-width:0;font-size:12px;color:var(--text-3);display:flex;align-items:center;gap:5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
        .fv11-row-meta .tm-ava{position:static;}
        .fv11-row-sz{flex:none;font-size:11.5px;color:var(--text-3);width:56px;text-align:right;}
        .fv11-row-time{flex:none;font-size:11.5px;color:var(--text-3);width:70px;text-align:right;}
        .fv11-side-card{padding:16px;margin-bottom:14px;}
        .fv11-side-head{font-size:12px;font-weight:650;color:var(--text-2);text-transform:uppercase;letter-spacing:.03em;margin-bottom:12px;}
        .fv11-donut-wrap{display:flex;align-items:center;gap:14px;}
        .fv11-donut{width:84px;height:84px;border-radius:50%;flex:none;display:grid;place-items:center;}
        .fv11-donut-hole{width:56px;height:56px;border-radius:50%;background:var(--bg);display:flex;flex-direction:column;align-items:center;justify-content:center;}
        .fv11-donut-hole b{font-size:12px;} .fv11-donut-hole em{font-style:normal;font-size:9px;color:var(--text-3);}
        .fv11-donut-legend{flex:1;display:flex;flex-direction:column;gap:6px;min-width:0;}
        .fv11-leg-row{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--text-2);}
        .fv11-leg-row i{width:8px;height:8px;border-radius:50%;flex:none;}
        .fv11-leg-row span{margin-left:auto;color:var(--text-3);}
        .fv11-ws-total{font-size:22px;font-weight:650;}
        .fv11-fs{border:1px solid var(--border);border-radius:var(--r-lg);overflow:hidden;}
        .fv11-fs-head{display:flex;align-items:center;gap:12px;padding:10px 14px;border-bottom:1px solid var(--border);background:var(--surface);}
        .fv11-fs-head b{display:flex;align-items:center;gap:6px;font-size:13px;}
        .fv11-fs-body{display:grid;grid-template-columns:280px 1fr;min-height:320px;}
        .fv11-fs-tree{border-right:1px solid var(--border);padding:10px;overflow:auto;max-height:460px;}
        .fv11-crumb{font-size:10.5px;color:var(--text-3);margin-bottom:6px;word-break:break-all;}
        .fv11-fs-row{display:flex;align-items:center;gap:6px;padding:6px 8px;border-radius:7px;font-size:12.5px;cursor:pointer;}
        .fv11-fs-row:hover{background:var(--surface);} .fv11-fs-row.sel{background:var(--brand-soft);color:var(--brand-ink);}
        .fv11-fs-sz{margin-left:auto;font-size:10.5px;color:var(--text-3);}
        .fv11-fs-empty{padding:14px 4px;font-size:12px;color:var(--text-3);}
        .fv11-fs-viewer{padding:14px;overflow:auto;max-height:460px;}
        .fv11-vh{font-size:11px;color:var(--text-3);margin-bottom:8px;}
        .fv11-pre{font:12px var(--mono);white-space:pre-wrap;word-break:break-word;margin:0;}
      </style>
      <div class="fv11-root">
        <div class="fv11-search"><input placeholder="Search files, tasks, or agents…" value="${_ctx.esc(_query)}"
          oninput="window.FilesVariants[11]._onQuery(this.value)"></div>
        <div class="fv11-layout">
          <div class="fv11-main">
            <div class="fv11-section-head">Categories</div>
            <div class="fv11-cats" id="fv11-cats">${catsHTML()}</div>
            <div class="fv11-section-head">Team folders — real workspace on disk</div>
            <div class="fv11-folders" id="fv11-folders-list">${foldersHTML()}</div>
            <div class="fv11-section-head">${_folder ? "" : "Recent outputs"}</div>
            <div id="fv11-stream">${streamHTML()}</div>
          </div>
          <aside class="fv11-side" id="fv11-side">${sideHTML()}</aside>
        </div>
      </div>`;
  }

  window.FilesVariants = window.FilesVariants || {};
  window.FilesVariants[11] = {
    name: "Overview",
    agent: "employee",
    blurb: "Search, categories, real team folders and a storage breakdown — all in one place.",
    render,
    _onQuery(v) { _query = v; if (_folder) { paintStream(); } else { paintTop(); paintStream(); } },
    _onClick(e) {
      const cat = e.target.closest("[data-fv11-cat]");
      if (cat) { const k = cat.dataset.fv11Cat; _category = _category === k ? null : k; paintTop(); paintStream(); return; }
      const fold = e.target.closest("[data-fv11-folder]");
      if (fold) { openFolder(fold.dataset.fv11Folder); return; }
      const close = e.target.closest("[data-fv11-close-folder]");
      if (close) { closeFolder(); return; }
      const cd = e.target.closest("[data-fv11-cd]");
      if (cd) { loadDir(cd.dataset.fv11Cd); return; }
      const of = e.target.closest("[data-fv11-open-file]");
      if (of) { openFileInFolder(of.dataset.fv11OpenFile); return; }
    },
  };
  // Single delegated listener for this variant's own custom actions (category
  // toggle, folder open/close, filesystem navigation) — data-fv-open/openTask
  // still flow through the app's existing global delegated handler untouched.
  document.addEventListener("click", (e) => { if (e.target.closest(".fv11-root")) window.FilesVariants[11]._onClick(e); });
})();
