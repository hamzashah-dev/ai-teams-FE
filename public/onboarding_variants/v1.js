/* Variant 1 — "Welcome aboard" modal checklist.
   The classic: one focused modal immediately after hiring, every account on a
   single screen, each row resolvable in place. Highest information density,
   lowest number of clicks to done, but it interrupts. */
(() => {
  const C = window.OBCommon, esc = C.esc;
  window.OBVariants = window.OBVariants || {};
  window.OBVariants[1] = {
    name: "Welcome modal",
    blurb: "One focused modal, whole checklist on screen. Fewest clicks, but it interrupts.",
    chrome: "modal",
    render(ctx) {
      const { data, title, icon } = ctx;
      const pct = data.total ? Math.round((data.ready / data.total) * 100) : 100;
      const row = (c) => {
        if (c.ready || c.no_creds_needed) return `
          <div class="ob1-row done">
            ${C.chip(c.key)}
            <div class="ob1-rt"><b>${esc(c.label)}</b><em>${c.no_creds_needed
              ? "Ready — works from its workspace, nothing to set up"
              : "Already connected on this agent"}</em></div>
            <span class="ob1-ok">✓</span>
          </div>`;
        const src = c.sources[0];
        return `
          <div class="ob1-row" data-ob-conn="${esc(c.key)}">
            ${C.chip(c.key)}
            <div class="ob1-rt"><b>${esc(c.label)}</b>
              <em>So ${esc(title)} can ${esc(C.WHY[c.key] || "do its job")}.</em></div>
            ${src ? `<button class="btn primary sm" data-ob-adopt="${esc(c.key)}" data-ob-from="${esc(src.scope)}">Use ${esc(src.scope)}'s</button>`
                  : `<button class="btn sm" data-ob-expand="${esc(c.key)}">Connect</button>`}
          </div>
          ${src ? `<div class="ob1-alt"><button data-ob-expand="${esc(c.key)}">or use a different account</button></div>` : ""}
          <div class="ob1-form" data-ob-form="${esc(c.key)}" hidden>
            ${C.fields(c)}
            <div class="ob1-fa">
              <button class="btn sm ghost" data-ob-cancel="${esc(c.key)}">Cancel</button>
              <button class="btn primary sm" data-ob-save="${esc(c.key)}">Save & connect</button>
            </div>
          </div>`;
      };
      return `
        <div class="ob1">
          <div class="ob1-head">
            <span class="ob1-ava">${icon}</span>
            <div>
              <b>${esc(title)} joined the team</b>
              <em>${data.done ? "Everything it needs is already connected."
                : `It needs ${data.total - data.ready} more ${data.total - data.ready === 1 ? "account" : "accounts"} before it can start working.`}</em>
            </div>
            <button class="ob1-x" data-ob-close title="Close">✕</button>
          </div>
          <div class="ob1-meter"><i style="width:${pct}%"></i></div>
          <div class="ob1-count">${data.ready} of ${data.total} accounts ready</div>
          <div class="ob1-rows">${data.connectors.map(row).join("")}</div>
          ${ctx.duty ? `<div class="ob1-duty ${ctx.dutyOn ? "on" : ""}">
            <span class="ob1-duty-ico">🕘</span>
            <div class="ob1-duty-t"><b>Give it a schedule</b>
              <em>${esc(ctx.duty)}</em></div>
            ${ctx.dutyDone ? `<span class="ob1-ok">✓</span>`
              : `<button class="btn sm ${ctx.dutyOn ? "" : "primary"}" data-ob-duty>Set it up</button>`}
          </div>` : ""}
          <div class="ob1-foot">
            <button class="btn ghost sm" data-ob-close>I'll do this later</button>
            <button class="btn primary" data-ob-done>${data.done ? "Start working" : "Continue anyway"}</button>
          </div>
        </div>`;
    },
  };
})();
