/* =====================================================
   LUQMAN X MD  -  WhatsApp bot (Baileys) - single file
   ===================================================== */
const express = require('express');
const axios = require('axios');
const QRCode = require('qrcode');
const sharp = require('sharp');
const tts = require('google-tts-api');
const pino = require('pino');
const crypto = require('crypto');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');
const { MongoClient } = require('mongodb');
const { Sticker } = require('wa-sticker-formatter');
const {
  default: makeWASocket,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
  makeCacheableSignalKeyStore,
  normalizeMessageContent,
  jidNormalizedUser,
  getContentType,
  generateWAMessageContent,
  generateMessageID,
  downloadMediaMessage,
  proto: waProto,
  initAuthCreds,
  BufferJSON,
} = require('@whiskeysockets/baileys');

// ===================== CONFIG =====================
const cfg = {
  botName: 'LUQMAN X MD',
  ownerName: 'LUQMAN SJ',
  ownerNumber: '255678716839',
  prefix: '.',
  stickerPack: 'LUQMAN X MD',
  utcOffset: 3, // East Africa (UTC+3) for .remind
  mongoUri: 'mongodb+srv://luqmansteven88_db_user:Luqman2026Bot@cluster0.epsc00l.mongodb.net/',
  dbName: 'luqmanxmd',
  geminiKey: process.env.GEMINI_API_KEY || 'AQ.Ab8RN6K0YxjvOyACE7PsCCyOuGdz1gv6bRaJjkKklCo7rSJx7Q',
  // OpenAI key: put it in Render > Environment as OPENAI_API_KEY (recommended), or paste it here ONLY if your GitHub repo is Private
  openaiKey: process.env.OPENAI_API_KEY || '',
  // xKiro (OpenAI-compatible gateway). Keep your GitHub repo Private because this key is inside the file.
  xkiroKey: process.env.XKIRO_API_KEY || 'sk-xt-32e3996b962e043bccb41838ada72203b87729a77874c985',
};

const logger = pino({ level: 'silent' });
const num = (j) => (j || '').split('@')[0].split(':')[0];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ownerJid = cfg.ownerNumber + '@s.whatsapp.net';

// ===================== DATABASE =====================
let db;
const cache = { settings: null, slotSettings: new Map(), groups: new Map() };
const als = new AsyncLocalStorage(); // remembers which slot (bot) is handling the current message
const curSlot = () => als.getStore()?.slot || 's1';
const authName = (id) => (id === 's1' ? 'auth' : 'auth_' + id);
const col = (n) => db.collection(n);

async function dbConnect() {
  const client = new MongoClient(cfg.mongoUri);
  await client.connect();
  db = client.db(cfg.dbName);
  console.log('MongoDB connected');
}

// WhatsApp session stored in MongoDB (survives Render restarts)
async function useMongoAuthState(slotId = 's1') {
  const auth = col(authName(slotId));
  const write = (data, id) =>
    auth.replaceOne({ _id: id }, { _id: id, v: JSON.stringify(data, BufferJSON.replacer) }, { upsert: true });
  const read = async (id) => {
    const d = await auth.findOne({ _id: id });
    return d ? JSON.parse(d.v, BufferJSON.reviver) : null;
  };
  const remove = (id) => auth.deleteOne({ _id: id });
  const creds = (await read('creds')) || initAuthCreds();
  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          await Promise.all(
            ids.map(async (id) => {
              let v = await read(`${type}-${id}`);
              if (type === 'app-state-sync-key' && v) v = waProto.Message.AppStateSyncKeyData.fromObject(v);
              data[id] = v;
            })
          );
          return data;
        },
        set: async (data) => {
          const tasks = [];
          for (const cat in data) {
            for (const id in data[cat]) {
              const v = data[cat][id];
              const key = `${cat}-${id}`;
              tasks.push(v ? write(v, key) : remove(key));
            }
          }
          await Promise.all(tasks);
        },
      },
    },
    saveCreds: () => write(creds, 'creds'),
  };
}
const clearAuth = (slotId = 's1') => col(authName(slotId)).deleteMany({});

async function getSettings(slot = curSlot()) {
  if (cache.slotSettings.has(slot)) return cache.slotSettings.get(slot);
  const id = slot === 's1' ? 'global' : 'slot:' + slot;
  let s = await col('settings').findOne({ _id: id });
  if (!s) {
    s = { _id: id, prefix: cfg.prefix, mode: 'public', sudo: [], banned: [], anticall: false, antidelete: false };
    await col('settings').insertOne(s);
  }
  cache.slotSettings.set(slot, s);
  if (slot === 's1') cache.settings = s;
  return s;
}
const saveSettings = (s) => {
  const t = s || cache.slotSettings.get(curSlot());
  return col('settings').replaceOne({ _id: t._id }, t, { upsert: true });
};

async function getGroup(jid) {
  const slot = curSlot();
  const key = slot === 's1' ? jid : slot + '|' + jid;
  if (cache.groups.has(key)) return cache.groups.get(key);
  let g = await col('groups').findOne({ _id: key });
  if (!g) {
    g = {
      _id: key,
      welcome: false,
      goodbye: false,
      welcomeMsg: 'Welcome @user to *{group}* 🎉',
      goodbyeMsg: 'Goodbye @user 👋',
      antilink: 'off',
      antisticker: false,
      antispam: false,
      antibot: false,
      warns: {},
    };
    await col('groups').insertOne(g);
  }
  cache.groups.set(key, g);
  return g;
}
const saveGroup = (g) => col('groups').replaceOne({ _id: g._id }, g, { upsert: true });

// ===================== HELPERS =====================
async function adminInfo(ctx) {
  const { sock, from, sender } = ctx;
  const meta = await sock.groupMetadata(from);
  const same = (p, jid) => {
    const j = jidNormalizedUser(jid || '');
    return [p.id, p.lid, p.phoneNumber].some((x) => x && jidNormalizedUser(x) === j);
  };
  const isAdm = (p) => p.admin === 'admin' || p.admin === 'superadmin';
  const me = [sock.user?.id, sock.user?.lid].filter(Boolean);
  return {
    meta,
    isAdmin: meta.participants.some((p) => isAdm(p) && same(p, sender)),
    isBotAdmin: meta.participants.some((p) => isAdm(p) && me.some((j) => same(p, j))),
  };
}

function getTargets(ctx) {
  const ci = ctx.contextInfo || {};
  const t = [...(ci.mentionedJid || [])];
  if (!t.length && ci.participant) t.push(ci.participant);
  if (!t.length) {
    for (const a of ctx.args) {
      const d = a.replace(/\D/g, '');
      if (d.length >= 8) t.push(d + '@s.whatsapp.net');
    }
  }
  return t;
}

async function getMedia(ctx, kinds) {
  const { m, contextInfo, content, from, sock } = ctx;
  let msg = null;
  if (kinds.some((k) => content[k])) msg = m;
  else if (contextInfo?.quotedMessage) {
    const q = normalizeMessageContent(contextInfo.quotedMessage);
    if (kinds.some((k) => q?.[k])) {
      msg = {
        key: { remoteJid: from, id: contextInfo.stanzaId, participant: contextInfo.participant, fromMe: false },
        message: contextInfo.quotedMessage,
      };
    }
  }
  if (!msg) return null;
  return downloadMediaMessage(msg, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
}

const onoff = (v) => (v === 'on' ? true : v === 'off' ? false : null);
const fmtTime = (s) => {
  s = Math.floor(s);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return `${d}d ${h}h ${m}m ${s % 60}s`;
};
const decode = (s) =>
  s.replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&[a-z#0-9]+;/gi, '');
const pick = (a) => a[Math.floor(Math.random() * a.length)];

async function addWarn(ctx, g, jid, reason) {
  const { sock, from } = ctx;
  const k = num(jid);
  g.warns[k] = (g.warns[k] || 0) + 1;
  const c = g.warns[k];
  if (c >= 3) {
    g.warns[k] = 0;
    await saveGroup(g);
    await sock.sendMessage(from, { text: `⛔ @${k} reached 3 warnings and was removed.\nReason: ${reason}`, mentions: [jid] });
    try { await sock.groupParticipantsUpdate(from, [jid], 'remove'); } catch {}
  } else {
    await saveGroup(g);
    await sock.sendMessage(from, { text: `⚠️ @${k} warning ${c}/3\nReason: ${reason}`, mentions: [jid] });
  }
}

function parseWhen(s) {
  let m = s.match(/^(\d+)(s|m|h|d)$/i);
  if (m) return Date.now() + Number(m[1]) * { s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[m[2].toLowerCase()];
  m = s.match(/^(\d{1,2})(?::(\d{2}))?(am|pm)?$/i);
  if (m) {
    let h = Number(m[1]);
    const min = Number(m[2] || 0);
    const ap = (m[3] || '').toLowerCase();
    if (ap === 'pm' && h < 12) h += 12;
    if (ap === 'am' && h === 12) h = 0;
    if (h > 23 || min > 59) return null;
    const now = new Date(Date.now() + cfg.utcOffset * 36e5);
    const t = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), h, min) - cfg.utcOffset * 36e5;
    return t > Date.now() ? t : t + 864e5;
  }
  return null;
}

// ---------- Gemini AI engine (Interactions API first, generateContent as backup, many models) ----------
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
// used only if Google's model list cannot be fetched
const GEMINI_STATIC = [
  'gemini-3-flash-preview', 'gemini-3.5-flash', 'gemini-3.6-flash', 'gemini-3.7-flash', 'gemini-3.8-flash',
  'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.1-pro-preview',
  'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-argon', 'gemini-4-carbon',
];
const GEMINI_LAST_RESORT = ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-pro'];
const geminiHeaders = { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.geminiKey };
let geminiCache = { at: 0, list: [] };
let geminiListErr = '';
let geminiApi = 'interactions'; // remembers which API worked last
const geminiBad = new Map();
const aiCooldown = new Map();
const aiHistory = new Map();

const errInfo = (e) => ({ st: e.response?.status, msg: String(e.response?.data?.error?.message || e.message || '') });
const isKeyErr = (e) => {
  const { st, msg } = errInfo(e);
  return st === 401 || /api key|api_key|access_token_type|unauthenticated/i.test(msg);
};

// Model chain: Gemini 3 Flash first, then newer Flash, Flash-Lite, Pro, Gemini 4; older 2.5 only as last resort.
async function geminiModels() {
  if (geminiCache.list.length && Date.now() - geminiCache.at < 6 * 36e5) return geminiCache.list;
  let list = [];
  try {
    const { data } = await axios.get(`${GEMINI_BASE}/models?pageSize=200`, { headers: geminiHeaders, timeout: 15000 });
    const found = [];
    for (const m of data.models || []) {
      const name = String(m.name || '').replace('models/', '');
      if (/(image|tts|live|audio|embed|native|robot|computer|transcribe|omni|lyria|veo|customtools|thinking-exp)/i.test(name)) continue;
      const methods = m.supportedGenerationMethods || [];
      if (methods.length && !methods.includes('generateContent') && !methods.some((x) => /interaction/i.test(x))) continue;
      let mm = name.match(/^gemini-(\d+(?:\.\d+)?)-(flash-lite|flash|pro)(?:-(.+))?$/);
      if (mm) {
        const ver = parseFloat(mm[1]);
        if (ver < 3) continue;
        found.push({ name, ver, fam: { flash: 0, 'flash-lite': 1, pro: 2 }[mm[2]], pre: /preview|exp/.test(mm[3] || '') ? 1 : 0 });
        continue;
      }
      mm = name.match(/^gemini-(\d+)-(argon|carbon|hydrogen|neon)$/);
      if (mm && parseFloat(mm[1]) >= 4) found.push({ name, ver: parseFloat(mm[1]), fam: 3, pre: 0 });
    }
    found.sort((a, b) => a.fam - b.fam || a.ver - b.ver || a.pre - b.pre || a.name.localeCompare(b.name));
    list = found.map((f) => f.name);
    geminiListErr = '';
  } catch (e) {
    const i = errInfo(e);
    geminiListErr = `${i.st || e.code || ''} ${i.msg.slice(0, 160)}`;
    console.error('Gemini model list failed:', geminiListErr);
  }
  if (!list.length) list = [...GEMINI_STATIC];
  for (const x of GEMINI_LAST_RESORT) if (!list.includes(x)) list.push(x);
  geminiCache = { at: Date.now(), list };
  console.log('AI model chain:', list.join(' > '));
  return list;
}

// converts chat-style contents into the Interactions API "input"
function toInteractionInput(contents) {
  const textOnly = contents.every((c) => (c.parts || []).every((p) => p.text !== undefined));
  if (textOnly) {
    if (contents.length === 1) return contents[0].parts.map((p) => p.text).join('\n');
    return contents.map((c) => (c.role === 'model' ? 'Assistant: ' : 'User: ') + c.parts.map((p) => p.text).join('\n')).join('\n\n') + '\n\nAssistant:';
  }
  const parts = [];
  for (const c of contents) {
    for (const p of c.parts || []) {
      if (p.text !== undefined) parts.push({ type: 'text', text: p.text });
      else if (p.inline_data) {
        parts.push({ type: /^audio/.test(p.inline_data.mime_type) ? 'audio' : 'image', data: p.inline_data.data, mime_type: p.inline_data.mime_type });
      }
    }
  }
  return parts;
}

async function callInteractions(model, contents, system) {
  const body = { model, input: toInteractionInput(contents), store: false };
  if (system) body.system_instruction = system;
  const { data } = await axios.post(`${GEMINI_BASE}/interactions`, body, { headers: geminiHeaders, timeout: 45000 });
  if (data?.status === 'failed') {
    const msg = data.errors?.[0]?.message || 'interaction failed';
    throw Object.assign(new Error(msg), { response: { status: 500, data: { error: { message: msg } } } });
  }
  let text = '';
  for (const step of data?.steps || []) {
    if (step.type !== 'model_output') continue;
    for (const c of step.content || []) if (c.type === 'text' && c.text) text += c.text;
  }
  return (text || data?.output_text || '').trim();
}

async function callGenerate(model, contents, system) {
  const body = { contents };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  const { data } = await axios.post(`${GEMINI_BASE}/models/${model}:generateContent`, body, { headers: geminiHeaders, timeout: 45000 });
  return (data?.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || '').join('').trim();
}

// Tries each model (and both APIs). The WhatsApp user never sees which model answered.
async function geminiGenerate({ contents, system }) {
  const all = await geminiModels();
  let models = all.filter((m) => (geminiBad.get(m) || 0) <= Date.now());
  if (!models.length) { geminiBad.clear(); models = all; }
  const apis = geminiApi === 'interactions' ? ['interactions', 'generate'] : ['generate', 'interactions'];
  let lastErr;
  for (const model of models) {
    const errs = [];
    for (const api of apis) {
      try {
        const text = api === 'interactions' ? await callInteractions(model, contents, system) : await callGenerate(model, contents, system);
        if (text) { geminiApi = api; console.log('AI answered with', model, 'via', api); return text; }
        errs.push(new Error('empty answer'));
      } catch (e) {
        errs.push(e);
        console.error('AI failed:', model, api, errInfo(e).st || '', errInfo(e).msg.slice(0, 160));
      }
    }
    lastErr = errs[errs.length - 1];
    if (errs.every(isKeyErr)) { lastErr.keyInvalid = true; throw lastErr; } // same key for every model: stop early
    const st = errInfo(errs[0]).st;
    geminiBad.set(model, Date.now() + (st === 404 ? 6 * 36e5 : st === 429 ? 2 * 6e4 : 6e4));
  }
  throw lastErr || new Error('No AI model available');
}

// ---------- OpenAI engine (backup / alternative to Gemini) ----------
const OPENAI_BASE = 'https://api.openai.com/v1';
const OPENAI_STATIC = ['gpt-6-luna', 'gpt-5.6-luna', 'gpt-6.1-terra', 'gpt-5.6-terra', 'gpt-6.2-sol', 'gpt-6.2-astra'];
const openaiHeaders = () => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.openaiKey}` });
let openaiCache = { at: 0, list: [] };
let openaiListErr = '';
const openaiBad = new Map();

// cheapest family first (Luna), then Terra, Sol, Astra; newest version first inside each family
async function openaiModels() {
  if (openaiCache.list.length && Date.now() - openaiCache.at < 6 * 36e5) return openaiCache.list;
  let list = [];
  try {
    const { data } = await axios.get(`${OPENAI_BASE}/models`, { headers: openaiHeaders(), timeout: 15000 });
    const found = [];
    for (const m of data.data || []) {
      const mm = String(m.id || '').match(/^gpt-(\d+(?:\.\d+)?)-(luna|terra|sol|astra)$/);
      if (mm) found.push({ id: m.id, ver: parseFloat(mm[1]), tier: { luna: 0, terra: 1, sol: 2, astra: 3 }[mm[2]] });
    }
    found.sort((a, b) => a.tier - b.tier || b.ver - a.ver);
    list = found.slice(0, 6).map((f) => f.id);
    openaiListErr = '';
  } catch (e) {
    const i = errInfo(e);
    openaiListErr = `${i.st || e.code || ''} ${i.msg.slice(0, 160)}`;
    console.error('OpenAI model list failed:', openaiListErr);
  }
  if (!list.length) list = [...OPENAI_STATIC];
  openaiCache = { at: Date.now(), list };
  console.log('OpenAI model chain:', list.join(' > '));
  return list;
}

function toOpenAIMessages(contents, system) {
  const msgs = [];
  if (system) msgs.push({ role: 'system', content: system });
  for (const c of contents) {
    const role = c.role === 'model' ? 'assistant' : 'user';
    const parts = c.parts || [];
    if (parts.every((p) => p.text !== undefined)) {
      msgs.push({ role, content: parts.map((p) => p.text).join('\n') });
    } else {
      const content = [];
      for (const p of parts) {
        if (p.text !== undefined) content.push({ type: 'text', text: p.text });
        else if (p.inline_data && /^image/.test(p.inline_data.mime_type)) {
          content.push({ type: 'image_url', image_url: { url: `data:${p.inline_data.mime_type};base64,${p.inline_data.data}` } });
        }
      }
      msgs.push({ role, content });
    }
  }
  return msgs;
}

async function openaiCall(model, contents, system) {
  const { data } = await axios.post(`${OPENAI_BASE}/chat/completions`, { model, messages: toOpenAIMessages(contents, system) }, { headers: openaiHeaders(), timeout: 60000 });
  return String(data?.choices?.[0]?.message?.content || '').trim();
}

async function openaiGenerate({ contents, system }) {
  const all = await openaiModels();
  let models = all.filter((m) => (openaiBad.get(m) || 0) <= Date.now());
  if (!models.length) { openaiBad.clear(); models = all; }
  let lastErr;
  for (const model of models) {
    try {
      const text = await openaiCall(model, contents, system);
      if (text) { console.log('AI answered with', model, 'via openai'); return text; }
      lastErr = new Error('empty answer');
    } catch (e) {
      lastErr = e;
      const i = errInfo(e);
      console.error('OpenAI failed:', model, i.st || '', i.msg.slice(0, 160));
      if (i.st === 401) { e.keyInvalid = true; throw e; }
      if (e.response?.data?.error?.code === 'insufficient_quota') { e.outOfCredits = true; throw e; }
      openaiBad.set(model, Date.now() + (i.st === 404 ? 6 * 36e5 : i.st === 429 ? 2 * 6e4 : 6e4));
    }
  }
  throw lastErr || new Error('No OpenAI model available');
}

// ---------- AI router: preferred provider first, the other one is the silent backup ----------
// ---------- xKiro engine (OpenAI-compatible AI gateway; free models need no credit card) ----------
const XKIRO_BASE = 'https://api.xkiro.com/v1';
const xkiroHeaders = () => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.xkiroKey}` });
const XKIRO_VENDORS = ['openai', 'google', 'x-ai', 'deepseek', 'qwen', 'z-ai', 'moonshotai', 'minimax', 'meta', 'nvidia', 'xiaomi', 'tencent', 'cohere'];
let xkiroCache = { at: 0, list: [] };
let xkiroListErr = '';
const xkiroBad = new Map();

