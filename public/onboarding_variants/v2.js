/* Variant 2 — Guided stepper, one account per screen.
   Trades clicks for focus: each step explains why this specific agent wants
   this specific account, then asks for exactly one thing. Highest completion
   rate on setup flows, but it's the heaviest and can feel long at 3+ accounts. */
(() => {
  const C = window.OBCommon, esc = C.esc;
  window.OBVariants = window.OBVariants || {};
  window.OBVariants[2] = {
    name: "Guided stepper",
    blurb: "One account per screen with the reasoning up front. Most focused, most clicks.",
    chrome: "modal",
    render(ctx) {
      const { data, title, icon, step = 0 } = ctx;
      const todo = data.connectors.filter((c) => !c.ready && !c.no_creds_needed);
      // All done — the stepper's closing screen doubles as the success state.
      if (!todo.length || step >= todo.length) {
        return `
          <div class="ob2">
            <div class="ob2-done">
              <span class="ob2-tick">✓</span>
              <b>${esc(title)} is ready to work</b>
              <em>All ${data.total} ${data.total === 1 ? "account is" : "accounts are"} connected.
                Give it a task and it'll get going.</em>
              <div class="ob2-donerow">
                <button class="btn ghost" data-ob-close>Close</button>
                <button class="btn primary" data-ob-done>Give it a task</button>
              </div>
            </div>
          </div>`;
      }
      const c = todo[step];
      const src = c.sources[0];
      return `
        <div class="ob2">
          <div class="ob2-head">
            <span class="ob2-ava">${icon}</span>
            <span class="ob2-who">Setting up ${esc(title)}</span>
            <span class="ob2-dots">${todo.map((_, i) => `<i class="${i === step ? "on" : i < step ? "past" : ""}"></i>`).join("")}</span>
            <button class="ob1-x" data-ob-close title="Close">✕</button>
          </div>
          <div class="ob2-body">
            <span class="ob2-step">Step ${step + 1} of ${todo.length}</span>
            ${C.chip(c.key, 56)}
            <b class="ob2-title">Connect ${esc(c.label)}</b>
            <p class="ob2-why">${esc(title)} uses ${esc(c.label)} to ${esc(C.WHY[c.key] || "do its job")}.
              Without it, that part of its job silently doesn't happen.</p>
            ${src ? `
              <div class="ob2-reuse">
                <div class="ob2-reuse-t"><b>You've already connected this</b>
                  <em>${esc(src.scope)} uses <code>${esc(src.hint)}</code></em></div>
                <button class="btn primary" data-ob-adopt="${esc(c.key)}" data-ob-from="${esc(src.scope)}">Use the same account</button>
              </div>
              <div class="ob2-or"><span>or enter a different one</span></div>` : ""}
            <div class="ob2-form" data-ob-form="${esc(c.key)}">
              ${C.fields(c)}
              <button class="btn ${src ? "" : "primary"}" data-ob-save="${esc(c.key)}">Save & connect</button>
            </div>
          </div>
          <div class="ob2-foot">
            <button class="btn sm ghost" data-ob-step="-1" ${step === 0 ? "disabled" : ""}>‹ Back</button>
            <button class="btn sm ghost" data-ob-step="1">Skip this account ›</button>
          </div>
        </div>`;
    },
  };
})();
