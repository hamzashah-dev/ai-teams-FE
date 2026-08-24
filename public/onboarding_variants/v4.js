/* Variant 4 — Ambient setup tray.
   Hiring finishes instantly and never blocks; a small tray docks bottom-right
   and stays across tabs until the work is done. Cheapest interruption, and the
   only one that survives navigating away mid-setup — but the easiest to ignore. */
(() => {
  const C = window.OBCommon, esc = C.esc;
  window.OBVariants = window.OBVariants || {};
  window.OBVariants[4] = {
    name: "Ambient tray",
    blurb: "Docks in the corner, follows you across tabs. Least intrusive, easiest to ignore.",
    chrome: "tray",
    render(ctx) {
      const { data, title, icon, open, collapsed } = ctx;
      const left = data.total - data.ready;
      if (collapsed) return `
        <button class="ob4-pill" data-ob-collapse="0">
          <span class="ob4-ava">${icon}</span>
          <b>Finish setting up ${esc(title)}</b>
          <span class="ob4-n">${data.ready}/${data.total}</span>
        </button>`;
      const row = (c) => {
        const done = c.ready || c.no_creds_needed;
        const src = c.sources[0];
        const isOpen = open === c.key;
        return `
          <div class="ob4-row ${done ? "done" : ""}">
            <div class="ob4-main" ${done ? "" : `data-ob-expand="${esc(c.key)}"`}>
              <span class="ob4-tick ${done ? "on" : ""}">${done ? "✓" : ""}</span>
              ${C.chip(c.key, 24)}
              <b>${esc(c.label)}</b>
              ${done ? "" : src ? `<button class="btn primary sm" data-ob-adopt="${esc(c.key)}" data-ob-from="${esc(src.scope)}">Reuse</button>`
                : `<span class="ob4-cta">${isOpen ? "▴" : "▾"}</span>`}
            </div>
            ${!done && isOpen ? `<div class="ob4-form" data-ob-form="${esc(c.key)}">
              ${C.fields(c)}
              <button class="btn primary sm" data-ob-save="${esc(c.key)}">Save</button>
            </div>` : ""}
          </div>`;
      };
      return `
        <div class="ob4">
          <div class="ob4-head">
            <span class="ob4-ava">${icon}</span>
            <div class="ob4-ht"><b>${esc(title)}</b>
              <em>${data.done ? "Ready to work" : `${left} ${left === 1 ? "account" : "accounts"} to connect`}</em></div>
            <button class="ob4-min" data-ob-collapse="1" title="Minimise">–</button>
            <button class="ob4-x" data-ob-close title="Dismiss">✕</button>
          </div>
          <div class="ob4-bar"><i style="width:${data.total ? (data.ready / data.total) * 100 : 0}%"></i></div>
          <div class="ob4-rows">${data.connectors.map(row).join("")}</div>
        </div>`;
    },
  };
})();