// The public catalog marks each model free / paid / premium. We try the free ones first.
async function xkiroModels() {
  if (xkiroCache.list.length && Date.now() - xkiroCache.at < 6 * 36e5) return xkiroCache.list;
  let list = [];
  try {
    const { data } = await axios.get(`${XKIRO_BASE}/models`, { timeout: 15000 });
    const rows = (data.data || []).filter((m) => m.id && !/(embed|image|tts|audio|speech|stealth|whisper|moderation)/i.test(m.id));
    const free = rows.filter((m) => m.access_tier === 'free');
    const rank = (id) => { const v = XKIRO_VENDORS.indexOf(id.split('/')[0]); return v < 0 ? 99 : v; };
    list = (free.length ? free : rows).map((m) => m.id).sort((a, b) => rank(a) - rank(b)).slice(0, 10);
    xkiroListErr = list.length ? '' : 'catalog was empty';
  } catch (e) {
    const i = errInfo(e);
    xkiroListErr = `${i.st || e.code || ''} ${i.msg.slice(0, 160)}`;
    console.error('xKiro model list failed:', xkiroListErr);
  }
  if (list.length) xkiroCache = { at: Date.now(), list };
  console.log('xKiro model chain:', list.join(' > '));
  return list;
}

async function xkiroCall(model, contents, system) {
  const { data } = await axios.post(`${XKIRO_BASE}/chat/completions`, { model, messages: toOpenAIMessages(contents, system) }, { headers: xkiroHeaders(), timeout: 60000 });
  return String(data?.choices?.[0]?.message?.content || '').trim();
}

async function xkiroGenerate({ contents, system }) {
  const all = await xkiroModels();
  if (!all.length) throw Object.assign(new Error('xKiro catalog unavailable'), { response: { status: 503, data: { error: { message: 'xKiro catalog unavailable' } } } });
  let models = all.filter((m) => (xkiroBad.get(m) || 0) <= Date.now());
  if (!models.length) { xkiroBad.clear(); models = all; }
  let lastErr;
  for (const model of models) {
    try {
      const text = await xkiroCall(model, contents, system);
      if (text) { console.log('AI answered with', model, 'via xkiro'); return text; }
      lastErr = new Error('empty answer');
    } catch (e) {
      lastErr = e;
      const i = errInfo(e);
      const code = e.response?.data?.error?.code || '';
      console.error('xKiro failed:', model, i.st || '', code, i.msg.slice(0, 140));
      if (i.st === 401) { e.keyInvalid = true; throw e; }
      if (i.st === 402 || /insufficient|balance/i.test(code)) { e.outOfCredits = true; throw e; }
      xkiroBad.set(model, Date.now() + (i.st === 403 || i.st === 404 ? 6 * 36e5 : i.st === 429 ? 5 * 6e4 : 6e4));
    }
  }
  throw lastErr || new Error('No xKiro model available');
}

// ---------- AI router: preferred provider first, the others are silent backups ----------
const aiDown = new Map();
let lastAiProvider = '';
const AI_ENGINES = {
  xkiro: { ready: () => !!cfg.xkiroKey, run: (a) => xkiroGenerate(a) },
  gemini: { ready: () => !!cfg.geminiKey, run: (a) => geminiGenerate(a) },
  openai: { ready: () => !!cfg.openaiKey, run: (a) => openaiGenerate(a) },
};
async function aiGenerate(args) {
  const first = (cache.settings && cache.settings.aiProvider) || 'xkiro';
  const order = [first, ...Object.keys(AI_ENGINES).filter((p) => p !== first)].filter((p) => AI_ENGINES[p]);
  let lastErr;
  for (let round = 0; round < 2; round++) {
    let tried = 0;
    for (const p of order) {
      if (!AI_ENGINES[p].ready()) continue;
      if (round === 0 && (aiDown.get(p) || 0) > Date.now()) continue;
      tried++;
      try {
        const text = await AI_ENGINES[p].run(args);
        lastAiProvider = p;
        return text;
      } catch (e) {
        lastErr = e;
        console.error('AI provider failed:', p, errInfo(e).st || '', errInfo(e).msg.slice(0, 120));
        if (e.keyInvalid || e.outOfCredits) aiDown.set(p, Date.now() + 10 * 6e4);
      }
    }
    if (tried) break;
  }
  throw lastErr || new Error('No AI provider available');
}

// daily limit per person (owner is unlimited) so a paid key cannot be drained
const AI_DAILY_LIMIT = 30;
const aiDaily = new Map();
async function aiAsk(ctx, args) {
  if (!ctx.isOwner || curSlot() !== 's1') {
    const k = num(ctx.sender);
    const day = new Date().toISOString().slice(0, 10);
    const u = aiDaily.get(k);
    const n = u && u.day === day ? u.n : 0;
    if (n >= AI_DAILY_LIMIT) throw Object.assign(new Error('daily limit'), { quota: true });
    aiDaily.set(k, { day, n: n + 1 });
  }
  return aiGenerate(args);
}

function aiErrorText(e) {
  console.error('AI error:', e.response?.status || '', e.response?.data?.error?.message || e.message);
  if (e.quota) return '⏳ You have reached today’s AI limit. Please try again tomorrow.';
  if (e.outOfCredits) return '❌ AI credits have run out. Please tell the owner.';
  if (e.keyInvalid) return '❌ AI is not set up correctly (API key problem). Please tell the owner.';
  if (e.response?.status === 429) return '⏳ AI is very busy right now. Please try again in a minute.';
  return '❌ AI could not answer right now. Please try again shortly.';
}

