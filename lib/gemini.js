// Thin client for the Gemini API. The key is stored encrypted and never sent to the browser.
const { GeminiConfig } = require('../models');
const { encrypt, decrypt } = require('./crypto');

const BASE = 'https://generativelanguage.googleapis.com/v1beta';
const err = (status, message, details) => Object.assign(new Error(message), { status, details });

async function getConfig() {
  const c = await GeminiConfig.findOne({ key: 'default' });
  if (!c || !c.apiKeyEnc) throw err(412, 'Add your Gemini API key in Settings first.');
  return c;
}

async function raw(path, apiKey, { method = 'GET', body, headers } = {}) {
  // Images take longer than text. A slow model is given up on so the next one can be tried.
  const ms = body?.generationConfig?.responseModalities ? 110000 : 60000;
  try {
    const r = await fetch(path.startsWith('http') ? path : BASE + path, {
      method,
      headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json', ...headers },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(ms),
    });
    const data = await r.json().catch(() => ({}));
    return { status: r.status, ok: r.ok, data };
  } catch (e) {
    const slow = e.name === 'TimeoutError' || e.name === 'AbortError';
    return { status: slow ? 504 : 503, ok: false, data: { error: { message: slow ? 'Gemini took too long to answer' : 'Could not reach Gemini' } } };
  }
}

const reason = (data) => data?.error?.message || (typeof data === 'string' ? data : '') || 'Gemini request failed';

