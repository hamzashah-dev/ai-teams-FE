/* Variant 3 — Inline "first day" panel on the agent's own page.
   No modal at all. Hiring drops you onto the agent, and an unmissable but
   non-blocking banner sits at the top of its page until setup is done. The
   only variant that's still there tomorrow — nothing to dismiss and lose. */
(() => {
  const C = window.OBCommon, esc = C.esc;
  window.OBVariants = window.OBVariants || {};
  window.OBVariants[3] = {
    name: "Inline first-day panel",
    blurb: "Lives on the agent's page, not a modal. Never blocks, never gets lost.",
    chrome: "inline",
    render(ctx) {
      const { data, title, icon, open } = ctx;
      if (data.done) return `
        <div class="ob3 ready">
          <span class="ob3-ico">✓</span>
          <div class="ob3-t"><b>${esc(title)} is fully set up</b>
            <em>All ${data.total} accounts connected — it can work unattended.</em></div>
        </div>`;
      const blocked = data.total - data.ready;
      const row = (c) => {
        const done = c.ready || c.no_creds_needed;
        const src = c.sources[0];
        const isOpen = open === c.key;
        return `
          <div class="ob3-row ${done ? "done" : ""} ${isOpen ? "open" : ""}">
            <div class="ob3-main" ${done ? "" : `data-ob-expand="${esc(c.key)}"`}>
              ${C.chip(c.key, 30)}
              <div class="ob3-rt"><b>${esc(c.label)}</b>
                <em>${done ? (c.no_creds_needed ? "No setup needed" : "Connected")
                  : `Needed to ${esc(C.WHY[c.key] || "work")}`}</em></div>
              ${done ? `<span class="ob3-ok">✓</span>`
                : src ? `<button class="btn primary sm" data-ob-adopt="${esc(c.key)}" data-ob-from="${esc(src.scope)}">Use ${esc(src.scope)}'s account</button>`
                : `<span class="ob3-cta">${isOpen ? "Close" : "Set up"} ${isOpen ? "▴" : "▾"}</span>`}
            </div>
            ${!done && isOpen ? `<div class="ob3-form" data-ob-form="${esc(c.key)}">
              ${C.fields(c)}
              <button class="btn primary sm" data-ob-save="${esc(c.key)}">Save & connect</button>
            </div>` : ""}
          </div>`;
      };
      return `
        <div class="ob3">
          <div class="ob3-head">
            <span class="ob3-ava">${icon}</span>
            <div class="ob3-ht">
              <b>${esc(title)} can't start yet</b>
              <em>${blocked} of ${data.total} accounts still need connecting. It'll skip that
                part of its job silently until they're set up.</em>
            </div>
            <div class="ob3-ring" style="--p:${data.total ? (data.ready / data.total) * 100 : 0}">
              <span>${data.ready}<i>/${data.total}</i></span>
            </div>
          </div>
          <div class="ob3-rows">${data.connectors.map(row).join("")}
            ${ctx.duty && !ctx.dutyDone ? `<div class="ob3-row">
              <div class="ob3-main">
                <span class="ob-chip" style="width:30px;height:30px;background:var(--surface-brand);color:var(--brand);font-size:14px">🕘</span>
                <div class="ob3-rt"><b>Recurring schedule</b><em>${esc(ctx.duty)}</em></div>
                <button class="btn sm primary" data-ob-duty>Set it up</button>
              </div></div>` : ""}
          </div>
        </div>`;
    },
  };
})();