const PERSONAS = {
  default: '',
  teacher: 'You are a patient teacher. Explain step by step with simple examples.',
  chef: 'You are a friendly chef. Give practical recipes and cooking tips, including East African options when relevant.',
  comedian: 'You are a witty comedian. Stay helpful but keep answers funny and light-hearted.',
  coder: 'You are an expert programmer. Give correct, concise code with short explanations.',
  coach: 'You are a motivating life and fitness coach. Be encouraging and practical.',
  poet: 'You are a creative poet. Answer in short, beautiful verse when it fits.',
};
function aiSystem(persona) {
  return (
    `You are ${cfg.botName}, a friendly and helpful WhatsApp assistant made by ${cfg.ownerName}. ` +
    'Reply in the same language the user writes in (Swahili, English, etc.). Keep answers clear and short enough for a phone screen, using short paragraphs. ' +
    'For emphasis use WhatsApp style *bold* with single asterisks. Do not use markdown headings or tables.' +
    (PERSONAS[persona] ? ' ' + PERSONAS[persona] : '')
  );
}
function cleanAi(t) {
  t = t.replace(/\*\*(.+?)\*\*/g, '*$1*').replace(/^#{1,6}\s*(.+)$/gm, '*$1*');
  return t.length > 3800 ? t.slice(0, 3800) + '...' : t;
}
function quotedText(ctx) {
  const q = ctx.contextInfo?.quotedMessage && normalizeMessageContent(ctx.contextInfo.quotedMessage);
  return q?.conversation || q?.extendedTextMessage?.text || q?.imageMessage?.caption || q?.videoMessage?.caption || '';
}

// ===================== COMMANDS =====================
const list = [];
const map = new Map();
function add(opts, run) {
  const c = { ...opts, run };
  list.push(c);
  for (const n of c.names) map.set(n, c);
}

// ---------- GENERAL ----------
const MENU_META = {
  General: ['🏠', 'General commands'],
  AI: ['🧠', 'AI assistant: chat, vision, translate'],
  Tools: ['🔧', 'Handy tools and lookups'],
  Media: ['🎨', 'Stickers, voice and images'],
  Games: ['🎮', 'Games and fun picks'],
  Level: ['🏆', 'XP, levels and daily rewards'],
  Productivity: ['📝', 'Reminders, notes and to-do'],
  Fun: ['🎲', 'Jokes, polls and trivia'],
  Group: ['👥', 'Group management'],
  Security: ['🛡️', 'Protection and warnings'],
  Settings: ['⚙️', 'Owner and group settings'],
};
const MENU_ORDER = Object.keys(MENU_META);
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const footer = () => `✨ _Powered by ${cfg.botName}_ ✨`;

function localNow() {
  const d = new Date(Date.now() + cfg.utcOffset * 36e5);
  const pad = (n) => String(n).padStart(2, '0');
  return {
    hour: d.getUTCHours(),
    date: `${DAYS[d.getUTCDay()]}, ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`,
    time: `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`,
  };
}

let ppCache = { at: 0, url: null };
async function menuImageUrl(ctx) {
  if (ctx.settings.menuImage) return ctx.settings.menuImage;
  if (Date.now() - ppCache.at < 36e5) return ppCache.url;
  let url = null;
  try { url = await ctx.sock.profilePictureUrl(jidNormalizedUser(ctx.sock.user.id), 'image'); } catch {}
  ppCache = { at: Date.now(), url };
  return url;
}

function mainMenu(ctx, cats) {
  const p = ctx.prefix;
  const n = localNow();
  const greet = n.hour < 12 ? 'Habari za asubuhi' : n.hour < 16 ? 'Habari za mchana' : n.hour < 19 ? 'Habari za jioni' : 'Habari za usiku';
  let t = `╔══════════════════╗\n   🔥 *${cfg.botName}* 🔥\n╚══════════════════╝\n\n`;
  t += `👋 ${greet}, *${ctx.m.pushName || 'rafiki'}*!\n\n`;
  t += `┌─〔 📊 *BOT INFO* 〕\n│ 👑 Owner : ${cfg.ownerName}\n│ ⚡ Prefix : ${p}\n│ 🌐 Mode : ${ctx.settings.mode}\n│ ⏱️ Uptime : ${fmtTime(process.uptime())}\n│ 📅 ${n.date}\n│ 🕐 ${n.time} EAT\n│ 🧩 Commands : ${list.length}\n└──────────────\n\n`;
  t += `┌─〔 📂 *CATEGORIES* 〕\n`;
  for (const c of MENU_ORDER) if (cats[c]) t += `│ ${MENU_META[c][0]} ${p}menu ${c.toLowerCase()} · ${cats[c].length}\n`;
  t += `└──────────────\n\n📜 ${p}menu all → every command\n\n${footer()}`;
  return t;
}

function catMenu(ctx, cats, name) {
  const p = ctx.prefix;
  const [icon, desc] = MENU_META[name];
  let t = `╭──〔 ${icon} *${name.toUpperCase()}* 〕──╮\n│ _${desc}_\n│\n`;
  for (const c of cats[name]) t += `│ ➤ ${p}${c.names[0]}\n`;
  t += `╰──────────────╯\n\n${footer()}`;
  return t;
}

function allMenu(ctx, cats) {
  const p = ctx.prefix;
  let t = `╔══════════════════╗\n   🔥 *${cfg.botName}* 🔥\n╚══════════════════╝\n\n`;
  for (const name of MENU_ORDER) {
    if (!cats[name]) continue;
    t += `╭──〔 ${MENU_META[name][0]} *${name.toUpperCase()}* 〕\n`;
    for (const c of cats[name]) t += `│ ➤ ${p}${c.names[0]}\n`;
    t += `╰──────────────\n\n`;
  }
  return t + footer();
}

add({ names: ['menu', 'help'], cat: 'General' }, async (ctx) => {
  const cats = {};
  for (const c of list) (cats[c.cat] ||= []).push(c);
  const arg = (ctx.args[0] || '').toLowerCase();
  if (arg === 'all') return ctx.reply(allMenu(ctx, cats));
  const found = MENU_ORDER.find((c) => c.toLowerCase() === arg && cats[c]);
  if (found) return ctx.reply(catMenu(ctx, cats, found));
  const text = mainMenu(ctx, cats);
  const url = text.length <= 1000 ? await menuImageUrl(ctx) : null;
  if (url) {
    try { return await ctx.sock.sendMessage(ctx.from, { image: { url }, caption: text }, { quoted: ctx.m }); } catch {}
  }
  await ctx.reply(text);
});

add({ names: ['setmenuimg'], cat: 'Settings', owner: true }, async (ctx) => {
  const v = ctx.args[0];
  if (!v || (v !== 'off' && !/^https?:\/\//i.test(v))) return ctx.reply('Usage: .setmenuimg https://link-to-image.jpg\n(or .setmenuimg off to use the bot profile picture)');
  ctx.settings.menuImage = v === 'off' ? '' : v;
  await saveSettings();
  await ctx.reply(v === 'off' ? '🖼️ Menu image reset.' : '🖼️ Menu image updated.');
});

add({ names: ['alive'], cat: 'General' }, (ctx) =>
  ctx.reply(`✅ *${cfg.botName}* is alive!\nUptime: ${fmtTime(process.uptime())}\nMode: ${ctx.settings.mode}`));

add({ names: ['ping'], cat: 'General' }, async (ctx) => {
  const t = Date.now();
  const sent = await ctx.sock.sendMessage(ctx.from, { text: 'Pinging...' }, { quoted: ctx.m });
  await ctx.sock.sendMessage(ctx.from, { text: `🏓 Pong! ${Date.now() - t}ms`, edit: sent.key });
});

add({ names: ['owner'], cat: 'General' }, (ctx) => ctx.reply(`👑 *Owner:* ${cfg.ownerName}\n📞 wa.me/${cfg.ownerNumber}`));
add({ names: ['runtime', 'uptime'], cat: 'General' }, (ctx) => ctx.reply(`⏱️ Running for ${fmtTime(process.uptime())}`));
add({ names: ['id'], cat: 'General' }, (ctx) => ctx.reply(`Chat ID: ${ctx.from}\nYour ID: ${ctx.sender}`));

// ---------- AI (Gemini, many models) ----------
add({ names: ['ai', 'ask', 'gemini'], cat: 'AI' }, async (ctx) => {
  const q = ctx.text;
  if (!q) return ctx.reply('Usage: .ai what is the capital of Kenya?\nI remember our chat. Use .aiclear to start fresh.');
  const k = num(ctx.sender);
  if (Date.now() - (aiCooldown.get(k) || 0) < 3000) return ctx.reply('⏳ Wait a few seconds before asking again.');
  aiCooldown.set(k, Date.now());
  const key = ctx.from + '|' + k;
  let h = aiHistory.get(key);
  if (!h || Date.now() - h.at > 30 * 60 * 1000) h = { at: 0, turns: [] };
  const u = await col('users').findOne({ _id: k });
  const contents = [...h.turns, { role: 'user', parts: [{ text: q }] }];
  try {
    const ans = await aiAsk(ctx, { contents, system: aiSystem(u?.persona) });
    h.turns = [...contents, { role: 'model', parts: [{ text: ans }] }].slice(-16);
    h.at = Date.now();
    aiHistory.set(key, h);
    await ctx.reply(cleanAi(ans));
  } catch (e) {
    await ctx.reply(aiErrorText(e));
  }
});

add({ names: ['vision', 'see'], cat: 'AI' }, async (ctx) => {
  const raw = await getMedia(ctx, ['imageMessage']);
  if (!raw) return ctx.reply('Send or reply to an *image* with .vision <question>\nExample: .vision what is in this picture?');
  const k = num(ctx.sender);
  if (Date.now() - (aiCooldown.get(k) || 0) < 3000) return ctx.reply('⏳ Wait a few seconds before asking again.');
  aiCooldown.set(k, Date.now());
  let jpeg;
  try {
    jpeg = await sharp(raw).rotate().resize({ width: 1280, withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
  } catch { return ctx.reply('❌ Could not read that image.'); }
  const q = ctx.text || 'Describe this image in detail and point out anything important.';
  try {
    const ans = await aiAsk(ctx, {
      contents: [{ role: 'user', parts: [{ inline_data: { mime_type: 'image/jpeg', data: jpeg.toString('base64') } }, { text: q }] }],
      system: aiSystem(),
    });
    await ctx.reply(cleanAi(ans));
  } catch (e) {
    await ctx.reply(aiErrorText(e));
  }
});

add({ names: ['persona'], cat: 'AI' }, async (ctx) => {
  const v = (ctx.args[0] || '').toLowerCase();
  if (!v || !(v in PERSONAS)) {
    return ctx.reply('🎭 *AI personas*\n' + Object.keys(PERSONAS).map((n) => `• ${n}`).join('\n') + `\n\nUse: ${ctx.prefix}persona teacher`);
  }
  await col('users').updateOne({ _id: num(ctx.sender) }, { $set: { persona: v === 'default' ? '' : v, jid: ctx.sender } }, { upsert: true });
  aiHistory.delete(ctx.from + '|' + num(ctx.sender));
  await ctx.reply(`🎭 Persona set to *${v}*. Chat memory cleared.`);
});

add({ names: ['aiclear', 'clearai'], cat: 'AI' }, async (ctx) => {
  aiHistory.delete(ctx.from + '|' + num(ctx.sender));
  await ctx.reply('🧹 AI memory cleared. Let’s start fresh!');
});

add({ names: ['aitest'], cat: 'AI', owner: true }, async (ctx) => {
  const why = (e) => { const i = errInfo(e); return `${i.st || e.code || ''} ${i.msg.slice(0, 160)}`; };
  const gk = cfg.geminiKey || '', ok = cfg.openaiKey || '', xk = cfg.xkiroKey || '';
  const ask = [{ role: 'user', parts: [{ text: 'Reply with the single word OK' }] }];
  let out = `🔧 *AI test*\nFirst choice: ${ctx.settings.aiProvider || 'xkiro'}\n\n*xKiro* key: ${xk ? xk.slice(0, 6) + '… (' + xk.length + ' chars)' : 'not set'}\n`;
  if (xk) {
    xkiroCache = { at: 0, list: [] };
    const xm = await xkiroModels();
    out += xkiroListErr ? `• models: ❌ ${xkiroListErr}\n` : `• free models: ${xm.length}, first: ${xm[0]}\n`;
    if (xm[0]) { try { out += `• chat: ✅ ${(await xkiroCall(xm[0], ask, '')).slice(0, 30)}\n`; } catch (e) { out += `• chat: ❌ ${why(e)}\n`; } }
  }
  out += `\n*Gemini* key: ${gk.slice(0, 3)}… (${gk.length} chars)\n`;
  geminiCache = { at: 0, list: [] };
  const gm = await geminiModels();
  out += geminiListErr ? `• models: ❌ ${geminiListErr}\n` : `• models: ✅ ${gm.length}, first: ${gm[0]}\n`;
  try { out += `• Interactions: ✅ ${(await callInteractions(gm[0], ask, '')).slice(0, 30)}\n`; } catch (e) { out += `• Interactions: ❌ ${why(e)}\n`; }
  try { out += `• generateContent: ✅ ${(await callGenerate(gm[0], ask, '')).slice(0, 30)}\n`; } catch (e) { out += `• generateContent: ❌ ${why(e)}\n`; }
  out += `\n*OpenAI* key: ${ok ? ok.slice(0, 3) + '… (' + ok.length + ' chars)' : 'not set'}\n`;
  if (ok) {
    openaiCache = { at: 0, list: [] };
    const om = await openaiModels();
    out += openaiListErr ? `• models: ❌ ${openaiListErr}\n` : `• models: ✅ ${om.length}, first: ${om[0]}\n`;
    try { out += `• chat: ✅ ${(await openaiCall(om[0], ask, '')).slice(0, 30)}\n`; } catch (e) { out += `• chat: ❌ ${why(e)}\n`; }
  }
  try {
    geminiBad.clear(); openaiBad.clear(); xkiroBad.clear(); aiDown.clear();
    const a = await aiGenerate({ contents: ask });
    out += `\nBot answer: ✅ ${a.slice(0, 40)} (via ${lastAiProvider})`;
  } catch (e) { out += `\nBot answer: ❌ ${why(e)}`; }
  await ctx.reply(out);
});

add({ names: ['aiprovider'], cat: 'AI', owner: true }, async (ctx) => {
  const v = (ctx.args[0] || '').toLowerCase();
  if (!['xkiro', 'gemini', 'openai'].includes(v)) return ctx.reply(`🔀 AI order: *${ctx.settings.aiProvider || 'xkiro'}* first, the others are backups.\nChange with: .aiprovider xkiro|gemini|openai`);
  ctx.settings.aiProvider = v;
  await saveSettings();
  aiDown.clear();
  await ctx.reply(`🔀 *${v}* is now tried first. The others are silent backups.`);
});

// ---------- AI that works by itself ----------
const autoCool = new Map();
async function autoAi(ctx, text) {
  if (ctx.isMe || !text || text.trim().length < 2) return;
  const g = await getGroup(ctx.from);
  if (!(g.autoai || (!ctx.isGroup && ctx.settings.autoaiDm))) return;
  if (ctx.isGroup) {
    // in groups the bot only joins in when it is mentioned, replied to, or called by name
    const ci = ctx.contextInfo;
    const mentioned = (ci?.mentionedJid || []).some((j) => ctx.myNums.includes(num(j)));
    const replied = ci?.participant && ctx.myNums.includes(num(ci.participant));
    if (!mentioned && !replied && !/^(luqman|bot|ai)\b/i.test(text.trim())) return;
  }
  if (Date.now() - (autoCool.get(ctx.from) || 0) < 5000) return;
  autoCool.set(ctx.from, Date.now());
  const k = num(ctx.sender);
  const key = ctx.from + '|' + k;
  let h = aiHistory.get(key);
  if (!h || Date.now() - h.at > 30 * 60 * 1000) h = { at: 0, turns: [] };
  const u = await col('users').findOne({ _id: k });
  const contents = [...h.turns, { role: 'user', parts: [{ text }] }];
  const ans = await aiAsk(ctx, { contents, system: aiSystem(u?.persona) + ' You are answering automatically on behalf of the account owner. Keep it short and polite.' });
  h.turns = [...contents, { role: 'model', parts: [{ text: ans }] }].slice(-16);
  h.at = Date.now();
  aiHistory.set(key, h);
  await ctx.reply('🤖 ' + cleanAi(ans));
}

add({ names: ['autoai'], cat: 'AI' }, async (ctx) => {
  const first = (ctx.args[0] || '').toLowerCase();
  const dm = first === 'dm';
  const v = onoff(dm ? (ctx.args[1] || '').toLowerCase() : first);
  if (v === null) return ctx.reply('Usage:\n.autoai on|off  (this chat; in groups it answers when mentioned or replied to)\n.autoai dm on|off  (every private chat, owner only)');
  if (dm) {
    if (!ctx.isOwner) return ctx.reply('⛔ Owner only.');
    ctx.settings.autoaiDm = v;
    await saveSettings();
    return ctx.reply(`🤖 Auto AI in private chats: *${v ? 'ON' : 'OFF'}*\nReplies start with 🤖 so people know they are automatic.`);
  }
  if (ctx.isGroup) {
    const info = await adminInfo(ctx);
    if (!info.isAdmin && !ctx.isOwner) return ctx.reply('⛔ Only group admins can use this.');
  } else if (!ctx.isOwner) return ctx.reply('⛔ Owner only.');
  const g = await getGroup(ctx.from);
  g.autoai = v;
  await saveGroup(g);
  await ctx.reply(`🤖 Auto AI in this chat: *${v ? 'ON' : 'OFF'}*${v && ctx.isGroup ? '\nI answer when someone mentions me, replies to me, or starts with “luqman”.' : ''}`);
});

add({ names: ['sendlater', 'schedule'], cat: 'Productivity', owner: true }, async (ctx) => {
  const [when, ...rest] = ctx.args;
  const text = rest.join(' ');
  const at = when && parseWhen(when);
  if (!at || !text) return ctx.reply('Usage:\n.sendlater 18:30 Good evening everyone\n.sendlater 2h Meeting starts now\n(Time zone: East Africa, UTC+3)');
  await col('reminders').insertOne({ jid: ctx.from, user: null, at, text, slot: curSlot(), plain: true });
  const local = new Date(at + cfg.utcOffset * 36e5).toISOString().replace('T', ' ').slice(0, 16);
  await ctx.reply(`📨 Message scheduled for ${local} (EAT) in this chat.`);
});

add({ names: ['setlogchat'], cat: 'Settings', owner: true }, async (ctx) => {
  if ((ctx.args[0] || '').toLowerCase() === 'off') {
    ctx.settings.logChat = '';
    await saveSettings();
    return ctx.reply('📋 Log chat reset. Reports go to your own chat again.');
  }
  if (!ctx.isGroup) return ctx.reply('Usage: send .setlogchat inside a private group that only you are in.');
  ctx.settings.logChat = ctx.from;
  await saveSettings();
  await ctx.reply('📋 This group is now the log chat. Deleted-message reports will arrive here.');
});

add({ names: ['translate', 'tr'], cat: 'AI' }, async (ctx) => {
  const [lang, ...rest] = ctx.args;
  const text = rest.join(' ') || quotedText(ctx);
  if (!lang || !text) return ctx.reply('Usage: .translate sw Hello how are you\n(or reply to a message: .translate en)');
  try {
    await ctx.reply(cleanAi(await aiAsk(ctx, { contents: [{ role: 'user', parts: [{ text: `Translate the following text to ${lang}. Reply with the translation only.\n\n${text}` }] }] })));
  } catch (e) { await ctx.reply(aiErrorText(e)); }
});

add({ names: ['summarize', 'sum'], cat: 'AI' }, async (ctx) => {
  const text = ctx.text || quotedText(ctx);
  if (!text) return ctx.reply('Usage: .summarize <text>  (or reply to a message)');
  try {
    await ctx.reply(cleanAi(await aiAsk(ctx, { contents: [{ role: 'user', parts: [{ text: `Summarize this briefly, in the same language as the text:\n\n${text}` }] }] })));
  } catch (e) { await ctx.reply(aiErrorText(e)); }
});

// ---------- TOOLS ----------
add({ names: ['calc'], cat: 'Tools' }, async (ctx) => {
  const e = ctx.text.replace(/x/gi, '*').replace(/\^/g, '**');
  if (!e || !/^[0-9+\-*/().%\s]+$/.test(e)) return ctx.reply('Usage: .calc 12*(3+4)');
  try {
    const r = Function(`"use strict"; return (${e})`)();
    if (typeof r !== 'number' || !isFinite(r)) throw new Error();
    await ctx.reply(`🧮 ${ctx.text} = *${r}*`);
  } catch { await ctx.reply('Invalid expression.'); }
});

add({ names: ['echo'], cat: 'Tools' }, (ctx) => (ctx.text ? ctx.reply(ctx.text) : ctx.reply('Usage: .echo hello')));

add({ names: ['weather'], cat: 'Tools' }, async (ctx) => {
  if (!ctx.text) return ctx.reply('Usage: .weather Dar es Salaam');
  try {
    const { data } = await axios.get(`https://wttr.in/${encodeURIComponent(ctx.text)}?format=%l:+%c+%C,+%t+(feels+%f),+humidity+%h,+wind+%w`, { timeout: 15000 });
    await ctx.reply(`🌤️ ${String(data).trim()}`);
  } catch { await ctx.reply('Could not get weather. Check the city name.'); }
});

add({ names: ['currency', 'convert'], cat: 'Tools' }, async (ctx) => {
  const [amt, from, to] = ctx.args;
  if (!amt || !from || !to || isNaN(amt)) return ctx.reply('Usage: .currency 100 usd tzs');
  try {
    const { data } = await axios.get(`https://open.er-api.com/v6/latest/${from.toUpperCase()}`, { timeout: 15000 });
    const rate = data.rates?.[to.toUpperCase()];
    if (!rate) return ctx.reply('Unknown currency code.');
    await ctx.reply(`💱 ${amt} ${from.toUpperCase()} = *${(amt * rate).toLocaleString(undefined, { maximumFractionDigits: 2 })} ${to.toUpperCase()}*`);
  } catch { await ctx.reply('Currency service unavailable. Try again later.'); }
});

add({ names: ['qr'], cat: 'Tools' }, async (ctx) => {
  if (!ctx.text) return ctx.reply('Usage: .qr https://example.com');
  const buf = await QRCode.toBuffer(ctx.text, { width: 500, margin: 2 });
  await ctx.sock.sendMessage(ctx.from, { image: buf, caption: '✅ QR code ready' }, { quoted: ctx.m });
});

// ---------- MEDIA ----------
add({ names: ['sticker', 's'], cat: 'Media' }, async (ctx) => {
  const buf = await getMedia(ctx, ['imageMessage']);
  if (!buf) return ctx.reply('Send or reply to an *image* with .sticker');
  const st = new Sticker(buf, { pack: cfg.stickerPack, author: cfg.botName, type: 'full', quality: 60 });
  await ctx.sock.sendMessage(ctx.from, await st.toMessage(), { quoted: ctx.m });
});

add({ names: ['toimg'], cat: 'Media' }, async (ctx) => {
  const buf = await getMedia(ctx, ['stickerMessage']);
  if (!buf) return ctx.reply('Reply to a *sticker* with .toimg');
  try {
    const png = await sharp(buf).png().toBuffer();
    await ctx.sock.sendMessage(ctx.from, { image: png }, { quoted: ctx.m });
  } catch { await ctx.reply('Animated stickers are not supported.'); }
});

add({ names: ['tts'], cat: 'Media' }, async (ctx) => {
  let lang = 'en';
  let text = ctx.text;
  if (ctx.args[0] && /^[a-z]{2}(-[A-Za-z]{2})?$/.test(ctx.args[0]) && ctx.args.length > 1) {
    lang = ctx.args[0];
    text = ctx.args.slice(1).join(' ');
  }
  if (!text) return ctx.reply('Usage: .tts sw Habari yako\n(language code optional, default en)');
  if (text.length > 200) return ctx.reply('Max 200 characters.');
  try {
    const url = tts.getAudioUrl(text, { lang, slow: false, host: 'https://translate.google.com' });
    const { data } = await axios.get(url, { responseType: 'arraybuffer', timeout: 20000 });
    await ctx.sock.sendMessage(ctx.from, { audio: Buffer.from(data), mimetype: 'audio/mpeg', ptt: true }, { quoted: ctx.m });
  } catch { await ctx.reply('TTS failed. Try again.'); }
});

// ---------- PRODUCTIVITY ----------
add({ names: ['remind', 'reminder'], cat: 'Productivity' }, async (ctx) => {
  const [when, ...rest] = ctx.args;
  const text = rest.join(' ');
  const at = when && parseWhen(when);
  if (!at || !text) return ctx.reply('Usage:\n.remind 10m call mom\n.remind 18:30 pray\n.remind 6pm gym\n(Time zone: East Africa, UTC+3)');
  await col('reminders').insertOne({ jid: ctx.from, user: ctx.sender, at, text, slot: curSlot() });
  const local = new Date(at + cfg.utcOffset * 36e5).toISOString().replace('T', ' ').slice(0, 16);
  await ctx.reply(`⏰ Reminder set for ${local} (EAT)\n📌 ${text}`);
});

const userItems = (ctx, type) => col('items').find({ user: num(ctx.sender), type }).sort({ ts: 1 }).toArray();

add({ names: ['note'], cat: 'Productivity' }, async (ctx) => {
  if (!ctx.text) return ctx.reply('Usage: .note buy milk');
  await col('items').insertOne({ user: num(ctx.sender), type: 'note', text: ctx.text, ts: Date.now() });
  await ctx.reply('📝 Note saved.');
});

add({ names: ['notes'], cat: 'Productivity' }, async (ctx) => {
  const n = await userItems(ctx, 'note');
  if (!n.length) return ctx.reply('You have no notes.');
  await ctx.reply('📝 *Your notes*\n' + n.map((x, i) => `${i + 1}. ${x.text}`).join('\n') + '\n\nDelete: .delnote <number>');
});

add({ names: ['delnote'], cat: 'Productivity' }, async (ctx) => {
  const n = await userItems(ctx, 'note');
  const it = n[Number(ctx.args[0]) - 1];
  if (!it) return ctx.reply('Usage: .delnote 2');
  await col('items').deleteOne({ _id: it._id });
  await ctx.reply('🗑️ Note deleted.');
});

add({ names: ['todo'], cat: 'Productivity' }, async (ctx) => {
  const sub = (ctx.args[0] || 'list').toLowerCase();
  const rest = ctx.args.slice(1).join(' ');
  const items = await userItems(ctx, 'todo');
  if (sub === 'add') {
    if (!rest) return ctx.reply('Usage: .todo add finish homework');
    await col('items').insertOne({ user: num(ctx.sender), type: 'todo', text: rest, done: false, ts: Date.now() });
    return ctx.reply('✅ Added to your to-do list.');
  }
  if (sub === 'done' || sub === 'del') {
    const it = items[Number(rest) - 1];
    if (!it) return ctx.reply(`Usage: .todo ${sub} <number>`);
    if (sub === 'done') await col('items').updateOne({ _id: it._id }, { $set: { done: true } });
    else await col('items').deleteOne({ _id: it._id });
    return ctx.reply(sub === 'done' ? '☑️ Marked as done.' : '🗑️ Removed.');
  }
  if (!items.length) return ctx.reply('Your to-do list is empty.\nAdd: .todo add <task>');
  await ctx.reply('📋 *To-do*\n' + items.map((x, i) => `${i + 1}. ${x.done ? '☑️' : '⬜'} ${x.text}`).join('\n') + '\n\n.todo add | done <n> | del <n>');
});

// ---------- FUN ----------
const jokes = [
  'Why do programmers prefer dark mode? Because light attracts bugs.',
  'I told my phone I needed space. Now it keeps showing "storage full".',
  'Why did the scarecrow win an award? He was outstanding in his field.',
  'I would tell you a UDP joke, but you might not get it.',
  'Why don’t eggs tell jokes? They’d crack each other up.',
  'My bank account and I have something in common: we both lose interest quickly.',
];
const quotes = [
  '“The best way to predict the future is to create it.” – Peter Drucker',
  '“It always seems impossible until it’s done.” – Nelson Mandela',
  '“Don’t watch the clock; do what it does. Keep going.” – Sam Levenson',
  '“Whether you think you can or you think you can’t, you’re right.” – Henry Ford',
  '“Small steps every day lead to big results.”',
];

add({ names: ['joke'], cat: 'Fun' }, (ctx) => ctx.reply('😂 ' + pick(jokes)));
add({ names: ['quote'], cat: 'Fun' }, (ctx) => ctx.reply('💬 ' + pick(quotes)));
add({ names: ['roll', 'dice'], cat: 'Fun' }, (ctx) => {
  const max = Math.min(Math.max(parseInt(ctx.args[0]) || 6, 2), 1000000);
  return ctx.reply(`🎲 You rolled *${1 + Math.floor(Math.random() * max)}* (1-${max})`);
});

add({ names: ['poll'], cat: 'Fun' }, async (ctx) => {
  const parts = ctx.text.split('|').map((s) => s.trim()).filter(Boolean);
  if (parts.length < 3) return ctx.reply('Usage: .poll Best food? | Pizza | Rice | Chips');
  await ctx.sock.sendMessage(ctx.from, { poll: { name: parts[0], values: parts.slice(1, 13), selectableCount: 1 } });
});

add({ names: ['trivia'], cat: 'Fun' }, async (ctx) => {
  try {
    const { data } = await axios.get('https://opentdb.com/api.php?amount=1&type=multiple', { timeout: 15000 });
    const q = data.results[0];
    const opts = [...q.incorrect_answers, q.correct_answer].map(decode).sort(() => Math.random() - 0.5);
    const letters = ['A', 'B', 'C', 'D'];
    const ans = letters[opts.indexOf(decode(q.correct_answer))];
    await ctx.reply(`🧠 *Trivia* (${decode(q.category)})\n\n${decode(q.question)}\n\n` + opts.map((o, i) => `${letters[i]}. ${o}`).join('\n') + '\n\nAnswer in 20 seconds...');
    setTimeout(() => ctx.sock.sendMessage(ctx.from, { text: `✅ Answer: *${ans}. ${decode(q.correct_answer)}*` }).catch(() => {}), 20000);
  } catch { await ctx.reply('Trivia service unavailable.'); }
});

// ---------- GROUP ----------
add({ names: ['tagall'], cat: 'Group', group: true, admin: true }, async (ctx) => {
  const { meta } = await adminInfo(ctx);
  const ids = meta.participants.map((p) => p.id);
  await ctx.sock.sendMessage(ctx.from, { text: `📢 *${ctx.text || 'Attention everyone'}*\n\n` + ids.map((i) => `• @${num(i)}`).join('\n'), mentions: ids });
});

add({ names: ['hidetag'], cat: 'Group', group: true, admin: true }, async (ctx) => {
  const { meta } = await adminInfo(ctx);
  await ctx.sock.sendMessage(ctx.from, { text: ctx.text || '📢', mentions: meta.participants.map((p) => p.id) });
});

add({ names: ['admins'], cat: 'Group', group: true }, async (ctx) => {
  const { meta } = await adminInfo(ctx);
  const a = meta.participants.filter((p) => p.admin).map((p) => p.id);
  await ctx.sock.sendMessage(ctx.from, { text: '👮 *Admins*\n' + a.map((i) => `• @${num(i)}`).join('\n'), mentions: a }, { quoted: ctx.m });
});

add({ names: ['ginfo', 'groupinfo'], cat: 'Group', group: true }, async (ctx) => {
  const { meta } = await adminInfo(ctx);
  await ctx.reply(`👥 *${meta.subject}*\nMembers: ${meta.participants.length}\nAdmins: ${meta.participants.filter((p) => p.admin).length}\nCreated: ${new Date(meta.creation * 1000).toDateString()}\n\n${meta.desc || 'No description'}`);
});

add({ names: ['linkgc', 'link'], cat: 'Group', group: true, botAdmin: true }, async (ctx) => {
  const code = await ctx.sock.groupInviteCode(ctx.from);
  await ctx.reply(`🔗 https://chat.whatsapp.com/${code}`);
});

const memberAction = (name, action, done) =>
  add({ names: [name], cat: 'Group', group: true, admin: true, botAdmin: true }, async (ctx) => {
    const t = getTargets(ctx);
    if (!t.length) return ctx.reply(`Usage: .${name} @user (or reply / number)`);
    const r = await ctx.sock.groupParticipantsUpdate(ctx.from, t, action);
    const failed = Array.isArray(r) ? r.filter((x) => x.status && x.status !== '200') : [];
    await ctx.reply(failed.length ? `Some actions failed (${failed.map((f) => f.status).join(', ')}).` : done);
  });
memberAction('kick', 'remove', '✅ Removed.');
memberAction('add', 'add', '✅ Added (or invite sent).');
memberAction('promote', 'promote', '✅ Promoted to admin.');
memberAction('demote', 'demote', '✅ Demoted.');

add({ names: ['mute'], cat: 'Group', group: true, admin: true, botAdmin: true }, async (ctx) => {
  await ctx.sock.groupSettingUpdate(ctx.from, 'announcement');
  await ctx.reply('🔇 Group muted. Only admins can send messages.');
});
add({ names: ['unmute'], cat: 'Group', group: true, admin: true, botAdmin: true }, async (ctx) => {
  await ctx.sock.groupSettingUpdate(ctx.from, 'not_announcement');
  await ctx.reply('🔊 Group unmuted.');
});
add({ names: ['setname'], cat: 'Group', group: true, admin: true, botAdmin: true }, async (ctx) => {
  if (!ctx.text) return ctx.reply('Usage: .setname New Name');
  await ctx.sock.groupUpdateSubject(ctx.from, ctx.text);
  await ctx.reply('✅ Group name changed.');
});
add({ names: ['setdesc'], cat: 'Group', group: true, admin: true, botAdmin: true }, async (ctx) => {
  if (!ctx.text) return ctx.reply('Usage: .setdesc New description');
  await ctx.sock.groupUpdateDescription(ctx.from, ctx.text);
  await ctx.reply('✅ Group description updated.');
});

// ---------- SECURITY ----------
add({ names: ['antilink'], cat: 'Security', group: true, admin: true }, async (ctx) => {
  const v = (ctx.args[0] || '').toLowerCase();
  if (!['off', 'warn', 'delete'].includes(v)) return ctx.reply('Usage: .antilink off|warn|delete');
  const g = await getGroup(ctx.from);
  g.antilink = v;
  await saveGroup(g);
  await ctx.reply(`🔗 Antilink: *${v}*\n(Bot must be admin.)`);
});

for (const [name, label] of [['antisticker', 'Anti-sticker'], ['antispam', 'Anti-spam'], ['antibot', 'Anti-bot']]) {
  add({ names: [name], cat: 'Security', group: true, admin: true }, async (ctx) => {
    const v = onoff((ctx.args[0] || '').toLowerCase());
    if (v === null) return ctx.reply(`Usage: .${name} on|off`);
    const g = await getGroup(ctx.from);
    g[name] = v;
    await saveGroup(g);
    await ctx.reply(`🛡️ ${label}: *${v ? 'ON' : 'OFF'}*\n(Bot must be admin.)`);
  });
}

add({ names: ['warn'], cat: 'Security', group: true, admin: true }, async (ctx) => {
  const t = getTargets(ctx);
  if (!t.length) return ctx.reply('Usage: .warn @user reason');
  const g = await getGroup(ctx.from);
  const reason = ctx.args.filter((a) => !a.startsWith('@') && !/^\d{8,}$/.test(a)).join(' ') || 'Manual warning';
  await addWarn(ctx, g, t[0], reason);
});

add({ names: ['warnings'], cat: 'Security', group: true }, async (ctx) => {
  const t = getTargets(ctx)[0] || ctx.sender;
  const g = await getGroup(ctx.from);
  await ctx.sock.sendMessage(ctx.from, { text: `⚠️ @${num(t)} has ${g.warns[num(t)] || 0}/3 warnings`, mentions: [t] }, { quoted: ctx.m });
});

add({ names: ['unwarn'], cat: 'Security', group: true, admin: true }, async (ctx) => {
  const t = getTargets(ctx)[0];
  if (!t) return ctx.reply('Usage: .unwarn @user');
  const g = await getGroup(ctx.from);
  g.warns[num(t)] = Math.max((g.warns[num(t)] || 0) - 1, 0);
  await saveGroup(g);
  await ctx.reply(`✅ Warning removed. Now ${g.warns[num(t)]}/3`);
});

// ---------- SETTINGS ----------
for (const [name, label] of [['welcome', 'Welcome'], ['goodbye', 'Goodbye']]) {
  add({ names: [name], cat: 'Settings', group: true, admin: true }, async (ctx) => {
    const v = onoff((ctx.args[0] || '').toLowerCase());
    if (v === null) return ctx.reply(`Usage: .${name} on|off`);
    const g = await getGroup(ctx.from);
    g[name] = v;
    await saveGroup(g);
    await ctx.reply(`${label} messages: *${v ? 'ON' : 'OFF'}*`);
  });
  add({ names: ['set' + name], cat: 'Settings', group: true, admin: true }, async (ctx) => {
    if (!ctx.text) return ctx.reply(`Usage: .set${name} Hello @user, welcome to {group}!\nPlaceholders: @user {group} {desc}`);
    const g = await getGroup(ctx.from);
    g[name + 'Msg'] = ctx.text;
    await saveGroup(g);
    await ctx.reply(`✅ ${label} message updated.`);
  });
}

add({ names: ['mode'], cat: 'Settings', owner: true }, async (ctx) => {
  const v = (ctx.args[0] || '').toLowerCase();
  if (!['public', 'private'].includes(v)) return ctx.reply('Usage: .mode public|private');
  ctx.settings.mode = v;
  await saveSettings();
  await ctx.reply(`🌐 Mode: *${v}*`);
});

add({ names: ['prefix'], cat: 'Settings', owner: true }, async (ctx) => {
  const v = ctx.args[0];
  if (!v || v.length > 3) return ctx.reply('Usage: .prefix !   (max 3 characters)');
  ctx.settings.prefix = v;
  await saveSettings();
  await ctx.reply(`⚡ Prefix changed to *${v}*`);
});

const userList = (name, field, addIt, done) =>
  add({ names: [name], cat: 'Settings', owner: true }, async (ctx) => {
    const t = getTargets(ctx);
    if (!t.length) return ctx.reply(`Usage: .${name} @user (or reply / number)`);
    const set = new Set(ctx.settings[field]);
    for (const j of t) addIt ? set.add(num(j)) : set.delete(num(j));
    ctx.settings[field] = [...set];
    await saveSettings();
    await ctx.reply(done);
  });
userList('sudo', 'sudo', true, '✅ Added to sudo users.');
userList('delsudo', 'sudo', false, '✅ Removed from sudo users.');
userList('ban', 'banned', true, '🚫 User banned from using the bot.');
userList('unban', 'banned', false, '✅ User unbanned.');

add({ names: ['listsudo'], cat: 'Settings', owner: true }, (ctx) =>
  ctx.reply(ctx.settings.sudo.length ? '👑 *Sudo users*\n' + ctx.settings.sudo.map((n) => `• ${n}`).join('\n') : 'No sudo users.'));

for (const [name, label] of [['anticall', 'Anti-call'], ['antidelete', 'Anti-delete']]) {
  add({ names: [name], cat: 'Settings', owner: true }, async (ctx) => {
    const v = onoff((ctx.args[0] || '').toLowerCase());
    if (v === null) return ctx.reply(`Usage: .${name} on|off`);
    ctx.settings[name] = v;
    await saveSettings();
    await ctx.reply(`${label}: *${v ? 'ON' : 'OFF'}*`);
  });
}

add({ names: ['settings'], cat: 'Settings', owner: true }, (ctx) => {
  const s = ctx.settings;
  return ctx.reply(`⚙️ *Settings*\nMode: ${s.mode}\nPrefix: ${s.prefix}\nAnti-call: ${s.anticall ? 'ON' : 'OFF'}\nAnti-delete: ${s.antidelete ? 'ON' : 'OFF'}\nSudo users: ${s.sudo.length}\nBanned: ${s.banned.length}`);
});

add({ names: ['broadcast', 'bc'], cat: 'Settings', owner: true }, async (ctx) => {
  if (!ctx.text) return ctx.reply('Usage: .broadcast your message');
  const groups = Object.keys(await ctx.sock.groupFetchAllParticipating());
  await ctx.reply(`📡 Sending to ${groups.length} groups...`);
  for (const id of groups) {
    try { await ctx.sock.sendMessage(id, { text: `📢 *Broadcast*\n\n${ctx.text}` }); } catch {}
    await sleep(2500); // slow on purpose to reduce ban risk
  }
  await ctx.reply('✅ Broadcast finished.');
});

// ---------- NEW: media / group / owner extras ----------
async function getMediaAny(ctx) {
  const kinds = ['imageMessage', 'videoMessage', 'audioMessage', 'stickerMessage'];
  let msg = null;
  if (kinds.some((k) => ctx.content[k])) msg = ctx.m;
  else if (ctx.contextInfo?.stanzaId) {
    msg = msgStore.get(ctx.contextInfo.stanzaId) || statusStore.get(ctx.contextInfo.stanzaId) || null;
    if (!msg && ctx.contextInfo.quotedMessage) {
      msg = {
        key: { remoteJid: ctx.from, id: ctx.contextInfo.stanzaId, participant: ctx.contextInfo.participant, fromMe: false },
        message: ctx.contextInfo.quotedMessage,
      };
    }
  }
  if (!msg?.message) return null;
  const c = normalizeMessageContent(msg.message);
  const kind = kinds.find((k) => c?.[k]);
  if (!kind) return null;
  const buffer = await downloadMediaMessage(msg, 'buffer', {}, { logger, reuploadRequest: ctx.sock.updateMediaMessage });
  return { buffer, kind, content: c[kind] };
}

add({ names: ['vv', 'reveal', 'save'], cat: 'Media', owner: true }, async (ctx) => {
  const r = await getMediaAny(ctx);
  if (!r) return ctx.reply('Reply to a view-once photo/video/voice note (or a status) with .vv\n(Works only if I received it while online.)');
  const q = { quoted: ctx.m };
  const cap = r.content.caption || '';
  if (r.kind === 'imageMessage') await ctx.sock.sendMessage(ctx.from, { image: r.buffer, caption: cap }, q);
  else if (r.kind === 'videoMessage') await ctx.sock.sendMessage(ctx.from, { video: r.buffer, caption: cap }, q);
  else if (r.kind === 'audioMessage') await ctx.sock.sendMessage(ctx.from, { audio: r.buffer, mimetype: r.content.mimetype || 'audio/mpeg', ptt: !!r.content.ptt }, q);
  else await ctx.sock.sendMessage(ctx.from, { sticker: r.buffer }, q);
});

add({ names: ['getpp', 'pp'], cat: 'Media' }, async (ctx) => {
  const jid = ctx.args[0] === 'group' && ctx.isGroup ? ctx.from : getTargets(ctx)[0] || (ctx.isGroup ? ctx.sender : ctx.from);
  try {
    const url = await ctx.sock.profilePictureUrl(jid, 'image');
    const isGroupJid = jid.endsWith('@g.us');
    await ctx.sock.sendMessage(
      ctx.from,
      { image: { url }, caption: `🖼️ Profile picture of ${isGroupJid ? 'this group' : '@' + num(jid)}`, mentions: isGroupJid ? [] : [jid] },
      { quoted: ctx.m }
    );
  } catch {
    await ctx.reply('Could not get the profile picture. The person has no photo or has hidden it.');
  }
});

add({ names: ['setpp'], cat: 'Media', owner: true }, async (ctx) => {
  const buf = await getMedia(ctx, ['imageMessage']);
  if (!buf) return ctx.reply('Send or reply to an *image* with .setpp');
  await ctx.sock.updateProfilePicture(jidNormalizedUser(ctx.sock.user.id), buf);
  await ctx.reply('✅ Profile picture updated.');
});

add({ names: ['statusview'], cat: 'Settings', owner: true }, async (ctx) => {
  const v = onoff((ctx.args[0] || '').toLowerCase());
  if (v === null) return ctx.reply('Usage: .statusview on|off');
  ctx.settings.statusview = v;
  await saveSettings();
  await ctx.reply(`👀 Auto status view: *${v ? 'ON' : 'OFF'}*\n(Statuses will be marked as seen automatically.)`);
});

add({ names: ['leave', 'exit'], cat: 'Group', group: true, owner: true }, async (ctx) => {
  await ctx.reply('👋 Goodbye everyone!');
  await sleep(1000);
  await ctx.sock.groupLeave(ctx.from);
});

add({ names: ['del', 'delete'], cat: 'Group' }, async (ctx) => {
  const ci = ctx.contextInfo;
  if (!ci?.stanzaId) return ctx.reply('Reply to the message you want to delete with .del');
  const me = [ctx.sock.user?.id, ctx.sock.user?.lid].filter(Boolean).map((j) => num(j));
  const target = ci.participant || ctx.from;
  const isMine = me.includes(num(target));
  if (ctx.isGroup) {
    const info = await adminInfo(ctx);
    if (!info.isAdmin && !ctx.isOwner) return ctx.reply('⛔ Only group admins can delete messages.');
    if (!isMine && !info.isBotAdmin) return ctx.reply("⚠️ Make me an admin first to delete other people's messages.");
  } else if (!ctx.isOwner) {
    return ctx.reply('⛔ Owner only in private chats.');
  } else if (!isMine) {
    return ctx.reply('❌ In private chats I can only delete my own messages.');
  }
  await ctx.sock.sendMessage(ctx.from, {
    delete: { remoteJid: ctx.from, fromMe: isMine, id: ci.stanzaId, participant: ctx.isGroup && !isMine ? target : undefined },
  });
  await ctx.sock.sendMessage(ctx.from, { delete: ctx.m.key }).catch(() => {});
});

add({ names: ['gstatus', 'groupstatus'], cat: 'Group', group: true, admin: true }, async (ctx) => {
  if (!('groupStatusMessageV2' in waProto.Message.prototype)) {
    return ctx.reply('❌ Group status is not supported by the current WhatsApp library version.');
  }
  const r = await getMediaAny(ctx);
  const caption = ctx.text;
  let payload;
  if (r?.kind === 'imageMessage') payload = { image: r.buffer, caption };
  else if (r?.kind === 'videoMessage') payload = { video: r.buffer, caption };
  else if (r?.kind === 'audioMessage') payload = { audio: r.buffer, mimetype: r.content.mimetype || 'audio/mpeg' };
  else if (caption) payload = { text: caption };
  else return ctx.reply('Usage: reply to an image/video with .gstatus caption\nor: .gstatus your text');
  const inner = await generateWAMessageContent(payload, { upload: ctx.sock.waUploadToServer });
  await ctx.sock.relayMessage(ctx.from, { groupStatusMessageV2: { message: inner } }, { messageId: generateMessageID() });
  await ctx.reply('✅ Group status posted.');
});

add({ names: ['resetlink', 'revoke'], cat: 'Group', group: true, admin: true, botAdmin: true }, async (ctx) => {
  await ctx.sock.groupRevokeInvite(ctx.from);
  const code = await ctx.sock.groupInviteCode(ctx.from);
  await ctx.reply(`🔄 Invite link reset.\nNew link: https://chat.whatsapp.com/${code}`);
});

for (const [name, action, done] of [['block', 'block', '⛔ User blocked.'], ['unblock', 'unblock', '✅ User unblocked.']]) {
  add({ names: [name], cat: 'Settings', owner: true }, async (ctx) => {
    const t = getTargets(ctx)[0] || (!ctx.isGroup ? ctx.from : null);
    if (!t) return ctx.reply(`Usage: .${name} @user (or reply / number)`);
    if (num(t) === cfg.ownerNumber) return ctx.reply('❌ You cannot do that to the owner number.');
    await ctx.sock.updateBlockStatus(t, action);
    await ctx.reply(done);
  });
}

add({ names: ['restart'], cat: 'Settings', owner: true }, async (ctx) => {
  if (curSlot() !== 's1') return ctx.reply('⛔ Only the main bot owner can restart the server.');
  await ctx.reply('♻️ Restarting... back in about 30 seconds.');
  setTimeout(() => process.exit(0), 1500);
});

// ---------- GAMES ----------
const RPS = { rock: '🪨', paper: '📄', scissors: '✂️' };
add({ names: ['rps'], cat: 'Games' }, (ctx) => {
  const alias = { r: 'rock', p: 'paper', s: 'scissors' };
  let me = (ctx.args[0] || '').toLowerCase();
  me = alias[me] || me;
  if (!RPS[me]) return ctx.reply('Usage: .rps rock|paper|scissors');
  const bot = pick(Object.keys(RPS));
  const beats = { rock: 'scissors', paper: 'rock', scissors: 'paper' };
  const res = me === bot ? '🤝 It is a draw!' : beats[me] === bot ? '🎉 You win!' : '😎 I win!';
  return ctx.reply(`You: ${RPS[me]}  vs  Me: ${RPS[bot]}\n${res}`);
});

add({ names: ['flip', 'coin'], cat: 'Games' }, (ctx) => ctx.reply(`🪙 ${pick(['Heads', 'Tails'])}!`));

const EIGHT = ['Yes, definitely.', 'It is certain.', 'Most likely.', 'Ask again later.', 'Cannot predict now.', 'Do not count on it.', 'My sources say no.', 'Very doubtful.', 'Signs point to yes.', 'Without a doubt.'];
add({ names: ['8ball'], cat: 'Games' }, (ctx) => {
  if (!ctx.text) return ctx.reply('Usage: .8ball will I be rich?');
  return ctx.reply(`🎱 ${pick(EIGHT)}`);
});

add({ names: ['slot'], cat: 'Games' }, (ctx) => {
  const sym = ['🍒', '🍋', '🍇', '🍉', '⭐', '💎'];
  const r = [pick(sym), pick(sym), pick(sym)];
  const win = r[0] === r[1] && r[1] === r[2];
  const two = !win && (r[0] === r[1] || r[1] === r[2] || r[0] === r[2]);
  return ctx.reply(`🎰 [ ${r.join(' | ')} ]\n${win ? '💰 JACKPOT!' : two ? '✨ So close! Two match.' : '😅 Try again!'}`);
});

const TRUTHS = [
  'What is the most embarrassing thing you have done in public?',
  'What was your biggest fear as a child?',
  'Who was your first crush?',
  'What is a secret talent you have?',
  'What is the last lie you told?',
  'What is the worst gift you ever received?',
  'What is the silliest thing you are afraid of?',
  'If you could swap lives with someone in this chat for a day, who would it be?',
];
const DARES = [
  'Send a voice note singing your favourite song.',
  'Change your status to a funny sentence for one hour.',
  'Send your best funny face right now.',
  'Speak only in emojis for the next 5 minutes.',
  'Send a voice note imitating an animal.',
  'Say something nice about every person in this chat.',
  'Tell us your most useless talent and show it.',
  'Write a short poem about the last person who spoke.',
];
add({ names: ['truth'], cat: 'Games' }, (ctx) => ctx.reply(`🤔 *TRUTH*\n${pick(TRUTHS)}`));
add({ names: ['dare'], cat: 'Games' }, (ctx) => ctx.reply(`😈 *DARE*\n${pick(DARES)}`));

// ---------- LEVELS / XP ----------
const xpCool = new Map();
const levelOf = (xp) => Math.floor(Math.sqrt(xp / 40));

async function giveXp(ctx) {
  if (!ctx.isGroup || ctx.m.key.fromMe) return;
  if ((await getGroup(ctx.from)).leveling === false) return;
  const k = num(ctx.sender);
  const now = Date.now();
  if (now - (xpCool.get(k) || 0) < 30000) return;
  xpCool.set(k, now);
  const gain = 5 + Math.floor(Math.random() * 6);
  const r = await col('users').findOneAndUpdate({ _id: k }, { $inc: { xp: gain }, $set: { jid: ctx.sender } }, { upsert: true, returnDocument: 'after' });
  const doc = r && r.value !== undefined ? r.value : r;
  if (doc && typeof doc.xp === 'number' && levelOf(doc.xp) > levelOf(doc.xp - gain)) {
    await ctx.sock.sendMessage(ctx.from, { text: `🎉 @${k} reached *level ${levelOf(doc.xp)}*! Keep chatting 🔥`, mentions: [ctx.sender] });
  }
}

add({ names: ['rank', 'level', 'xp'], cat: 'Level' }, async (ctx) => {
  if (await levelingOff(ctx)) return ctx.reply('🏆 Leveling is turned off in this group.');
  const t = getTargets(ctx)[0] || ctx.sender;
  const k = num(t);
  const u = await col('users').findOne({ _id: k });
  const xp = u?.xp || 0;
  const lvl = levelOf(xp);
  const cur = lvl * lvl * 40;
  const next = (lvl + 1) * (lvl + 1) * 40;
  const filled = Math.max(0, Math.min(10, Math.round(((xp - cur) / (next - cur)) * 10)));
  const pos = (await col('users').countDocuments({ xp: { $gt: xp } })) + 1;
  await ctx.sock.sendMessage(ctx.from, {
    text: `🏆 *Rank card*\n👤 @${k}\n⭐ Level: *${lvl}*\n✨ XP: ${xp} / ${next}\n[${'█'.repeat(filled)}${'░'.repeat(10 - filled)}]\n🥇 Position: #${pos}`,
    mentions: [t],
  }, { quoted: ctx.m });
});

add({ names: ['leaderboard', 'lb', 'top'], cat: 'Level' }, async (ctx) => {
  if (await levelingOff(ctx)) return ctx.reply('🏆 Leveling is turned off in this group.');
  const top = await col('users').find({ xp: { $gt: 0 } }).sort({ xp: -1 }).limit(10).toArray();
  if (!top.length) return ctx.reply('No ranking yet. Chat in groups to earn XP!');
  const medals = ['🥇', '🥈', '🥉'];
  const lines = top.map((u, i) => `${medals[i] || (i + 1) + '.'} @${u._id} · Lv ${levelOf(u.xp)} · ${u.xp} XP`);
  await ctx.sock.sendMessage(ctx.from, {
    text: `🏆 *LEADERBOARD*\n\n${lines.join('\n')}`,
    mentions: top.map((u) => u.jid || `${u._id}@s.whatsapp.net`),
  }, { quoted: ctx.m });
});

add({ names: ['daily'], cat: 'Level' }, async (ctx) => {
  if (await levelingOff(ctx)) return ctx.reply('🏆 Leveling is turned off in this group.');
  const k = num(ctx.sender);
  const u = await col('users').findOne({ _id: k });
  const last = u?.lastDaily || 0;
  const wait = 20 * 36e5 - (Date.now() - last);
  if (wait > 0) return ctx.reply(`⏳ Come back in ${Math.floor(wait / 36e5)}h ${Math.floor((wait % 36e5) / 6e4)}m for your next daily reward.`);
  const streak = Date.now() - last < 48 * 36e5 ? (u?.streak || 0) + 1 : 1;
  const reward = 100 + Math.min(streak, 7) * 20;
  await col('users').updateOne({ _id: k }, { $inc: { xp: reward }, $set: { lastDaily: Date.now(), streak, jid: ctx.sender } }, { upsert: true });
  await ctx.reply(`🎁 *Daily reward!*\n+${reward} XP\n🔥 Streak: ${streak} day(s)`);
});

async function levelingOff(ctx) {
  return ctx.isGroup && (await getGroup(ctx.from)).leveling === false;
}

add({ names: ['leveling'], cat: 'Level', group: true, admin: true }, async (ctx) => {
  const v = onoff((ctx.args[0] || '').toLowerCase());
  if (v === null) return ctx.reply('Usage: .leveling on|off');
  const g = await getGroup(ctx.from);
  g.leveling = v;
  await saveGroup(g);
  await ctx.reply(v ? '🏆 Leveling is now *ON* in this group. Members earn XP by chatting.' : '🏆 Leveling is now *OFF* in this group. No XP, level-ups, rank or daily rewards here.');
});

// ---------- MORE TOOLS ----------
add({ names: ['define', 'dict'], cat: 'Tools' }, async (ctx) => {
  const w = ctx.args[0];
  if (!w) return ctx.reply('Usage: .define serendipity');
  try {
    const { data } = await axios.get(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(w)}`, { timeout: 15000 });
    const e = data[0];
    const lines = (e.meanings || []).slice(0, 3).map((m) => `• _${m.partOfSpeech}_: ${m.definitions[0].definition}`);
    await ctx.reply(`📖 *${e.word}* ${e.phonetic || ''}\n\n${lines.join('\n')}`);
  } catch { await ctx.reply('Could not find that word.'); }
});

add({ names: ['wiki'], cat: 'Tools' }, async (ctx) => {
  let lang = 'en';
  let q = ctx.text;
  if (/^[a-z]{2}$/.test(ctx.args[0] || '') && ctx.args.length > 1) { lang = ctx.args[0]; q = ctx.args.slice(1).join(' '); }
  if (!q) return ctx.reply('Usage: .wiki Mount Kilimanjaro\n(or .wiki sw Kilimanjaro)');
  try {
    const { data } = await axios.get(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(q.replace(/ /g, '_'))}`, { timeout: 15000, headers: { 'User-Agent': 'LuqmanXMD/1.0' } });
    const ex = data.extract || '';
    if (!ex) throw new Error('none');
    await ctx.reply(`📚 *${data.title}*\n\n${ex.slice(0, 800)}${ex.length > 800 ? '...' : ''}`);
  } catch { await ctx.reply('Could not find an article for that.'); }
});

const COINS = { btc: 'bitcoin', eth: 'ethereum', bnb: 'binancecoin', sol: 'solana', xrp: 'ripple', doge: 'dogecoin', ada: 'cardano', ltc: 'litecoin', usdt: 'tether', trx: 'tron', ton: 'the-open-network' };
add({ names: ['crypto', 'price'], cat: 'Tools' }, async (ctx) => {
  const a = (ctx.args[0] || 'btc').toLowerCase();
  const id = COINS[a] || a;
  try {
    const { data } = await axios.get(`https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(id)}&vs_currencies=usd&include_24hr_change=true`, { timeout: 15000 });
    const d = data[id];
    if (!d) return ctx.reply('Unknown coin. Try: btc, eth, bnb, sol, xrp, doge, ada, ltc, usdt');
    const ch = d.usd_24h_change ?? 0;
    await ctx.reply(`💰 *${id}*\nPrice: $${d.usd.toLocaleString()}\n24h: ${ch >= 0 ? '📈 +' : '📉 '}${ch.toFixed(2)}%`);
  } catch { await ctx.reply('Price service unavailable. Try again later.'); }
});

const CITY_TZ = {
  'dar es salaam': 'Africa/Dar_es_Salaam', dar: 'Africa/Dar_es_Salaam', nairobi: 'Africa/Nairobi', kampala: 'Africa/Kampala', kigali: 'Africa/Kigali',
  lagos: 'Africa/Lagos', accra: 'Africa/Accra', cairo: 'Africa/Cairo', johannesburg: 'Africa/Johannesburg', london: 'Europe/London', paris: 'Europe/Paris',
  berlin: 'Europe/Berlin', istanbul: 'Europe/Istanbul', moscow: 'Europe/Moscow', dubai: 'Asia/Dubai', riyadh: 'Asia/Riyadh', mumbai: 'Asia/Kolkata',
  delhi: 'Asia/Kolkata', karachi: 'Asia/Karachi', beijing: 'Asia/Shanghai', singapore: 'Asia/Singapore', tokyo: 'Asia/Tokyo', sydney: 'Australia/Sydney',
  'new york': 'America/New_York', 'los angeles': 'America/Los_Angeles', toronto: 'America/Toronto', 'sao paulo': 'America/Sao_Paulo',
};
add({ names: ['time', 'worldtime'], cat: 'Tools' }, (ctx) => {
  const q = (ctx.text || 'dar es salaam').toLowerCase().trim();
  const tz = CITY_TZ[q] || (ctx.text.includes('/') ? ctx.text.trim() : null);
  if (!tz) return ctx.reply('Unknown city. Try: ' + Object.keys(CITY_TZ).slice(0, 12).join(', '));
  try {
    return ctx.reply(`🕐 *${ctx.text || 'Dar es Salaam'}*\n${new Date().toLocaleString('en-GB', { timeZone: tz, dateStyle: 'full', timeStyle: 'short' })}`);
  } catch { return ctx.reply('Invalid time zone.'); }
});

add({ names: ['password', 'genpass'], cat: 'Tools' }, (ctx) => {
  const len = Math.min(Math.max(parseInt(ctx.args[0]) || 14, 8), 64);
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%&*?';
  let out = '';
  for (let i = 0; i < len; i++) out += chars[crypto.randomInt(chars.length)];
  return ctx.reply(`🔐 *Password (${len})*\n${out}\n\n_Generate passwords in a private chat so nobody else sees them._`);
});

// ---------- GROUP EXTRAS ----------
add({ names: ['rules'], cat: 'Group', group: true }, async (ctx) => {
  const g = await getGroup(ctx.from);
  await ctx.reply(g.rules ? `📜 *Group rules*\n\n${g.rules}` : 'No rules set yet. Admins can set them with .setrules <text>');
});

add({ names: ['setrules'], cat: 'Group', group: true, admin: true }, async (ctx) => {
  if (!ctx.text) return ctx.reply('Usage: .setrules 1. Be kind 2. No spam');
  const g = await getGroup(ctx.from);
  g.rules = ctx.text;
  await saveGroup(g);
  await ctx.reply('✅ Group rules saved.');
});

const afkMap = new Map();
const afkLog = new Map(); // who contacted you while you were away
const afkReplied = new Map(); // private-chat auto-reply cooldown
// your own phone number and your LID are treated as the same person
const afkKey = (ctx, n) => (ctx.myNums.includes(n) ? ctx.myNums[0] : n);

function afkNote(key, ctx, kind) {
  const arr = afkLog.get(key) || [];
  arr.push({ who: num(ctx.sender), name: ctx.m.pushName || '', at: Date.now(), kind });
  if (arr.length > 200) arr.shift();
  afkLog.set(key, arr);
}
function afkReport(key, a) {
  const log = afkLog.get(key) || [];
  const dms = log.filter((x) => x.kind === 'dm').length;
  const men = log.filter((x) => x.kind === 'mention').length;
  const people = new Set(log.map((x) => x.who)).size;
  const last = log[log.length - 1];
  let t = `✦ *AFK REPORT*\n\nWelcome back!\nAway for: ${fmtTime((Date.now() - a.since) / 1000)}\n\nWhile you were away:\n• ${people} people contacted you\n• ${dms} private messages\n• ${men} group mentions`;
  if (last) t += `\n\nLast contact:\n${last.name || last.who} at ${new Date(last.at + cfg.utcOffset * 36e5).toISOString().slice(11, 16)}`;
  return t;
}
function afkBack(key) {
  const a = afkMap.get(key);
  if (!a) return null;
  const report = afkReport(key, a);
  afkMap.delete(key);
  afkLog.delete(key);
  return report;
}

add({ names: ['afk', 'unafk', 'back'], cat: 'Group' }, async (ctx) => {
  const k = afkKey(ctx, num(ctx.sender));
  const arg = (ctx.args[0] || '').toLowerCase();
  if (ctx.cmd === 'unafk' || ctx.cmd === 'back' || ['off', 'back', 'stop'].includes(arg)) {
    const report = afkBack(k);
    return ctx.reply(report || 'You are not AFK.');
  }
  afkMap.set(k, { reason: ctx.text || 'Away', since: Date.now() });
  afkLog.delete(k);
  await ctx.reply(`😴 You are now AFK: ${ctx.text || 'Away'}\nPeople who message you privately get one polite reply, and you get a report when you are back.\nTo come back, send any message in a group or use .back`);
});

async function afkCheck(ctx, text) {
  if (!afkMap.size) return;
  const k = afkKey(ctx, num(ctx.sender));
  const isAfkCmd = text.startsWith(ctx.prefix) && /^(afk|unafk|back)(\s|$)/i.test(text.slice(ctx.prefix.length));
  if (!ctx.isGroup) {
    // private chat: somebody wrote to you while you are away
    const me = ctx.myNums[0];
    const a = afkMap.get(me);
    if (ctx.isMe || !a) return;
    afkNote(me, ctx, 'dm');
    if (Date.now() - (afkReplied.get(ctx.from) || 0) > 30 * 6e4) {
      afkReplied.set(ctx.from, Date.now());
      await ctx.reply(`😴 I am away right now: ${a.reason}\nI will read your message when I am back.`);
    }
    return;
  }
  if (afkMap.has(k) && !isAfkCmd) {
    const report = afkBack(k);
    await ctx.sock.sendMessage(ctx.from, { text: `@${num(ctx.sender)}\n${report}`, mentions: [ctx.sender] }, { quoted: ctx.m });
  }
  const ci = ctx.contextInfo;
  const ids = new Set([...(ci?.mentionedJid || []), ci?.participant].filter(Boolean));
  for (const id of ids) {
    const key = afkKey(ctx, num(id));
    const a = afkMap.get(key);
    if (a && key !== k) {
      afkNote(key, ctx, 'mention');
      await ctx.sock.sendMessage(ctx.from, { text: `😴 @${num(id)} is AFK: ${a.reason}\n(for ${fmtTime((Date.now() - a.since) / 1000)})`, mentions: [id] }, { quoted: ctx.m });
    }
  }
}

add({ names: ['antibadword'], cat: 'Security', group: true, admin: true }, async (ctx) => {
  const v = onoff((ctx.args[0] || '').toLowerCase());
  if (v === null) return ctx.reply('Usage: .antibadword on|off\nAdd words with .addbad <word>');
  const g = await getGroup(ctx.from);
  g.antibadword = v;
  await saveGroup(g);
  await ctx.reply(`🤬 Bad-word filter: *${v ? 'ON' : 'OFF'}*\n(Bot must be admin. Offenders get a warning.)`);
});

add({ names: ['addbad'], cat: 'Security', group: true, admin: true }, async (ctx) => {
  const w = ctx.text.toLowerCase().trim();
  if (!w) return ctx.reply('Usage: .addbad <word or phrase>');
  const g = await getGroup(ctx.from);
  g.badwords = [...new Set([...(g.badwords || []), w])];
  await saveGroup(g);
  await ctx.reply(`✅ Added. The filter has ${g.badwords.length} word(s).`);
});

add({ names: ['delbad'], cat: 'Security', group: true, admin: true }, async (ctx) => {
  const w = ctx.text.toLowerCase().trim();
  if (!w) return ctx.reply('Usage: .delbad <word or phrase>');
  const g = await getGroup(ctx.from);
  g.badwords = (g.badwords || []).filter((x) => x !== w);
  await saveGroup(g);
  await ctx.reply('✅ Removed.');
});

add({ names: ['badwords'], cat: 'Security', group: true, admin: true }, async (ctx) => {
  const g = await getGroup(ctx.from);
  await ctx.reply((g.badwords || []).length ? '📋 *Filtered words*\n' + g.badwords.map((w) => `• ${w}`).join('\n') : 'No filtered words yet. Add with .addbad <word>');
});

// ---------- dispatcher ----------
const EMOJI = {
  kick: '🦶', add: '➕', promote: '⬆️', demote: '⬇️', mute: '🔇', unmute: '🔊', ban: '🚫', unban: '✅',
  warn: '⚠️', unwarn: '🕊️', warnings: '📋', tagall: '📢', hidetag: '👻', admins: '👮', ginfo: 'ℹ️', linkgc: '🔗',
  setname: '✏️', setdesc: '📝', antilink: '🔗', antisticker: '🚷', antispam: '🛑', antibot: '🤖',
  welcome: '👋', goodbye: '👋', setwelcome: '✏️', setgoodbye: '✏️', mode: '🌐', prefix: '⚡',
  sudo: '👑', delsudo: '👑', listsudo: '👑', anticall: '📵', antidelete: '🗑️', broadcast: '📡', settings: '⚙️',
  menu: '📜', alive: '💚', ping: '🏓', owner: '👑', runtime: '⏱️', id: '🆔',
  ai: '🧠', translate: '🌍', summarize: '📄', calc: '🧮', echo: '🔁', weather: '🌤️', currency: '💱', qr: '🔳',
  sticker: '🎨', toimg: '🖼️', tts: '🗣️', remind: '⏰', note: '📝', notes: '📒', delnote: '🗑️', todo: '📋',
  joke: '😂', quote: '💬', roll: '🎲', poll: '📊', trivia: '🧠',
  vv: '👁️', getpp: '🖼️', statusview: '👀', leave: '🚪', gstatus: '📲', del: '🗑️',
  resetlink: '🔄', block: '⛔', unblock: '✅', setpp: '🖼️', restart: '♻️',
  aitest: '🔧', aiprovider: '🔀', autoai: '🤖', sendlater: '📨', setlogchat: '📋', vision: '🔍', persona: '🎭', aiclear: '🧹', rps: '✊', flip: '🪙', '8ball': '🎱', slot: '🎰', truth: '🤔', dare: '😈',
  leveling: '🏆', rank: '🏆', leaderboard: '🥇', daily: '🎁', define: '📖', wiki: '📚', crypto: '💰', time: '🕐', password: '🔐',
  rules: '📜', setrules: '📜', afk: '😴', antibadword: '🤬', addbad: '➕', delbad: '➖', badwords: '📋', setmenuimg: '🖼️',
};
const FAIL_RE = /^(Usage|Invalid|Unknown|Could not|Send or reply|Reply to|Max |Animated|Wait|⏳|❌|⛔|⚠️ Make|👥 This)/;

async function runCommand(ctx) {
  const react = (e) => ctx.sock.sendMessage(ctx.from, { react: { text: e, key: ctx.m.key } }).catch(() => {});
  const c = map.get(ctx.cmd);
  if (!c) {
    await react('❓');
    if (!ctx.isGroup) await ctx.reply(`❓ Unknown command *${ctx.prefix}${ctx.cmd}*\nType ${ctx.prefix}menu to see all commands.`);
    return;
  }
  // react immediately with the command emoji
  await react(EMOJI[c.names[0]] || '✅');
  // any reply that is an error/usage message switches the reaction to ❌
  const origReply = ctx.reply;
  ctx.reply = (t, extra) => {
    if (typeof t === 'string' && FAIL_RE.test(t)) react('❌');
    return origReply(t, extra);
  };

  if (c.owner && !ctx.isOwner) { await react('⛔'); return origReply('⛔ Owner only command. You are not allowed to use it.'); }
  if (c.group && !ctx.isGroup) { await react('❌'); return origReply('👥 This command works in groups only.'); }
  if (c.admin || c.botAdmin) {
    let info;
    try { info = await adminInfo(ctx); } catch (e) { await react('❌'); return origReply('❌ Could not read group info: ' + (e.message || 'unknown error')); }
    if (c.admin && !info.isAdmin && !ctx.isOwner) { await react('⛔'); return origReply('⛔ Only group admins can use this command.'); }
    if (c.botAdmin && !info.isBotAdmin) { await react('⚠️'); return origReply('⚠️ Make me an admin in this group first, then try again.'); }
  }
  try {
    await c.run(ctx);
  } catch (e) {
    console.error(`Command ${ctx.cmd} failed:`, e);
    await react('❌');
    await origReply(`❌ *${ctx.prefix}${ctx.cmd}* failed: ${e.message || 'unknown error'}\nCheck the format or my permissions and try again.`).catch(() => {});
  }
}

// ===================== BOT CORE =====================
const msgStore = new Map(); // antidelete cache (last 500 messages)
const statusStore = new Map(); // recent statuses (for .vv / .save)
const sentIds = new Set(); // ids of messages the bot itself sent
const spam = new Map();
const LINK_RE = /(https?:\/\/|www\.)\S+|chat\.whatsapp\.com\/\S+/i;
// ===================== SESSIONS (one WhatsApp session per slot) =====================
const MAX_SLOTS = Math.max(1, Math.min(8, parseInt(process.env.MAX_SLOTS) || 4));
const OWNER_USERNAME = process.env.OWNER_USERNAME || 'luqman';
const slotIds = () => Array.from({ length: MAX_SLOTS }, (_, i) => 's' + (i + 1));
const sessions = new Map(); // slotId -> { sock, status, stopped, retry, pairNumber, onCode }
let web = { publicPair: false, secret: '', adminPassword: '' };
let waVer = { v: undefined, at: 0 };

async function getSlot(id) {
  return (await col('slots').findOne({ _id: id })) || { _id: id, n: '', status: 'empty', owner: null, reason: '' };
}
const setSlot = (id, patch) => col('slots').updateOne({ _id: id }, { $set: patch }, { upsert: true });
const emptySlot = (id) => setSlot(id, { status: 'empty', n: '', owner: null, reason: '' });

async function isRegistered(id) {
  try {
    const d = await col(authName(id)).findOne({ _id: 'creds' });
    return !!(d && JSON.parse(d.v, BufferJSON.reviver).registered);
  } catch { return false; }
}

async function latestWaVersion() {
  if (waVer.v && Date.now() - waVer.at < 6 * 36e5) return waVer.v;
  try { const { version } = await fetchLatestBaileysVersion(); waVer = { v: version, at: Date.now() }; } catch {}
  return waVer.v;
}

async function startSession(id, opts = {}) {
  const old = sessions.get(id);
  if (old && !old.stopped && old.status !== 'replaced') return old;
  const rec = { sock: null, status: 'connecting', stopped: false, retry: 0, pairNumber: opts.pairNumber || null, onCode: opts.onCode || null, codeAsked: false };
  sessions.set(id, rec);
  await connectSocket(id, rec);
  return rec;
}

async function connectSocket(id, rec) {
  if (rec.stopped) return;
  const { state, saveCreds } = await useMongoAuthState(id);
  const sock = makeWASocket({
    version: await latestWaVersion(),
    logger,
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
    browser: Browsers.ubuntu('Chrome'),
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });
  rec.sock = sock;
  const origSend = sock.sendMessage.bind(sock);
  sock.sendMessage = async (...args) => {
    const r = await origSend(...args);
    if (r?.key?.id) {
      sentIds.add(r.key.id);
      if (sentIds.size > 3000) sentIds.delete(sentIds.values().next().value);
    }
    return r;
  };
  sock.ev.on('creds.update', saveCreds);
  const inSlot = (fn) => (...a) => als.run({ slot: id }, () => fn(...a));

  // ----- pairing code (asked from the website) -----
  if (!sock.authState.creds.registered && rec.pairNumber && !rec.codeAsked) {
    rec.codeAsked = true;
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(rec.pairNumber);
        rec.status = 'pairing';
        await setSlot(id, { status: 'pairing', n: rec.pairNumber });
        if (rec.onCode) rec.onCode(null, code);
      } catch (e) {
        if (rec.onCode) rec.onCode(e);
      }
    }, 3500);
  }

  // ----- connection -----
  sock.ev.on('connection.update', inSlot(async ({ connection, lastDisconnect }) => {
    if (rec.sock !== sock || rec.stopped) return;
    if (connection === 'open') {
      rec.status = 'online';
      rec.retry = 0;
      clearTimeout(rec.expireTimer);
      const n = num(sock.user?.id);
      await setSlot(id, { status: 'online', n, reason: '' });
      console.log(`[${id}] connected as ${n}`);
      return;
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      console.log(`[${id}] closed, code:`, code);
      if (code === DisconnectReason.connectionReplaced) {
        rec.status = 'replaced';
        await setSlot(id, { status: 'replaced', reason: 'Another device or server took over this session.' });
        return;
      }
      if (code === DisconnectReason.loggedOut || code === DisconnectReason.forbidden) {
        rec.status = 'dead';
        rec.stopped = true;
        await clearAuth(id);
        await setSlot(id, { status: 'dead', reason: code === DisconnectReason.loggedOut ? 'Logged out from the phone.' : 'The account was restricted by WhatsApp.' });
        return;
      }
      rec.status = 'connecting';
      rec.retry++;
      setTimeout(() => connectSocket(id, rec).catch((e) => console.error(`[${id}] reconnect failed`, e.message)), Math.min(3000 * rec.retry, 30000));
    }
  }));

  // ----- anticall -----
  sock.ev.on('call', inSlot(async (calls) => {
    const settings = await getSettings();
    if (!settings.anticall) return;
    for (const c of calls) {
      if (c.status !== 'offer') continue;
      try {
        await sock.rejectCall(c.id, c.from);
        await sock.sendMessage(c.from, { text: `📵 Calls are not allowed. Please send a message instead.` });
      } catch {}
    }
  }));

  // ----- welcome / goodbye -----
  sock.ev.on('group-participants.update', inSlot(async ({ id: gid, participants, action }) => {
    try {
      const g = await getGroup(gid);
      if (!((action === 'add' && g.welcome) || (action === 'remove' && g.goodbye))) return;
      const meta = await sock.groupMetadata(gid);
      for (const p of participants) {
        const jid = typeof p === 'string' ? p : p.id;
        const tpl = action === 'add' ? g.welcomeMsg : g.goodbyeMsg;
        const text = tpl.replace(/@user/g, '@' + num(jid)).replace(/{group}/g, meta.subject).replace(/{desc}/g, meta.desc || '');
        let sent = false;
        try {
          const url = await sock.profilePictureUrl(jid, 'image');
          await sock.sendMessage(gid, { image: { url }, caption: text, mentions: [jid] });
          sent = true;
        } catch {}
        if (!sent) await sock.sendMessage(gid, { text, mentions: [jid] });
      }
    } catch (e) { console.error('welcome error', e.message); }
  }));

  // ----- messages -----
  sock.ev.on('messages.upsert', inSlot(async ({ messages, type }) => {
    for (const m of messages) {
      // messages you send from your own phone arrive as 'append', so accept them if they are fresh
      if (type !== 'notify') {
        const t = m.messageTimestamp;
        const ts = t && typeof t === 'object' ? (t.toNumber ? t.toNumber() : Number(t.low)) : Number(t);
        if (!ts || Date.now() / 1000 - ts > 30) continue;
      }
      try { await handle(sock, m); } catch (e) { console.error(`[${id}] handle error`, e); }
    }
  }));
}

async function stopSession(id, { wipe = false, logout = false } = {}) {
  const rec = sessions.get(id);
  if (rec) {
    rec.stopped = true;
    clearTimeout(rec.expireTimer);
    if (logout && rec.sock && rec.status === 'online') { try { await rec.sock.logout(); } catch {} }
    try { rec.sock?.end(undefined); } catch {}
    sessions.delete(id);
  }
  if (wipe) await clearAuth(id);
}

async function abortPair(id) {
  const rec = sessions.get(id);
  if (rec && rec.status === 'online') return;
  await stopSession(id, { wipe: true });
  await emptySlot(id);
}

async function pairSlot(id, number) {
  await stopSession(id, { wipe: true });
  return new Promise((resolve, reject) => {
    const to = setTimeout(() => { abortPair(id).catch(() => {}); reject(new Error('timeout')); }, 30000);
    startSession(id, {
      pairNumber: number,
      onCode: (err, code) => {
        clearTimeout(to);
        if (err) { abortPair(id).catch(() => {}); return reject(err); }
        const rec = sessions.get(id);
        if (rec) rec.expireTimer = setTimeout(() => abortPair(id).catch(() => {}), 4 * 6e4);
        resolve(code);
      },
    }).catch((e) => { clearTimeout(to); reject(e); });
  });
}

async function restartSlot(id) {
  await stopSession(id);
  if (await isRegistered(id)) {
    await setSlot(id, { status: 'connecting', reason: '' });
    await startSession(id);
    return true;
  }
  return false;
}

// reminders: each bot sends its own reminders; if that bot is offline they wait
function startReminders() {
  setInterval(async () => {
    try {
      const due = await col('reminders').find({ at: { $lte: Date.now() } }).toArray();
      for (const r of due) {
        const rec = sessions.get(r.slot || 's1');
        if (!rec || rec.status !== 'online') continue;
        await col('reminders').deleteOne({ _id: r._id });
        await rec.sock.sendMessage(r.jid, { text: r.plain ? r.text : `⏰ *Reminder*\n${r.text}`, mentions: r.user ? [r.user] : [] }).catch(() => {});
      }
    } catch {}
  }, 20000);
}

// ===================== WEBSITE + API =====================
let WEB_SECRET = '';
const b64 = (b) => Buffer.from(b).toString('base64url');
const sign = (p) => crypto.createHmac('sha256', WEB_SECRET).update(p).digest('base64url');
const makeToken = (u) => { const p = b64(JSON.stringify({ username: u.username, role: u.role, e: Date.now() + 30 * 864e5 })); return p + '.' + sign(p); };
function readToken(t) {
  if (!t || !WEB_SECRET) return null;
  const [p, s] = String(t).split('.');
  if (!p || !s) return null;
  const good = sign(p);
  if (s.length !== good.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(good))) return null;
  try {
    const d = JSON.parse(Buffer.from(p, 'base64url').toString());
    return d.e > Date.now() ? { username: d.username, role: d.role } : null;
  } catch { return null; }
}
const hmac = (s) => crypto.createHmac('sha256', 'cmp').update(String(s)).digest();
const safeEq = (a, b) => crypto.timingSafeEqual(hmac(a), hmac(b));
const hashPw = (pw) => { const salt = crypto.randomBytes(16); return salt.toString('hex') + ':' + crypto.scryptSync(pw, salt, 32).toString('hex'); };
function checkPw(pw, stored) {
  const [s, h] = String(stored).split(':');
  if (!s || !h) return false;
  const x = crypto.scryptSync(pw, Buffer.from(s, 'hex'), 32), y = Buffer.from(h, 'hex');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
const hits = new Map();
const limited = (key, max, windowMs) => {
  const now = Date.now();
  const a = (hits.get(key) || []).filter((t) => now - t < windowMs);
  a.push(now);
  hits.set(key, a);
  return a.length > max;
};
setInterval(() => { for (const [k, a] of hits) if (!a.some((t) => Date.now() - t < 36e5)) hits.delete(k); }, 36e5).unref();

async function loadWebConfig() {
  let c = await col('config').findOne({ _id: 'web' });
  if (!c) {
    c = { _id: 'web', secret: crypto.randomBytes(32).toString('hex'), adminPassword: crypto.randomBytes(9).toString('base64url'), publicPair: false };
    await col('config').insertOne(c);
    console.log(`\n===== WEBSITE OWNER LOGIN =====\n username: ${OWNER_USERNAME}\n password: ${c.adminPassword}\n (set ADMIN_PASSWORD in the host environment to choose your own)\n===============================\n`);
  }
  web = c;
  WEB_SECRET = process.env.SESSION_SECRET || c.secret;
}
const adminPassword = () => process.env.ADMIN_PASSWORD || web.adminPassword;

async function slotView(id, viewer) {
  const d = await getSlot(id);
  const status = sessions.get(id)?.status || d.status;
  const mine = !!viewer && (viewer.role === 'owner' || d.owner === viewer.username);
  const n = d.n || '';
  return { id, status, mine, number: mine ? n : n ? n.slice(0, 3) + '••••' + n.slice(-2) : '', reason: mine ? d.reason || '' : '', owner: viewer?.role === 'owner' ? d.owner || null : undefined };
}
const canTouch = async (req, id) => req.user.role === 'owner' || (await getSlot(id)).owner === req.user.username;
const pubSettings = (s) => ({ mode: s.mode, prefix: s.prefix, anticall: !!s.anticall, antidelete: !!s.antidelete, statusview: !!s.statusview });

function startServer() {
  const app = express();
  const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
  const requireAuth = (req, res, next) => (req.user ? next() : res.status(401).json({ error: 'Please log in first.' }));
  const requireOwner = (req, res, next) => (req.user && req.user.role === 'owner' ? next() : res.status(403).json({ error: 'Owner only.' }));
  const setCookie = (req, res, u) => res.cookie('lmc', makeToken(u), { httpOnly: true, sameSite: 'lax', secure: !!req.secure, maxAge: 30 * 864e5, path: '/' });

  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '20kb' }));
  app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin' });
    if (req.method !== 'GET' && req.headers.origin) {
      let ok = false;
      try { ok = new URL(req.headers.origin).host === req.headers.host; } catch {}
      if (!ok) return res.status(403).json({ error: 'Forbidden' });
    }
    const raw = (req.headers.cookie || '').split(';').map((s) => s.trim()).find((s) => s.startsWith('lmc='));
    let tok = null;
    try { tok = raw ? decodeURIComponent(raw.slice(4)) : null; } catch {}
    req.user = readToken(tok);
    next();
  });

  app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
  app.get('/health', (req, res) => res.json({ ok: true }));
  app.use('/api', (req, res, next) => (db && WEB_SECRET ? next() : res.status(503).json({ error: 'Starting up, try again in a moment.' })));

  app.post('/api/register', ah(async (req, res) => {
    if (limited('reg:' + req.ip, 5, 36e5)) return res.status(429).json({ error: 'Too many attempts. Try again later.' });
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    if (!/^[A-Za-z0-9_.]{3,20}$/.test(username)) return res.status(400).json({ error: 'Username must be 3-20 letters, numbers, _ or .' });
    if (password.length < 6 || password.length > 100) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    const key = username.toLowerCase();
    if (key === OWNER_USERNAME.toLowerCase()) return res.status(400).json({ error: 'That username is reserved.' });
    if (await col('users').findOne({ _id: key })) return res.status(409).json({ error: 'That username is already taken.' });
    await col('users').insertOne({ _id: key, username, hash: hashPw(password), role: 'user', createdAt: Date.now() });
    setCookie(req, res, { username, role: 'user' });
    res.json({ ok: true, user: { username, role: 'user' } });
  }));

  app.post('/api/login', ah(async (req, res) => {
    if (limited('log:' + req.ip, 10, 15 * 6e4)) return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    if (username.toLowerCase() === OWNER_USERNAME.toLowerCase()) {
      if (!safeEq(password, adminPassword())) return res.status(401).json({ error: 'Wrong username or password.' });
      setCookie(req, res, { username: OWNER_USERNAME, role: 'owner' });
      return res.json({ ok: true, user: { username: OWNER_USERNAME, role: 'owner' } });
    }
    const u = await col('users').findOne({ _id: username.toLowerCase() });
    if (!u || !checkPw(password, u.hash)) return res.status(401).json({ error: 'Wrong username or password.' });
    setCookie(req, res, { username: u.username, role: 'user' });
    res.json({ ok: true, user: { username: u.username, role: 'user' } });
  }));

  app.post('/api/logout', (req, res) => { res.clearCookie('lmc', { path: '/' }); res.json({ ok: true }); });
  app.get('/api/me', (req, res) => res.json({ user: req.user }));

  app.get('/api/stats', ah(async (req, res) => {
    const slots = await Promise.all(slotIds().map(async (id) => ({ id, status: sessions.get(id)?.status || (await getSlot(id)).status })));
    res.json({ slots, online: slots.filter((s) => s.status === 'online').length, total: slots.length, commands: list.length, uptime: Math.floor(process.uptime()) });
  }));

  app.get('/api/commands', (req, res) => {
    const cats = {};
    for (const c of list) (cats[c.cat] ||= []).push(c.names[0]);
    res.json({ groups: MENU_ORDER.filter((k) => cats[k]).map((k) => ({ name: k, icon: MENU_META[k][0], desc: MENU_META[k][1], cmds: cats[k] })) });
  });

  app.get('/api/comments', ah(async (req, res) => {
    const rows = await col('comments').find({}).sort({ at: -1 }).limit(50).toArray();
    res.json({ comments: rows.map((c) => ({ id: c._id, user: c.user, msg: c.msg, at: c.at })) });
  }));
  app.post('/api/comments', requireAuth, ah(async (req, res) => {
    const msg = String(req.body.message || '').trim();
    if (!msg || msg.length > 500) return res.status(400).json({ error: 'Write a message of up to 500 characters.' });
    if (limited('cm:' + req.user.username, 5, 10 * 6e4)) return res.status(429).json({ error: 'Slow down a little.' });
    await col('comments').insertOne({ _id: crypto.randomUUID(), user: req.user.username, msg, at: Date.now() });
    res.json({ ok: true });
  }));
  app.delete('/api/comments/:id', requireOwner, ah(async (req, res) => {
    await col('comments').deleteOne({ _id: req.params.id });
    res.json({ ok: true });
  }));

  app.get('/api/slots', requireAuth, ah(async (req, res) => {
    res.json({ slots: await Promise.all(slotIds().map((id) => slotView(id, req.user))) });
  }));

  app.post('/api/slots/pair', requireAuth, ah(async (req, res) => {
    const u = req.user, isOwner = u.role === 'owner';
    if (!isOwner && !web.publicPair) return res.status(403).json({ error: 'Pairing is closed for now. Ask the owner.' });
    if (limited('pair:' + req.ip, 4, 36e5) || limited('pairu:' + u.username, 4, 36e5)) return res.status(429).json({ error: 'Too many pairing attempts. Try again later.' });
    const number = String(req.body.number || '').replace(/\D/g, '');
    if (number.length < 9 || number.length > 15) return res.status(400).json({ error: 'Enter a valid number with country code, for example 255678716839.' });
    const all = await Promise.all(slotIds().map(getSlot));
    const st = (s) => sessions.get(s._id)?.status || s.status;
    if (!isOwner && all.some((s) => s.owner === u.username && st(s) !== 'empty')) return res.status(400).json({ error: 'You already have a bot. Remove it first.' });
    if (all.some((s) => s.n === number && ['online', 'connecting', 'pairing'].includes(st(s)))) return res.status(409).json({ error: 'That number is already linked.' });
    const wanted = isOwner && req.body.slot ? all.find((s) => s._id === req.body.slot) : null;
    const slot = wanted && st(wanted) === 'empty' ? wanted : all.find((s) => st(s) === 'empty');
    if (!slot) return res.status(409).json({ error: 'All slots are full. Remove a bot first.' });
    await setSlot(slot._id, { status: 'pairing', n: number, owner: u.username, reason: '' });
    try {
      const code = await pairSlot(slot._id, number);
      res.json({ ok: true, slot: slot._id, code: (code.match(/.{1,4}/g) || [code]).join('-') });
    } catch (e) {
      console.error('pair failed', e.message);
      await emptySlot(slot._id);
      res.status(500).json({ error: 'Could not get a pairing code. Check the number and try again.' });
    }
  }));

  const slotParam = ah(async (req, res, next) => {
    if (!slotIds().includes(req.params.id)) return res.status(404).json({ error: 'No such slot.' });
    if (!(await canTouch(req, req.params.id))) return res.status(403).json({ error: 'This slot is not yours.' });
    next();
  });
  app.post('/api/slots/:id/restart', requireAuth, slotParam, ah(async (req, res) => {
    const ok = await restartSlot(req.params.id);
    res.json({ ok, message: ok ? 'Restarting' : 'This slot has no linked session. Pair it first.' });
  }));
  app.post('/api/slots/:id/remove', requireAuth, slotParam, ah(async (req, res) => {
    await stopSession(req.params.id, { wipe: true, logout: true });
    await emptySlot(req.params.id);
    res.json({ ok: true });
  }));
  app.get('/api/slots/:id/settings', requireAuth, slotParam, ah(async (req, res) => {
    res.json(pubSettings(await getSettings(req.params.id)));
  }));
  app.put('/api/slots/:id/settings', requireAuth, slotParam, ah(async (req, res) => {
    const s = await getSettings(req.params.id);
    const b = req.body || {};
    if (b.mode !== undefined) {
      if (!['public', 'private'].includes(b.mode)) return res.status(400).json({ error: 'Mode must be public or private.' });
      s.mode = b.mode;
    }
    if (b.prefix !== undefined) {
      const p = String(b.prefix);
      if (p.length < 1 || p.length > 3 || /\s/.test(p)) return res.status(400).json({ error: 'Prefix must be 1-3 characters, no spaces.' });
      s.prefix = p;
    }
    for (const k of ['anticall', 'antidelete', 'statusview']) if (b[k] !== undefined) s[k] = !!b[k];
    await saveSettings(s);
    res.json(pubSettings(s));
  }));

  app.get('/api/admin', requireOwner, ah(async (req, res) => {
    const s1 = await getSettings('s1');
    res.json({ publicPair: !!web.publicPair, aiProvider: s1.aiProvider || 'xkiro', users: await col('users').countDocuments() });
  }));
  app.put('/api/admin', requireOwner, ah(async (req, res) => {
    const b = req.body || {};
    if (b.publicPair !== undefined) {
      web.publicPair = !!b.publicPair;
      await col('config').updateOne({ _id: 'web' }, { $set: { publicPair: web.publicPair } });
    }
    if (b.aiProvider !== undefined) {
      if (!['xkiro', 'gemini', 'openai'].includes(b.aiProvider)) return res.status(400).json({ error: 'Unknown provider.' });
      const s1 = await getSettings('s1');
      s1.aiProvider = b.aiProvider;
      await saveSettings(s1);
      aiDown.clear();
    }
    res.json({ ok: true });
  }));

  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));
  app.use((err, req, res, next) => {
    if (err && err.status && err.status < 500) return res.status(err.status).json({ error: 'Bad request.' });
    console.error('server error', err);
    res.status(500).json({ error: 'Server error.' });
  });
  app.listen(process.env.PORT || 3000, '0.0.0.0', () => console.log('Web server started'));
  return app;
}

