// Vercel Edge Function — reverse-proxies /api/* and /local/* to the local
// proxy_server.py (running on the user's own Mac) via an ngrok tunnel.
//
// Why this exists: the deployed static site has no backend of its own —
// Foreman's real data (kanban, files, vault, live agents) only exists on the
// machine actually running the harness. This function is the one seam where
// that machine's tunnel URL is configured (NGROK_URL env var), so updating
// the tunnel later is a one-line env change, not a code redeploy.
//
// ngrok's free tier serves an HTML "visit site" interstitial to requests that
// look like a browser, which would corrupt every JSON response — the
// ngrok-skip-browser-warning header bypasses that for this server-to-server hop.
export const config = { runtime: "edge" };

export default async function handler(req) {
  const target = process.env.NGROK_URL;
  if (!target) {
    return new Response(
      JSON.stringify({ error: "NGROK_URL is not configured on this Vercel project yet." }),
      { status: 500, headers: { "content-type": "application/json" } }
    );
  }

  const incoming = new URL(req.url);
  const path = incoming.searchParams.get("p") || "/";
  incoming.searchParams.delete("p");
  const qs = incoming.searchParams.toString();
  const upstreamUrl = target.replace(/\/+$/, "") + path + (qs ? "?" + qs : "");

  const headers = new Headers(req.headers);
  headers.delete("host");
  headers.set("ngrok-skip-browser-warning", "true");

  let upstream;
  try {
    upstream = await fetch(upstreamUrl, {
      method: req.method,
      headers,
      body: ["GET", "HEAD"].includes(req.method) ? undefined : req.body,
      redirect: "manual",
    });
  } catch (e) {
    return new Response(
      JSON.stringify({ error: "Couldn't reach your machine's tunnel — is ngrok + proxy_server.py still running?", detail: String(e) }),
      { status: 502, headers: { "content-type": "application/json" } }
    );
  }

  const outHeaders = new Headers(upstream.headers);
  outHeaders.delete("content-encoding"); // avoid double-decoding — fetch already decoded it
  outHeaders.delete("content-length");   // body length changed after decoding
  return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
}