/** Ask Google which models this key can use, and group them. */
async function listModels(apiKey) {
  const out = [];
  let token = '';
  for (let i = 0; i < 5; i++) {
    const r = await raw(`/models?pageSize=200${token ? '&pageToken=' + encodeURIComponent(token) : ''}`, apiKey);
    if (!r.ok) {
      const bad = r.status === 400 || r.status === 401 || r.status === 403;
      throw err(bad ? 401 : 502, bad ? 'Google rejected this API key. Check that you copied it fully.' : reason(r.data), r.data);
    }
    out.push(...(r.data.models || []));
    token = r.data.nextPageToken;
    if (!token) break;
  }
  const name = (m) => m.name.replace(/^models\//, '');
  const gen = out.filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'));
  const isImage = (n) => /image|banana/i.test(n);
  const skip = /embed|tts|audio|live|imagen|veo|robotics|computer-use|aqa|learnlm|gemma|native-audio|translate/i;
  const ver = (n) => (n.match(/(\d+(?:\.\d+)?)/) || [0])[0] * 1;
  const sort = (a, b) => ver(b) - ver(a) || a.length - b.length;
  const text = gen.map(name).filter((n) => !isImage(n) && !skip.test(n) && /flash|pro/i.test(n));
  // Flash models first (cheaper, free-tier friendly), newest first.
  const textSorted = [...text.filter((n) => /flash/i.test(n) && !/lite/i.test(n)).sort(sort), ...text.filter((n) => /lite/i.test(n)).sort(sort), ...text.filter((n) => !/flash/i.test(n)).sort(sort)];
  const image = out.map(name).filter((n) => isImage(n) && !/embed|tts|audio|live/i.test(n)).sort(sort);
  return { text: textSorted, image };
}

async function saveKey(apiKey) {
  const models = await listModels(apiKey);
  const c = (await GeminiConfig.findOne({ key: 'default' })) || new GeminiConfig({ key: 'default' });
  c.apiKeyEnc = encrypt(apiKey);
  c.textModels = models.text;
  c.imageModels = models.image;
  if (!models.text.includes(c.textModel)) c.textModel = models.text[0];
  if (!models.image.includes(c.imageModel)) c.imageModel = models.image[0];
  c.verifiedAt = new Date();
  await c.save();
  return c;
}

// Reasons to try a different model: quota/free-tier limits, retired or unsupported models, or temporary overload.
const quotaLike = (r) =>
  [403, 404, 429, 500, 502, 503, 504].includes(r.status) ||
  /quota|rate|free tier|not supported|not found|limit|billing|demand|overload|unavailable|try again/i.test(reason(r.data));

/**
 * Run `attempt(model)` on the chosen model, then on others if that model is not usable on this key (free-tier quota,
 * retired, etc.). Remembers the one that worked.
 */
async function withFallback(c, models, chosen, attempt, field) {
  // The chosen model first, then up to four others (newest Flash models are listed first).
  const order = [chosen, ...models.filter((m) => m !== chosen)].filter(Boolean).slice(0, 5);
  if (!order.length) throw err(412, 'No usable Gemini models were found for this key.');
  let last;
  const started = Date.now();
  for (const m of order) {
    if (last && Date.now() - started > 150000) break; // do not keep the seller waiting for minutes
    const r = await attempt(m);
    if (r.ok) {
      if (m !== chosen) { c[field] = m; await c.save(); }
      return { r, model: m };
    }
    last = r;
    if (!quotaLike(r)) break;
  }
  const msg = reason(last.data);
  const busy = /demand|overload|unavailable|too long|could not reach/i.test(msg) || [503, 504].includes(last.status);
  throw err(
    last.status === 429 ? 429 : 502,
    last.status === 429
      ? 'Gemini free limit reached for now. Wait a minute and try again, or pick another model in Settings.'
      : busy
        ? 'Gemini is very slow or busy right now (a Google-side delay). Nothing is wrong with your data. Please try again in a minute.'
        : msg,
    last.data
  );
}

async function chat({ messages, system, json = false }) {
  const c = await getConfig();
  const apiKey = decrypt(c.apiKeyEnc);
  const body = {
    systemInstruction: system ? { parts: [{ text: system }] } : undefined,
    contents: messages.map((m) => ({ role: m.role === 'model' ? 'model' : 'user', parts: [{ text: String(m.text).slice(0, 12000) }] })),
    generationConfig: { temperature: json ? 0.3 : 0.7, maxOutputTokens: json ? 8000 : 2000, ...(json ? { responseMimeType: 'application/json' } : {}) },
  };
  const { r, model } = await withFallback(c, c.textModels, c.textModel, (m) => raw(`/models/${m}:generateContent`, apiKey, { method: 'POST', body }), 'textModel');
  const cand = r.data.candidates?.[0];
  const text = (cand?.content?.parts || []).map((p) => p.text || '').join('').trim();
  if (!text) throw err(422, r.data.promptFeedback?.blockReason ? 'Gemini could not answer that request.' : 'Gemini sent an empty reply. Try rephrasing.');
  return { text, model };
}

async function image({ prompt, reference }) {
  const c = await getConfig();
  const apiKey = decrypt(c.apiKeyEnc);
  const parts = [{ text: prompt }];
  if (reference) parts.push({ inlineData: { mimeType: reference.mimeType, data: reference.data } });

  const attempt = async (m) => {
    // Standard endpoint first.
    let r = await raw(`/models/${m}:generateContent`, apiKey, {
      method: 'POST',
      body: { contents: [{ role: 'user', parts }], generationConfig: { responseModalities: ['TEXT', 'IMAGE'] } },
    });
    if (r.ok) {
      const p = (r.data.candidates?.[0]?.content?.parts || []).find((x) => x.inlineData || x.inline_data);
      const d = p && (p.inlineData || p.inline_data);
      if (d) return { ok: true, status: 200, data: { mimeType: d.mimeType || d.mime_type || 'image/png', data: d.data } };
      return { ok: false, status: 422, data: { error: { message: 'Gemini returned no image. Try describing it differently.' } } };
    }
    // Newer "interactions" endpoint, used by some newer image models.
    if (r.status === 400 || r.status === 404) {
      const input = [{ type: 'text', text: prompt }];
      if (reference) input.push({ type: 'image', mime_type: reference.mimeType, data: reference.data });
      const r2 = await raw('https://generativelanguage.googleapis.com/v1beta/interactions', apiKey, {
        method: 'POST',
        headers: { 'Api-Revision': '2026-05-20' },
        body: { model: m, input, response_format: { type: 'image', mime_type: 'image/png' } },
      });
      if (r2.ok) {
        const d = r2.data.output_image || r2.data.outputs?.find?.((o) => o.type === 'image');
        if (d?.data) return { ok: true, status: 200, data: { mimeType: d.mime_type || 'image/png', data: d.data } };
      }
      if (r2.status !== 404 && r2.status !== 400) return r2;
    }
    return r;
  };
  const { r, model } = await withFallback(c, c.imageModels, c.imageModel, attempt, 'imageModel');
  return { mimeType: r.data.mimeType, data: r.data.data, model };
}

module.exports = { getConfig, saveKey, chat, image, listModels };