// ===================== TELEGRAM (optional) =====================
function startTelegram() {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return console.log('Telegram bot is off (set TELEGRAM_BOT_TOKEN to turn it on).');
  const owners = String(process.env.TELEGRAM_OWNER_ID || '').split(',').map((s) => s.trim()).filter(Boolean);
  const api = (method, body) => axios.post(`https://api.telegram.org/bot${token}/${method}`, body, { timeout: 40000 }).then((r) => r.data);
  async function onMessage(m) {
    if (!m || !m.text) return;
    const id = String(m.chat.id);
    const isOwner = owners.includes(id);
    const reply = (text) => api('sendMessage', { chat_id: m.chat.id, text }).catch(() => {});
    const [cmd, ...rest] = m.text.trim().split(/\s+/);
    const c = cmd.split('@')[0].toLowerCase();
    if (c === '/start' || c === '/id') return reply(`👋 ${cfg.botName}\nYour Telegram ID: ${id}\n${isOwner ? 'You are the owner.' : 'To control the bot, set TELEGRAM_OWNER_ID to this number.'}`);
    if (!isOwner) return reply('⛔ Owner only.');
    if (c === '/status') {
      const rows = await Promise.all(slotIds().map(async (sid) => { const d = await getSlot(sid); const s = sessions.get(sid)?.status || d.status; return `${s === 'online' ? '🟢' : s === 'dead' ? '🔴' : '⚪'} ${sid} ${d.n || '-'} (${s})`; }));
      return reply(`📊 ${cfg.botName}\nUptime: ${fmtTime(process.uptime())}\n\n${rows.join('\n')}`);
    }
    if (c === '/restart') {
      const sid = 's' + (parseInt(rest[0]) || 1);
      if (!slotIds().includes(sid)) return reply('Usage: /restart 1');
      return reply((await restartSlot(sid)) ? `♻️ ${sid} is restarting.` : `${sid} has no linked session.`);
    }
    if (c === '/ai') {
      if (!rest.length) return reply('Usage: /ai your question');
      try { return reply(cleanAi(await aiGenerate({ contents: [{ role: 'user', parts: [{ text: rest.join(' ') }] }], system: aiSystem() }))); } catch (e) { return reply(aiErrorText(e)); }
    }
    return reply('Commands: /status, /restart 1, /ai your question');
  }
  (async function loop() {
    let offset = 0;
    for (;;) {
      try {
        const { result } = await api('getUpdates', { offset, timeout: 25, allowed_updates: ['message'] });
        for (const u of result) { offset = u.update_id + 1; await onMessage(u.message).catch((e) => console.error('telegram', e.message)); }
      } catch (e) {
        if (e.response?.status === 409) console.error('Telegram: this token is used by another running bot. Stop the other one or use a new token.');
        await sleep(e.response?.status === 409 ? 30000 : 5000);
      }
    }
  })();
  console.log('Telegram bot is on.');
}

