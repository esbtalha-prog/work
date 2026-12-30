// Tuff Decor QR bridge — holds the WhatsApp linked-device session
// (like WhatsApp Web) on an always-on host, so the inbox itself shows
// the QR, Talha scans it once with the phone, and from then on chats
// and messages run inside the inbox — WhatsApp Web never opens.
// Forwards customer + own-phone messages, history chats after pairing,
// reactions and ticks into the inbox, and sends inbox replies from
// the real WhatsApp account.
import http from 'node:http';
import fs from 'node:fs';
import baileys, { useMultiFileAuthState, DisconnectReason, downloadMediaMessage, fetchLatestBaileysVersion } from '@whiskeysockets/baileys';
const makeWASocket = baileys.default ?? baileys;
import QRCode from 'qrcode';
import pino from 'pino';

const PORT = Number(process.env.PORT || 3000);
const SECRET = String(process.env.BRIDGE_SECRET || '').trim();
const INBOX_URL = String(process.env.INBOX_URL || '').trim().replace(/\/+$/, '');
const INBOX_KIND = String(process.env.INBOX_KIND || 'netlify').trim(); // netlify | space
const AUTH_DIR = process.env.AUTH_DIR || './auth';

if (!SECRET) { console.error('BRIDGE_SECRET env is required'); process.exit(1); }
if (!INBOX_URL) { console.error('INBOX_URL env is required'); process.exit(1); }

let sock = null;
let connected = false;
let phone = null;
let qrDataUrl = null;
let reconnectTimer = null;
const photoCache = new Map(); // jid -> { url, at } const recentReactions = new Map(); async function forwardReaction(payload, collect) { const emoji = payload.emoji || ''; const key = [payload.targetId || '', emoji, payload.fromMe ? '1' : '0'].join('|'); const now = Date.now(); if (!emoji) { for (const k of [...recentReactions.keys()]) if (k.startsWith((payload.targetId || '') + '|')) recentReactions.delete(k); } else { const last = recentReactions.get(key) || 0; if (now - last < 4000) return; recentReactions.set(key, now); if (recentReactions.size > 500) recentReactions.clear(); } if (collect) { collect.push(payload); return; } await forwardToInbox(payload); }

