/* Post-hire connector onboarding — shared layer for the four design experiments.

   Every variant renders the SAME real data and calls the SAME real endpoints:
     GET  /local/onboarding?agent=X   -> per-connector readiness for this agent
     POST /local/connector/adopt      -> copy another agent's creds onto this one
     POST /local/vault                -> write a credential into the agent's .env
   The variants differ only in how they present the job, so a side-by-side
   comparison is about the design and nothing else. */
(() => {
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // What each credential actually is, in the user's language.
  const CRED = {
    GMAIL_ADDRESS: { label: "Gmail address", ph: "you@gmail.com", type: "text" },
    GMAIL_APP_PASSWORD: { label: "App password", ph: "xxxx xxxx xxxx xxxx", type: "password",
      help: "Create one at myaccount.google.com/apppasswords — not your normal password." },
    GOOGLE_SERVICE_ACCOUNT_JSON: { label: "Service-account key file", ph: "/Users/you/keys/sa.json", type: "text",
      help: "Path to the JSON key. Share your sheets with that account's email." },
    SLACK_BOT_TOKEN: { label: "Bot token", ph: "xoxb-…", type: "password",
      help: "api.slack.com/apps → OAuth & Permissions → Bot User OAuth Token." },
  };
  // Why THIS agent wants the account — onboarding should answer "why am I
  // being asked for this" before it asks.
  const WHY = {
    gmail: "read what came in and leave drafts for you",
    drive: "read and write files in its own workspace",
    sheets: "keep its tracking sheet up to date",
    slack: "post updates where your team already is",
  };
  const COLOR = { gmail: "#ea4335", drive: "#1a73e8", sheets: "#0f9d58", slack: "#611f69" };
  const GLYPH = { gmail: "✉", drive: "▲", sheets: "▦", slack: "#" };

  const api = async (url, opts) => {
    const r = await fetch(url, opts);
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    return d;
  };

  window.OBCommon = {
    esc, CRED, WHY, COLOR, GLYPH,
    load: (agent) => api(`/local/onboarding?agent=${encodeURIComponent(agent)}`),
    adopt: (agent, connector, from) => api("/local/connector/adopt", {
      method: "POST", body: JSON.stringify({ agent, connector, from }) }),
    saveCred: (agent, key, value) => api("/local/vault", {
      method: "POST", body: JSON.stringify({ key, scope: agent, value }) }),

    // One connector's mark — used by every variant so the visual language of
    // "which account is this" stays constant across the experiments.
    chip(key, size = 34) {
      return `<span class="ob-chip" style="width:${size}px;height:${size}px;
        background:${COLOR[key]}1a;color:${COLOR[key]};font-size:${Math.round(size * 0.46)}px">${GLYPH[key] || "•"}</span>`;
    },
    // Credential fields for the connectors that still need input.
    fields(c) {
      return c.missing.map((k) => {
        const m = CRED[k] || { label: k, ph: "", type: "password" };
        return `<label class="ob-field">
          <span>${esc(m.label)}</span>
          <input type="${m.type}" data-cred="${esc(k)}" placeholder="${esc(m.ph)}" autocomplete="off" spellcheck="false">
          ${m.help ? `<em>${esc(m.help)}</em>` : ""}
        </label>`;
      }).join("");
    },
    // Read the fields back out of whatever container the variant put them in.
    async submit(agent, conn, root) {
      const inputs = [...root.querySelectorAll("[data-cred]")];
      const vals = inputs.map((i) => [i.dataset.cred, i.value.trim()]);
      if (vals.some(([, v]) => !v)) throw new Error("Fill in every field first");
      for (const [k, v] of vals) await window.OBCommon.saveCred(agent, k, v);
      return true;
    },
  };
})();