// ===================== BOOT =====================
process.on('SIGTERM', () => {
  console.log('Shutting down...');
  for (const rec of sessions.values()) { rec.stopped = true; try { rec.sock?.end(undefined); } catch {} }
  setTimeout(() => process.exit(0), 700);
});
process.on('unhandledRejection', (e) => console.error('unhandledRejection', e));
process.on('uncaughtException', (e) => console.error('uncaughtException', e));

async function boot() {
  startServer();
  await dbConnect();
  await loadWebConfig();
  await getSettings('s1');
  for (const id of slotIds()) {
    if (await isRegistered(id)) {
      await setSlot(id, { status: 'connecting', ...(id === 's1' ? { owner: OWNER_USERNAME } : {}) });
      startSession(id).catch((e) => console.error(`[${id}] start failed`, e.message));
      await sleep(1500);
    } else if (['online', 'connecting', 'pairing'].includes((await getSlot(id)).status)) {
      await emptySlot(id);
    }
  }
  startReminders();
  startTelegram();
  console.log(`${cfg.botName} is ready with ${MAX_SLOTS} slots.`);
}

async function handle(sock, m) {
  if (!m.message) return;
  if (m.key.fromMe && sentIds.has(m.key.id)) return;
  const settings = await getSettings();
  if (m.key.remoteJid === 'status@broadcast') {
    statusStore.set(m.key.id, m);
    if (statusStore.size > 300) statusStore.delete(statusStore.keys().next().value);
    if (settings.statusview && !m.key.fromMe) {
      try { await sock.readMessages([m.key]); } catch {}
    }
    return;
  }
  const content = normalizeMessageContent(m.message);
  if (!content) return;

  // antidelete
  const pm = content.protocolMessage;
  if (pm) {
    if (pm.type === 0 && settings.antidelete) {
      const orig = msgStore.get(pm.key?.id);
      if (orig && !orig.key.fromMe) {
        const who = orig.key.participant || orig.key.remoteJid;
        try {
          const logTo = settings.logChat || jidNormalizedUser(sock.user.id);
          await sock.sendMessage(logTo, {
            text: `🗑️ *Deleted message detected*\nFrom: @${num(who)}\nChat: ${orig.key.remoteJid}`,
            mentions: [who],
          });
          await sock.sendMessage(logTo, { forward: orig });
        } catch {}
      }
    }
    return;
  }

  msgStore.set(m.key.id, m);
  if (msgStore.size > 500) msgStore.delete(msgStore.keys().next().value);

  const from = m.key.remoteJid;
  const isGroup = from.endsWith('@g.us');
  const sender = jidNormalizedUser(m.key.fromMe ? sock.user.id : m.key.participant || from);
  const mtype = getContentType(content);
  const text =
    content.conversation || content.extendedTextMessage?.text || content.imageMessage?.caption || content.videoMessage?.caption || '';
  const contextInfo = typeof content[mtype] === 'object' ? content[mtype]?.contextInfo : undefined;

  // owner detection: phone number, own LID, or sudo (groups may use LID instead of phone numbers)
  const myNums = [...(curSlot() === 's1' ? [cfg.ownerNumber] : []), ...[sock.user?.id, sock.user?.lid].filter(Boolean).map((j) => num(j))];
  const isMe = !!m.key.fromMe || myNums.includes(num(sender));
  let isOwner = !!m.key.fromMe || myNums.includes(num(sender)) || settings.sudo.includes(num(sender));
  if (!isOwner && isGroup && text.startsWith(settings.prefix)) {
    try {
      const meta = await sock.groupMetadata(from);
      const ids = (p) => [p.id, p.lid, p.phoneNumber, p.jid].filter(Boolean).map((x) => num(x));
      const mine = meta.participants.find((p) => ids(p).includes(num(sock.user.id)));
      if (mine && ids(mine).includes(num(sender))) isOwner = true;
    } catch {}
  }
  if (!isOwner && settings.banned.includes(num(sender))) return;

  const reply = (t, extra = {}) => sock.sendMessage(from, { text: t, ...extra }, { quoted: m });
  const ctx = { sock, m, from, sender, isGroup, isOwner, isMe, myNums, content, contextInfo, settings, prefix: settings.prefix, reply, text: '', args: [], cmd: '' };

  if (isGroup && !m.key.fromMe && (await protect(ctx, mtype, text))) return;
  await afkCheck(ctx, text).catch(() => {});
  if (isGroup) giveXp(ctx).catch(() => {});

  const prefix = settings.prefix;
  if (!text.startsWith(prefix)) {
    if (!m.key.fromMe) await autoAi(ctx, text).catch((e) => console.error('autoai', e.message));
    return;
  }
  console.log('Command received:', text.slice(0, 60), '| from:', num(sender), '| group:', isGroup);
  if (settings.mode === 'private' && !isOwner) return;

  const body = text.slice(prefix.length).trim();
  if (!body) return;
  const [cmd, ...args] = body.split(/\s+/);
  ctx.cmd = cmd.toLowerCase();
  ctx.args = args;
  ctx.text = body.slice(cmd.length).trim();
  await runCommand(ctx);
}

