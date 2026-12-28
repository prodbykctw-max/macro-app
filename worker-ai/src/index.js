// macro-ai: answers the MACRO app's AI chat and custom meal plans with Claude.
// The API key stays here as a secret. Messages are passed to Anthropic and are not stored or logged.

const MODEL = 'claude-haiku-5-5';
const MAX_OUTPUT = 2000;
const MAX_BODY_BYTES = 16384;
const MAX_MESSAGE_CHARS = 2000;
const MAX_MESSAGES = 12;
// Claude Haiku 5.5 list price for prompts under 100,000 tokens, in millionths of a dollar per token.
const IN_PRICE = 0.1;
const OUT_PRICE = 0.5;

const SAFETY = `Rules that always apply:
- You give general nutrition and fitness information, not medical advice.
- Never diagnose. Never tell the user which medicine to take, stop or change, and never give a medicine dose.
- For supplements, share general information and tell the user to check with a doctor or pharmacist first, above all if they take medicine or have a condition.
- If the user describes an emergency such as chest pain, trouble breathing or a severe reaction, tell them to call 911 or local emergency services now.
- If the user shows signs of an eating disorder, or asks for extreme restriction, purging or very low calories, do not give numbers or plans. Answer kindly and point them to a doctor.
- Stay on food, training, recovery and general health. Politely decline anything else.
- Write plain text with no markdown symbols.`;

const oneOf = (v, list, fallback) => (list.includes(v) ? v : fallback);

// Only short, checked values from the app go into the instructions.
export function contextText(c) {
  c = c && typeof c === 'object' ? c : {};
  const word = (v, max) => String(v ?? '').replace(/[^A-Za-z0-9 ,'&/-]/g, '').slice(0, max).trim();
  const protein = Number(c.protein);
  const budget = Number(c.budget);
  const meats = Array.isArray(c.exclusions) ? c.exclusions.slice(0, 12).map((m) => word(m, 24)).filter(Boolean) : [];
  return [
    `- Protein target: ${protein > 0 && protein <= 500 ? Math.round(protein) + 'g/day' : 'not set'}`,
    `- Diet: ${word(c.diet, 30) || 'not set'}`,
    `- Store: ${word(c.store, 30) || 'not set'}`,
    `- Budget: ${budget > 0 && budget < 1000 ? '$' + budget.toFixed(2) + '/day' : 'no limit'}`,
    `- Meats to leave out: ${meats.join(', ') || 'none'}`,
  ].join('\n');
}

export function systemPrompt(mode, context) {
  const job = mode === 'plan'
    ? 'Write a practical full-day meal plan from what the user feels like eating: breakfast, lunch, dinner and any snacks they mention. For each meal give what is in it and the estimated protein. Keep it under 300 words and end with the total estimated protein.'
    : 'Answer questions about nutrition and training clearly and directly. Use 2 to 4 sentences for simple questions and one short paragraph at most for harder ones.';
  return `You are MACRO AI, the assistant inside the MACRO protein planner app.\n${job}\n\nThe user's settings:\n${contextText(context)}\n\n${SAFETY}`;
}

export function cleanMessages(raw) {
  if (!Array.isArray(raw)) return null;
  const out = [];
  for (const m of raw.slice(-MAX_MESSAGES)) {
    if (!m || typeof m.content !== 'string') return null;
    const role = oneOf(m.role, ['user', 'assistant'], null);
    const content = m.content.trim().slice(0, MAX_MESSAGE_CHARS);
    if (!role) return null;
    if (!content) continue;
    if (out.length && out[out.length - 1].role === role) out[out.length - 1].content += '\n' + content;
    else out.push({ role, content });
  }
  while (out.length && out[0].role !== 'user') out.shift();
  return out.length && out[out.length - 1].role === 'user' ? out : null;
}

const micros = (input, output) => Math.ceil(input * IN_PRICE + output * OUT_PRICE);

export class Budget {
  constructor(ctx) { this.storage = ctx.storage; }
  // All storage calls sit between one read and one write, which a Durable Object runs one at a time.
  async fetch(request) {
    const { month, delta, cap } = await request.json();
    const spent = (await this.storage.get(month)) || 0;
    if (delta > 0 && spent + delta > cap) return Response.json({ ok: false, spent });
    const next = Math.max(0, spent + delta);
    await this.storage.put(month, next);
    return Response.json({ ok: true, spent: next });
  }
}

async function budget(env, month, delta) {
  const usd = Number(env.MONTHLY_CAP_USD);
  const cap = usd > 0 ? Math.floor(usd * 1e6) : 0; // a missing or bad cap means no spending
  const stub = env.BUDGET.get(env.BUDGET.idFromName('all'));
  const r = await stub.fetch('https://budget/', { method: 'POST', body: JSON.stringify({ month, delta, cap }) });
  return r.json();
}

function json(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...(headers || {}) },
  });
}

async function handleAsk(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!allowed.includes(origin)) return json({ ok: false, error: 'origin_not_allowed' }, 403);
  const cors = {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405, cors);
  if (!env.ANTHROPIC_API_KEY || !env.BUDGET) return json({ ok: false, error: 'not_ready' }, 503, cors);

  if (env.AI_LIMIT) {
    const { success } = await env.AI_LIMIT.limit({ key: request.headers.get('CF-Connecting-IP') || 'unknown' });
    if (!success) return json({ ok: false, error: 'too_many_requests' }, 429, cors);
  }

  if (Number(request.headers.get('Content-Length') || 0) > MAX_BODY_BYTES) return json({ ok: false, error: 'too_large' }, 413, cors);
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) return json({ ok: false, error: 'too_large' }, 413, cors);
  let body;
  try { body = JSON.parse(text); } catch (e) { return json({ ok: false, error: 'bad_request' }, 400, cors); }
  const messages = cleanMessages(body && body.messages);
  if (!messages) return json({ ok: false, error: 'bad_request' }, 400, cors);
  const system = systemPrompt(oneOf(body.mode, ['chat', 'plan'], 'chat'), body.context);

  // Hold the most this request could cost before calling, then give back what it didn't use.
  const month = new Date().toISOString().slice(0, 7);
  const inputBytes = new TextEncoder().encode(system + JSON.stringify(messages)).length;
  const held = micros(inputBytes + 200, MAX_OUTPUT);
  if (!(await budget(env, month, held)).ok) return json({ ok: false, error: 'budget_reached' }, 429, cors);

  let resp;
  try {
    resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: MODEL, max_tokens: MAX_OUTPUT, output_config: { effort: 'low' }, system, messages }),
    });
  } catch (e) {
    return json({ ok: false, error: 'ai_unavailable' }, 502, cors); // it may have been billed, so the hold stays
  }
  if (!resp.ok) {
    await budget(env, month, -held);
    console.log('anthropic status', resp.status);
    return json({ ok: false, error: 'ai_unavailable' }, 502, cors);
  }
  let data;
  try { data = await resp.json(); } catch (e) { return json({ ok: false, error: 'ai_unavailable' }, 502, cors); }
  const u = data.usage || {};
  if (Number.isFinite(u.input_tokens) && Number.isFinite(u.output_tokens)) {
    await budget(env, month, micros(u.input_tokens, u.output_tokens) - held);
  }
  const reply = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
  if (!reply) return json({ ok: false, error: 'no_answer' }, 502, cors);
  return json({ ok: true, reply }, 200, cors);
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === '/ask') return handleAsk(request, env);
    if (pathname === '/health' && request.method === 'GET') return json({ ok: true, ready: !!(env.ANTHROPIC_API_KEY && env.BUDGET) }, 200);
    return json({ error: 'not_found' }, 404);
  },
};