async function forwardToInbox(payload) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      let url = INBOX_URL;
      let body;
      if (INBOX_KIND === 'space') {
        body = { action: 'ingestBridgeMessage', args: Object.assign({ secret: SECRET }, payload) };
      } else {
        url = INBOX_URL + (INBOX_URL.includes('?') ? '&' : '?') + 'op=ingestBridge';
        body = Object.assign({ secret: SECRET }, payload);
      }
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (res.ok) return;
      console.error('Inbox forward failed', res.status, await res.text().catch(() => ''));
    } catch (e) {
      console.error('Inbox forward error', (e && e.message) || e);
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

async function profilePhoto(jid) {
  const cached = photoCache.get(jid);
  if (cached && Date.now() - cached.at < 6 * 3600 * 1000) return cached.url;
  let url = null;
  try { url = await sock.profilePictureUrl(jid, 'image'); } catch { url = null; }
  photoCache.set(jid, { url, at: Date.now() });
  return url;
}

// The customer's phone jid, resolving WhatsApp's newer @lid ids via
// the alternate jid Baileys provides. Groups/status/newsletters skip.
function phoneJid(key) {
  const jid = (key && key.remoteJid) || '';
  if (jid.endsWith('@s.whatsapp.net')) return jid;
  const alt = (key && key.remoteJidAlt) || '';
  if (alt.endsWith('@s.whatsapp.net')) return alt;
  return null;
}

function unwrap(m) {
  if (!m) return {};
  if (m.ephemeralMessage && m.ephemeralMessage.message) return unwrap(m.ephemeralMessage.message);
  if (m.viewOnceMessage && m.viewOnceMessage.message) return unwrap(m.viewOnceMessage.message);
  if (m.viewOnceMessageV2 && m.viewOnceMessageV2.message) return unwrap(m.viewOnceMessageV2.message);
  if (m.documentWithCaptionMessage && m.documentWithCaptionMessage.message) return unwrap(m.documentWithCaptionMessage.message);
  return m;
}

function contextInfo(m) {
  const inner = m.extendedTextMessage || m.imageMessage || m.videoMessage || m.audioMessage || m.documentMessage || {};
  return inner.contextInfo || {};
}

async function extract(msg, download) {
  const m = unwrap(msg.message || {});
  if (m.conversation) return { body: m.conversation };
  if (m.extendedTextMessage && m.extendedTextMessage.text) return { body: m.extendedTextMessage.text };
  if (m.imageMessage) {
    const out = { body: m.imageMessage.caption || '', mimeType: m.imageMessage.mimetype || 'image/jpeg' };
    if (download) {
      try {
        const buf = await downloadMediaMessage(msg, 'buffer', {});
        if (buf && buf.length < 3000000) out.imageBase64 = buf.toString('base64');
      } catch (e) { console.error('Image download failed', (e && e.message) || e); }
    }
    if (!out.imageBase64 && !out.body) out.body = '📷 ছবি পাঠিয়েছেন';
    return out;
  }
  if (m.audioMessage) {
    const out = { body: '', mimeType: m.audioMessage.mimetype || 'audio/ogg', audioDuration: m.audioMessage.seconds || null };
    if (download) {
      try {
        const buf = await downloadMediaMessage(msg, 'buffer', {});
        if (buf && buf.length < 3000000) out.audioBase64 = buf.toString('base64');
      } catch (e) { console.error('Voice download failed', (e && e.message) || e); }
    }
    if (!out.audioBase64) out.body = '🎤 Voice message (phone-এ শুনুন)';
    return out;
  }
  if (m.videoMessage) return { body: m.videoMessage.caption || '🎬 Video (phone-এ দেখুন)' };
  if (m.documentMessage) return { body: '📄 ' + (m.documentMessage.fileName || 'Document') };
  if (m.stickerMessage) return { body: 'Sticker পাঠিয়েছেন' };
  if (m.locationMessage) return { body: '📍 Location পাঠিয়েছেন' };
  if (m.contactMessage || m.contactsArrayMessage) return { body: '👤 Contact পাঠিয়েছেন' };
  if (m.pollCreationMessage) return { body: '📊 Poll: ' + (m.pollCreationMessage.name || '') };
  return null;
}

function timestampMs(msg) {
  const t = msg.messageTimestamp;
  const n = typeof t === 'number' ? t : (t && typeof t.toNumber === 'function' ? t.toNumber() : Number(t) || 0);
  return n > 0 ? n * 1000 : Date.now();
}

async function handleMessage(msg, opts) {
  const options = opts || {};
  const jid = phoneJid(msg.key);
  if (!jid && !unwrap(msg.message || {}).reactionMessage) return;
  const m = unwrap(msg.message || {});
  if (m.reactionMessage) { const targetKey = m.reactionMessage.key || {}; const rjid = phoneJid(msg.key) || phoneJid(targetKey); await forwardReaction({ kind: 'reaction', from: rjid ? rjid.split('@')[0] : '', targetId: targetKey.id || '', emoji: m.reactionMessage.text || '', fromMe: Boolean(msg.key && msg.key.fromMe), history: Boolean(options.history) }, options.collect); return; }
  if (m.protocolMessage) return;
  const content = await extract(msg, !options.history);
  if (!content) return;
  const from = jid.split('@')[0];
  const photoUrl = options.history ? null : await profilePhoto(jid);
  const quoted = contextInfo(m).stanzaId || undefined;
  const payload = {
    kind: 'message',
    from,
    name: options.chatName || msg.pushName || '',
    body: content.body || '',
    messageId: (msg.key && msg.key.id) || '',
    direction: msg.key && msg.key.fromMe ? 'out' : 'in',
    history: Boolean(options.history),
    unreadCount: options.unreadCount,
    timestamp: timestampMs(msg),
    replyToWamid: quoted,
    imageBase64: content.imageBase64 || undefined,
    audioBase64: content.audioBase64 || undefined,
    audioDuration: content.audioDuration || undefined,
    mimeType: content.mimeType || undefined,
    photoUrl: photoUrl || undefined,
  };
  if (options.collect) { options.collect.push(payload); return; }
  await forwardToInbox(payload);
}

// History goes in batches: one inbox save per batch instead of one
// whole-state save per message racing live customer messages. The
// Space inbox takes rows one by one (no whole-state race there).
async function forwardBatch(items) {
  if (!items.length) return;
  if (INBOX_KIND === 'space') {
    for (const item of items) await forwardToInbox(item);
    return;
  }
  for (let i = 0; i < items.length; i += 40) {
    await forwardToInbox({ kind: 'batch', items: items.slice(i, i + 40) });
  }
}

// After pairing, WhatsApp syncs recent chats — forward them so the
// inbox opens with the same chat preview WhatsApp Web would show.
async function handleHistory(event) {
  const chats = (event.chats || []).filter((c) => c.id && c.id.endsWith('@s.whatsapp.net'));
  const byJid = new Map();
  for (const msg of event.messages || []) {
    const jid = phoneJid(msg.key);
    if (!jid) continue;
    if (!byJid.has(jid)) byJid.set(jid, []);
    byJid.get(jid).push(msg);
  }
  chats.sort((a, b) => Number(b.conversationTimestamp || 0) - Number(a.conversationTimestamp || 0));
  const collected = [];
  let sent = 0;
  for (const chat of chats.slice(0, 80)) {
    const msgs = (byJid.get(chat.id) || []).sort((a, b) => timestampMs(a) - timestampMs(b)).slice(-30);
    for (const msg of msgs) {
      try {
        await handleMessage(msg, { history: true, chatName: chat.name || '', unreadCount: chat.unreadCount || 0, collect: collected });
        sent++;
      } catch (e) { console.error('History message failed', (e && e.message) || e); }
    }
    // Profile photo for the preview, once per chat.
    try {
      const photoUrl = await profilePhoto(chat.id);
      if (photoUrl) {
        const last = msgs[msgs.length - 1];
        collected.push({
          kind: 'message',
          from: chat.id.split('@')[0],
          name: chat.name || '',
          body: '',
          messageId: 'photo-' + chat.id,
          direction: 'in',
          history: true,
          unreadCount: chat.unreadCount || 0,
          timestamp: last ? timestampMs(last) : (Number(chat.conversationTimestamp || 0) * 1000 || Date.now()),
          photoUrl,
          photoOnly: true,
        });
      }
    } catch { /* photo is a bonus */ }
  }
  await forwardBatch(collected);
  if (sent) console.log('History synced to inbox:', sent, 'messages');
}

let connectGen = 0;
async function connect() {
  // Only the newest socket may live: logout/reconnect timers used to
  // race and leave two sessions fighting over the QR.
  const gen = ++connectGen;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  if (sock) {
    try { sock.ev.removeAllListeners(); } catch {}
    try { sock.end(undefined); } catch {}
    sock = null;
  }
  const auth = await useMultiFileAuthState(AUTH_DIR);
  let version;
  try { version = (await fetchLatestBaileysVersion()).version; } catch { version = undefined; }
  const s = makeWASocket({
    auth: auth.state,
    version,
    logger: pino({ level: 'silent' }),
    browser: ['Mac OS', 'Chrome', '14.4.1'],
    markOnlineOnConnect: false,
  });
  sock = s;
  s.ev.on('creds.update', auth.saveCreds);
  s.ev.on('connection.update', async (update) => {
    console.log('WA update', update.connection || '-', 'qr', !!update.qr, 'code', (update.lastDisconnect && update.lastDisconnect.error && update.lastDisconnect.error.output && update.lastDisconnect.error.output.statusCode) || '-'); if (gen !== connectGen) return;
    if (update.qr) {
      try { qrDataUrl = await QRCode.toDataURL(update.qr, { width: 360, margin: 1 }); } catch { qrDataUrl = null; }
      console.log('QR ready — inbox-এর Connect tab থেকে scan করুন');
    }
    if (update.connection === 'open') {
      connected = true;
      qrDataUrl = null;
      phone = s.user && s.user.id ? s.user.id.split(':')[0].split('@')[0] : null;
      console.log('WhatsApp QR connected:', phone);
    }
    if (update.connection === 'close') {
      connected = false;
      const code = update.lastDisconnect && update.lastDisconnect.error && update.lastDisconnect.error.output
        ? update.lastDisconnect.error.output.statusCode : null;
      if (code === DisconnectReason.loggedOut) {
        console.log('Logged out — auth cleared, নতুন QR আসবে');
        try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch {}
      }
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => { connect().catch((e) => console.error('Reconnect failed', (e && e.message) || e)); }, 3000);
    }
  });
  s.ev.on('messaging-history.set', (event) => {
    handleHistory(event).catch((e) => console.error('History sync failed', (e && e.message) || e));
  });
  s.ev.on('messages.upsert', async (event) => {
    const isNotify = event.type === 'notify';
    for (const msg of event.messages || []) {
      try { if (isNotify || unwrap(msg.message || {}).reactionMessage) await handleMessage(msg); } catch (e) { console.error('Message handle failed', (e && e.message) || e); }
    }
  });
  s.ev.on('messages.reaction', async (events) => {
    for (const item of events || []) {
      try {
        const jid = phoneJid(item.key);
        if (!jid) continue;
        await forwardToInbox({
          kind: 'reaction',
          from: jid.split('@')[0],
          targetId: (item.key && item.key.id) || '',
          emoji: (item.reaction && item.reaction.text) || '',
          fromMe: Boolean(item.reaction && item.reaction.key && item.reaction.key.fromMe),
        });
      } catch (e) { console.error('Reaction handle failed', (e && e.message) || e); }
    }
  });
  s.ev.on('messages.update', async (events) => {
    for (const item of events || []) {
      try {
        if (!item.key || !item.key.fromMe) continue;
        const status = item.update && item.update.status;
        if (!status) continue;
        const tick = status >= 4 ? 'read' : status === 3 ? 'delivered' : status === 2 ? 'sent' : null;
        if (!tick) continue;
        const jid = phoneJid(item.key);
        if (!jid) continue;
        await forwardToInbox({
          kind: 'tick',
          from: jid.split('@')[0],
          messageId: item.key.id || '',
          tick,
        });
      } catch (e) { console.error('Tick handle failed', (e && e.message) || e); }
    }
  });
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; if (data.length > 8000000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}

const server = http.createServer(async (req, res) => {
  const sendJson = (status, obj) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(connected ? 'Tuff Decor QR bridge: WhatsApp connected ' + (phone || '') : 'Tuff Decor QR bridge: inbox-এর Connect tab থেকে QR scan করুন');
    return;
  }
  if (req.headers['x-bridge-secret'] !== SECRET) return sendJson(401, { ok: false, error: 'Bridge secret মিলছে না' });
  if (req.method === 'GET' && url.pathname === '/status') {
    return sendJson(200, { ok: true, connected, phone, qrDataUrl });
  }
  if (req.method === 'POST' && url.pathname === '/logout') {
    try {
      if (sock) await sock.logout().catch(() => {});
    } catch { /* already out */ }
    connected = false;
    phone = null;
    try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch {}
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => { connect().catch((e) => console.error('Reconnect failed', (e && e.message) || e)); }, 1500);
    return sendJson(200, { ok: true });
  }
  if (req.method === 'POST' && url.pathname === '/react') {
    const body = await readBody(req);
    const to = String(body.to || '').replace(/[^0-9]/g, '');
    if (!to || !body.targetId) return sendJson(400, { ok: false, error: 'Customer number / message id নেই' });
    if (!connected || !sock) return sendJson(503, { ok: false, error: 'WhatsApp QR connect হয়নি — Connect tab থেকে scan করো' });
    try {
      const jid = to + '@s.whatsapp.net';
      await sock.sendMessage(jid, {
        react: {
          text: String(body.emoji || ''),
          key: { remoteJid: jid, id: String(body.targetId), fromMe: Boolean(body.fromMe) },
        },
      });
      return sendJson(200, { ok: true });
    } catch (e) {
      return sendJson(500, { ok: false, error: 'Reaction পাঠানো যায়নি: ' + ((e && e.message) || e) });
    }
  }
  if (req.method === 'POST' && url.pathname === '/send') {
    const body = await readBody(req);
    const to = String(body.to || '').replace(/[^0-9]/g, '');
    if (!to) return sendJson(400, { ok: false, error: 'Customer number নেই' });
    if (!connected || !sock) return sendJson(503, { ok: false, error: 'WhatsApp QR connect হয়নি — inbox-এর Connect tab থেকে QR scan করো' });
    try {
      const jid = to + '@s.whatsapp.net';
      let content;
      if (body.imageBase64) content = { image: Buffer.from(body.imageBase64, 'base64'), caption: body.caption || undefined };
      else if (body.audioBase64) content = { audio: Buffer.from(body.audioBase64, 'base64'), mimetype: body.mimeType || 'audio/ogg; codecs=opus', ptt: true };
      else content = { text: String(body.text || '') };
      const options = {};
      if (body.quotedId) {
        options.quoted = {
          key: { remoteJid: jid, id: String(body.quotedId), fromMe: Boolean(body.quotedFromMe) },
          message: { conversation: String(body.quotedText || '') },
        };
      }
      const result = await sock.sendMessage(jid, content, options);
      return sendJson(200, { ok: true, id: result && result.key ? result.key.id : null });
    } catch (e) {
      return sendJson(500, { ok: false, error: 'WhatsApp-এ পাঠানো যায়নি: ' + ((e && e.message) || e) });
    }
  }
  return sendJson(404, { ok: false, error: 'Not found' });
});

server.listen(PORT, () => console.log('QR bridge listening on port', PORT));
connect().catch((e) => { console.error('Connect failed', (e && e.message) || e); process.exit(1); });