// group protections; returns true if message was removed
async function protect(ctx, mtype, text) {
  const { sock, m, from, sender, isOwner } = ctx;
  if (isOwner) return false;
  const g = await getGroup(from);
  if (g.antilink === 'off' && !g.antisticker && !g.antispam && !g.antibot && !g.antibadword) return false;

  const info = await adminInfo(ctx);
  if (!info.isBotAdmin || info.isAdmin) return false;
  const del = () => sock.sendMessage(from, { delete: m.key }).catch(() => {});

  if (g.antilink !== 'off' && LINK_RE.test(text)) {
    await del();
    if (g.antilink === 'warn') await addWarn(ctx, g, sender, 'Sending links');
    return true;
  }
  if (g.antisticker && mtype === 'stickerMessage') {
    await del();
    return true;
  }
  if (g.antibadword && (g.badwords || []).length) {
    const low = ` ${text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ')} `;
    if (g.badwords.some((w) => low.includes(` ${w} `))) {
      await del();
      await addWarn(ctx, g, sender, 'Bad language');
      return true;
    }
  }
  if (g.antibot && /^BAE5/.test(m.key.id || '') && (m.key.id || '').length === 16) {
    await del();
    try { await sock.groupParticipantsUpdate(from, [sender], 'remove'); } catch {}
    return true;
  }
  if (g.antispam) {
    const k = from + sender;
    const now = Date.now();
    const arr = (spam.get(k) || []).filter((t) => now - t < 8000);
    arr.push(now);
    spam.set(k, arr);
    if (arr.length >= 7) {
      spam.delete(k);
      await del();
      await addWarn(ctx, g, sender, 'Spamming');
      return true;
    }
  }
  return false;
}

boot().catch((e) => { console.error('Boot failed:', e); process.exit(1); });
