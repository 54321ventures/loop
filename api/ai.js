// Vercel serverless function: proxies AI calls so the Anthropic key never reaches the browser.
// Only signed-in Loop users (valid Supabase token) can call it.
export default async function handler(req, res) {
  try { await run(req, res); } catch (e) { res.status(500).json({ error: "AI proxy crashed: " + (e?.message || e) }); }
}

async function run(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  const { ANTHROPIC_API_KEY, SUPABASE_URL, SUPABASE_ANON_KEY, AI_MODEL } = process.env;
  if (!ANTHROPIC_API_KEY) return res.status(500).json({ error: "ANTHROPIC_API_KEY is not set on the server (add it in Vercel, then redeploy)" });

  if (SUPABASE_URL && SUPABASE_ANON_KEY) {
    const token = (req.headers.authorization || "").replace(/^Bearer /, "");
    const u = token && await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` } });
    if (!u || !u.ok) return res.status(401).json({ error: "Sign in required" });
  }

  // Local-only mode (no Supabase): protect your Anthropic credit with a shared passcode.
  if (!(SUPABASE_URL && SUPABASE_ANON_KEY)) {
    const { APP_PASSCODE } = process.env;
    if (!APP_PASSCODE) return res.status(500).json({ error: "APP_PASSCODE is not set on the server (add it in Vercel, then redeploy)" });
    if (req.headers["x-app-passcode"] !== APP_PASSCODE) return res.status(401).json({ error: "Wrong or missing passcode" });
  }

  const { system, messages, max_tokens, search } = req.body || {};
  if (!Array.isArray(messages) || !messages.length) return res.status(400).json({ error: "messages required" });

  // Web search is opt-in per request; the tool and its limits are fixed here, never taken from the browser.
  const tools = search ? [{ type: "web_search_20250305", name: "web_search", max_uses: 3, ...(/^[A-Z]{2}$/.test(search.country || "") ? { user_location: { type: "approximate", country: search.country } } : {}) }] : undefined;
  const cap = search ? 16000 : 2000; // the model's thinking counts toward this limit too
  let effort = search ? { effort: "low" } : undefined; // less thinking: quicker, and more room for the answer
  const convo = [...messages], content = [];
  for (let turn = 0; turn < 3; turn++) {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: AI_MODEL || "claude-sonnet-5-5", max_tokens: Math.min(+max_tokens || 1000, cap), system, messages: convo, tools, output_config: effort }),
    });
    const raw = await r.text();
    // Search can't be localised to every country (e.g. SG). The prompt already names the place, so retry without it.
    if (r.status === 400 && effort && /effort|output_config/i.test(raw)) { effort = undefined; turn--; continue; } // a model without the setting
    if (r.status === 400 && tools?.[0].user_location && /country|location/i.test(raw)) { delete tools[0].user_location; turn--; continue; }
    if (!r.ok || !search) return res.status(r.status).setHeader("content-type", "application/json").send(raw);
    const j = JSON.parse(raw);
    content.push(...(j.content || []));
    if (j.stop_reason !== "pause_turn" || turn === 2) return res.status(200).json({ ...j, content });
    convo.push({ role: "assistant", content: j.content }); // long search turn: hand it back to continue
  }
}

// Searching and writing several recipes can take a while.
export const config = { maxDuration: 180 };
