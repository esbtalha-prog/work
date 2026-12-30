// Tuff Decor QR bridge — holds the WhatsApp linked-device session
// (like WhatsApp Web) on an always-on host, so the inbox itself shows
// the QR, Talha scans it once with the phone, and from then on chats
// and messages run inside the inbox — WhatsApp Web never opens.
// Forwards customer + own-phone messages, history chats after pairing,
// reactions and ticks into the inbox, and sends inbox replies from
// the real WhatsApp account.
import http from 'node:http';
import fs from 'node:fs';
import baileys, { useMultiFileAuthState, DisconnectReason, downloadMediaMessage, fetchLatestBaileysVersion } from '@whiskeysockets/baileys'; const makeWASocket = baileys.default ?? baileys;
import QRCode from 'qrcode';
import pino from 'pino';

const PORT = Number(process.env.PORT || 3000);
const SECRET = String(process.env.BRIDGE_SECRET || '').trim();
const INBOX_URL = String(process.env.INBOX_URL || '').trim().replace(/\/+$/, '');
const INBOX_KIND = String(process.env.INBOX_KIND || 'netlify').trim(); // netlify | space
const AUTH_DIR = process.env.AUTH_DIR || './auth';

if (!SECRET) { console.error('BRIDGE_SECRET env is required'); process.exit(1); }
if (!INBOX_URL) { console.error('INBOX_URL env is required'); process.exit(1); }

// One bad event must never kill the bridge (a crash shows up in the
// inbox as QR bridge error 502 and looks like a disconnect).
process.on('unhandledRejection', (e) => console.error('Unhandled rejection (bridge stays up)', (e && e.message) || e));
process.on('uncaughtException', (e) => console.error('Uncaught exception (bridge stays up)', (e && e.message) || e));

let sock = null;
let connected = false;
let reconnectDelay = 3000;
let phone = null;
let qrDataUrl = null;
let reconnectTimer = null;
const photoCache = new Map(); // jid -> { url, at }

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
      if (res.ok) {
        // Call auto-reject: the inbox answers with the owner's option.
        try {
          const data = await res.json().catch(() => ({}));
          if (data && data.reject && payload.kind === 'call' && sock) {
            const fromJid = String(payload.from || '') + '@s.whatsapp.net';
            try { await sock.rejectCall(payload.callId, fromJid); } catch (e) { console.error('rejectCall failed', (e && e.message) || e); }
            if (data.rejectText) {
              try { await sock.sendMessage(fromJid, { text: String(data.rejectText) }); } catch {}
            }
          }
        } catch {}
        return;
      }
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
  if (m.locationMessage) {
    const loc = m.locationMessage;
    const lat = loc.degreesLatitude, lng = loc.degreesLongitude;
    const link = (lat != null && lng != null) ? ' https://www.google.com/maps?q=' + lat + ',' + lng : '';
    return { body: '📍 Location পাঠিয়েছেন' + (loc.name ? ' — ' + loc.name : '') + link };
  }
  if (m.contactMessage || m.contactsArrayMessage) return { body: '👤 Contact পাঠিয়েছেন' };
  if (m.pollCreationMessage) return { body: '📊 Poll: ' + (m.pollCreationMessage.name || '') };
  return null;
}

function timestampMs(msg) {
  const t = msg.messageTimestamp;
  const n = typeof t === 'number' ? t : (t && typeof t.toNumber === 'function' ? t.toNumber() : Number(t) || 0);
  return n > 0 ? n * 1000 : Date.now();
}

// A customer reaction can arrive twice (the message itself plus
// Baileys' messages.reaction event) — forward it once. Removing a
// reaction clears the guard so re-adding the same emoji still lands.
const recentReactions = new Map();
async function forwardReaction(payload, collect) {
  if (collect) { collect.push(payload); return; }
  const key = payload.targetId + '|' + payload.emoji + '|' + (payload.fromMe ? '1' : '0');
  const now = Date.now();
  if (now - (recentReactions.get(key) || 0) < 4000) return;
  if (!payload.emoji) {
    for (const k of Array.from(recentReactions.keys())) {
      if (k.startsWith(payload.targetId + '|')) recentReactions.delete(k);
    }
  }
  recentReactions.set(key, now);
  if (recentReactions.size > 500) recentReactions.clear();
  await forwardToInbox(payload);
}

async function handleMessage(msg, opts) {
  const options = opts || {};
  const m = unwrap(msg.message || {});
  if (m.reactionMessage) {
    // Forward the reaction from the message itself, not only from
    // Baileys' messages.reaction event: with WhatsApp's newer @lid
    // chats that event's target key often carries no phone jid, and
    // the customer's reaction silently never reached the inbox.
    // The inbox attaches by targetId, so even with no phone number
    // resolved the emoji still lands on the right message.
    const targetKey = m.reactionMessage.key || {};
    const jid = phoneJid(msg.key) || phoneJid(targetKey);
    await forwardReaction({
      kind: 'reaction',
      from: jid ? jid.split('@')[0] : '',
      targetId: targetKey.id || '',
      emoji: m.reactionMessage.text || '',
      fromMe: Boolean(msg.key && msg.key.fromMe),
      history: Boolean(options.history),
    }, options.collect);
    return;
  }
  const jid = phoneJid(msg.key);
  if (m.protocolMessage) {
    // Message edit / delete-for-everyone arrive as protocol messages.
    const proto = m.protocolMessage;
    const targetId = (proto.key && proto.key.id) || '';
    if (!targetId) return;
    const fromMe = Boolean(msg.key && msg.key.fromMe);
    const from = jid ? jid.split('@')[0] : '';
    if (proto.editedMessage) {
      const edited = unwrap(proto.editedMessage);
      const text = edited.conversation || (edited.extendedTextMessage && edited.extendedTextMessage.text) || '';
      if (!text) return;
      const payload = { kind: 'edit', from, targetId, body: text, fromMe, history: Boolean(options.history) };
      if (options.collect) { options.collect.push(payload); return; }
      await forwardToInbox(payload);
      return;
    }
    // type 0 = REVOKE (delete for everyone)
    if (proto.type === 0 || proto.type === 'REVOKE') {
      const payload = { kind: 'delete', from, targetId, fromMe, history: Boolean(options.history) };
      if (options.collect) { options.collect.push(payload); return; }
      await forwardToInbox(payload);
    }
    return;
  }
  if (!jid) return;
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
    // Keep the linked session alive: idle drops were forcing reconnect
    // churn (and looked like "disconnect হয়ে যায়").
    keepAliveIntervalMs: 25000,
    connectTimeoutMs: 60000,
    retryRequestDelayMs: 2000,
  });
  sock = s;
  s.ev.on('creds.update', () => {
    // Session files are what make QR scan one-time: always persist.
    Promise.resolve(auth.saveCreds()).catch((e) => console.error('saveCreds failed', (e && e.message) || e));
  });
  s.ev.on('connection.update', async (update) => {
    console.log('WA update', update.connection || '-', 'qr', !!update.qr, 'code', (update.lastDisconnect && update.lastDisconnect.error && update.lastDisconnect.error.output && update.lastDisconnect.error.output.statusCode) || '-'); if (gen !== connectGen) return;
    if (update.qr) {
      try { qrDataUrl = await QRCode.toDataURL(update.qr, { width: 360, margin: 1 }); } catch { qrDataUrl = null; }
      console.log('QR ready — inbox-এর Connect tab থেকে scan করুন');
    }
    if (update.connection === 'open') {
      connected = true;
      reconnectDelay = 3000;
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
      // Saved session reconnects by itself — no new QR scan unless the
      // phone unlinks the device. Back off so a WhatsApp outage does
      // not spin the bridge (502s) forever.
      if (reconnectTimer) clearTimeout(reconnectTimer);
      const delay = reconnectDelay;
      reconnectDelay = Math.min(reconnectDelay * 2, 60000);
      reconnectTimer = setTimeout(() => { connect().catch((e) => console.error('Reconnect failed', (e && e.message) || e)); }, delay);
    }
  });
  s.ev.on('messaging-history.set', (event) => {
    handleHistory(event).catch((e) => console.error('History sync failed', (e && e.message) || e));
  });
  s.ev.on('messages.upsert', async (event) => {
    for (const msg of event.messages || []) {
      try {
        // 'append' batches (offline sync) skip normal messages, but a
        // reaction inside one must still reach the inbox.
        if (event.type !== 'notify') {
          const m = unwrap(msg.message || {});
          if (!m.reactionMessage && !m.protocolMessage) continue;
        }
        await handleMessage(msg);
      } catch (e) { console.error('Message handle failed', (e && e.message) || e); }
    }
  });
  s.ev.on('messages.reaction', async (events) => {
    for (const item of events || []) {
      try {
        // The reactor's own key carries the phone jid (@lid chats put
        // it in remoteJidAlt); the target key often does not. Never
        // drop the reaction for a missing number — the inbox attaches
        // it by targetId either way.
        const reactorKey = (item.reaction && item.reaction.key) || {};
        const jid = phoneJid(reactorKey) || phoneJid(item.key);
        await forwardReaction({
          kind: 'reaction',
          from: jid ? jid.split('@')[0] : '',
          targetId: (item.key && item.key.id) || '',
          emoji: (item.reaction && item.reaction.text) || '',
          fromMe: Boolean(reactorKey.fromMe),
          history: false,
        });
      } catch (e) { console.error('Reaction handle failed', (e && e.message) || e); }
    }
  });
  // Incoming WhatsApp call on the QR number: ring in the inbox too.
  // The phone rings as usual; a website cannot answer the call, but
  // the team sees it instantly and can reject/message from the inbox.
  s.ev.on('presence.update', async (update) => {
    try {
      const presences = update?.presences || {};
      for (const [jid, info] of Object.entries(presences)) {
        if (!jid.endsWith('@s.whatsapp.net')) continue;
        const from = jid.split('@')[0];
        if (!from) continue;
        await forwardToInbox({
          kind: 'presence', from,
          presence: String(info?.lastKnownPresence || ''),
          lastSeen: info?.lastSeen ? Number(info.lastSeen) * 1000 : null,
        }).catch(() => {});
      }
    } catch (e) { console.error('presence forward failed', e?.message || e); }
  });

  s.ev.on('call', async (events) => {
    for (const item of events || []) {
      try {
        const fromJid = phoneJid({ remoteJid: item.from }) || phoneJid({ remoteJid: item.chatId });
        if (!fromJid || !item.id) continue;
        const status = item.status === 'offer' ? 'ringing'
          : item.status === 'reject' ? 'rejected'
          : (item.status === 'timeout' || item.status === 'terminate' || item.status === 'accept') ? 'ended'
          : null;
        if (!status) continue;
        await forwardToInbox({
          kind: 'call',
          from: fromJid.split('@')[0],
          callId: item.id,
          callStatus: status,
          isVideo: Boolean(item.isVideo),
        });
      } catch (e) { console.error('Call event failed', (e && e.message) || e); }
    }
  });
  s.ev.on('messages.update', async (events) => {
    for (const item of events || []) {
      try {
        const proto = item.update && item.update.message && unwrap(item.update.message).protocolMessage;
        if (proto && proto.key && proto.key.id) {
          const jid0 = phoneJid(item.key);
          const from0 = jid0 ? jid0.split('@')[0] : '';
          if (proto.editedMessage) {
            const edited = unwrap(proto.editedMessage);
            const text = edited.conversation || (edited.extendedTextMessage && edited.extendedTextMessage.text) || '';
            if (text) await forwardToInbox({ kind: 'edit', from: from0, targetId: proto.key.id, body: text, fromMe: Boolean(item.key.fromMe), history: false });
          } else if (proto.type === 0 || proto.type === 'REVOKE') {
            await forwardToInbox({ kind: 'delete', from: from0, targetId: proto.key.id, fromMe: Boolean(item.key.fromMe), history: false });
          }
          continue;
        }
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

// A send that lands during a 5-second reconnect should wait for the
// session, not fail: the inbox bubble used to show bridge error 502.
async function waitConnected(ms) {
  const until = Date.now() + ms;
  while (!connected || !sock) {
    if (Date.now() >= until) return false;
    await new Promise((r) => setTimeout(r, 500));
  }
  return true;
}
function sessionSaved() {
  try { return fs.existsSync(AUTH_DIR + '/creds.json'); } catch { return false; }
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
    return sendJson(200, { ok: true, connected, phone, qrDataUrl, sessionSaved: sessionSaved() });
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
    if (!(await waitConnected(20000))) return sendJson(503, { ok: false, error: 'WhatsApp QR connect হয়নি — Connect tab থেকে scan করো' });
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
    if (!(await waitConnected(20000))) return sendJson(503, { ok: false, error: 'WhatsApp QR connect হয়নি — inbox-এর Connect tab থেকে QR scan করো' });
    try {
      const jid = to + '@s.whatsapp.net';
      let content;
      if (body.imageBase64) content = { image: Buffer.from(body.imageBase64, 'base64'), caption: body.caption || undefined };
      else if (body.audioBase64) content = { audio: Buffer.from(body.audioBase64, 'base64'), mimetype: body.mimeType || 'audio/ogg; codecs=opus', ptt: true };
      else content = { text: String(body.text || '') };
      const options = {};
      // Inbox-generated id: a retry after a 502 reuses it and WhatsApp
      // dedupes, so the customer never gets the message twice.
      if (body.messageId) options.messageId = String(body.messageId);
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
  if (req.method === 'POST' && url.pathname === '/edit') {
    const body = await readBody(req);
    const to = String(body.to || '').replace(/[^0-9]/g, '');
    const text = String(body.text || '').trim();
    if (!to || !body.targetId || !text) return sendJson(400, { ok: false, error: 'Customer number / message id / edit লেখা নেই' });
    if (!(await waitConnected(20000))) return sendJson(503, { ok: false, error: 'WhatsApp QR connect হয়নি — Connect tab থেকে scan করো' });
    try {
      const jid = to + '@s.whatsapp.net';
      await sock.sendMessage(jid, {
        text,
        edit: { remoteJid: jid, id: String(body.targetId), fromMe: true },
      });
      return sendJson(200, { ok: true });
    } catch (e) {
      return sendJson(500, { ok: false, error: 'Edit যায়নি: ' + ((e && e.message) || e) + ' — ১৫ মিনিটের বেশি পুরনো মেসেজ WhatsApp edit করতে দেয় না' });
    }
  }
  if (req.method === 'POST' && url.pathname === '/reject-call') {
    const body = await readBody(req);
    const from = String(body.from || '').replace(/[^0-9]/g, '');
    if (!from || !body.callId) return sendJson(400, { ok: false, error: 'Call id / number নেই' });
    if (!(await waitConnected(10000))) return sendJson(503, { ok: false, error: 'WhatsApp QR connect হয়নি' });
    try {
      const jid = from + '@s.whatsapp.net';
      await sock.rejectCall(String(body.callId), jid);
      if (body.message) {
        try { await sock.sendMessage(jid, { text: String(body.message) }); } catch {}
      }
      return sendJson(200, { ok: true });
    } catch (e) {
      return sendJson(500, { ok: false, error: 'Call reject হয়নি: ' + ((e && e.message) || e) });
    }
  }
  // ---- Extra WhatsApp features (all through the same linked session) ----
  const waFeature = async (fn) => {
    if (!(await waitConnected(15000))) { return sendJson(503, { ok: false, error: 'WhatsApp bridge connected না — reconnect হচ্ছে' }); return; }
    try { return sendJson(200, await fn()); }
    catch (e) { return sendJson(502, { ok: false, error: String(e?.message || e).slice(0, 300) }); }
  };
  if (req.method === 'POST' && url.pathname === '/typing') {
    const body = await readBody(req);
    const toDigits = String(body.to || '').replace(/[^0-9]/g, ''); const jid = toDigits ? toDigits + '@s.whatsapp.net' : null;
    if (!jid) { return sendJson(400, { ok: false, error: 'নম্বর লাগবে' }); return; }
    await waFeature(async () => {
      await sock.presenceSubscribe(jid).catch(() => {});
      await sock.sendPresenceUpdate(body.typing ? 'composing' : 'paused', jid);
      return { ok: true };
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/presence-subscribe') {
    const body = await readBody(req);
    const toDigits = String(body.to || '').replace(/[^0-9]/g, ''); const jid = toDigits ? toDigits + '@s.whatsapp.net' : null;
    if (!jid) { return sendJson(400, { ok: false, error: 'নম্বর লাগবে' }); return; }
    await waFeature(async () => { await sock.presenceSubscribe(jid); return { ok: true }; });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/read') {
    const body = await readBody(req);
    const toDigits = String(body.to || '').replace(/[^0-9]/g, ''); const jid = toDigits ? toDigits + '@s.whatsapp.net' : null;
    const ids = Array.isArray(body.messageIds) ? body.messageIds.filter(Boolean).slice(0, 50) : [];
    if (!jid || !ids.length) { return sendJson(200, { ok: true, skipped: true }); return; }
    await waFeature(async () => {
      await sock.readMessages(ids.map((id) => ({ remoteJid: jid, id: String(id), fromMe: false })));
      return { ok: true };
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/block') {
    const body = await readBody(req);
    const toDigits = String(body.to || '').replace(/[^0-9]/g, ''); const jid = toDigits ? toDigits + '@s.whatsapp.net' : null;
    if (!jid) { return sendJson(400, { ok: false, error: 'নম্বর লাগবে' }); return; }
    await waFeature(async () => {
      await sock.updateBlockStatus(jid, body.blocked ? 'block' : 'unblock');
      return { ok: true, blocked: !!body.blocked };
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/delete-message') {
    const body = await readBody(req);
    const toDigits = String(body.to || '').replace(/[^0-9]/g, ''); const jid = toDigits ? toDigits + '@s.whatsapp.net' : null;
    if (!jid || !body.messageId) { return sendJson(400, { ok: false, error: 'messageId লাগবে' }); return; }
    await waFeature(async () => {
      await sock.sendMessage(jid, { delete: { remoteJid: jid, id: String(body.messageId), fromMe: true } });
      return { ok: true };
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/poll') {
    const body = await readBody(req);
    const toDigits = String(body.to || '').replace(/[^0-9]/g, ''); const jid = toDigits ? toDigits + '@s.whatsapp.net' : null;
    const values = (Array.isArray(body.options) ? body.options : []).map((o) => String(o).trim()).filter(Boolean).slice(0, 12);
    if (!jid || !body.question || values.length < 2) { return sendJson(400, { ok: false, error: 'Poll-এ প্রশ্ন আর কমপক্ষে ২টা option লাগবে' }); return; }
    await waFeature(async () => {
      const sent = await sock.sendMessage(jid, { poll: { name: String(body.question).slice(0, 255), values, selectableCount: 1 } });
      return { ok: true, messageId: sent?.key?.id || null };
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/location') {
    const body = await readBody(req);
    const toDigits = String(body.to || '').replace(/[^0-9]/g, ''); const jid = toDigits ? toDigits + '@s.whatsapp.net' : null;
    const lat = Number(body.latitude), lng = Number(body.longitude);
    if (!jid || !Number.isFinite(lat) || !Number.isFinite(lng)) { return sendJson(400, { ok: false, error: 'Location-এর latitude/longitude লাগবে' }); return; }
    await waFeature(async () => {
      const sent = await sock.sendMessage(jid, { location: { degreesLatitude: lat, degreesLongitude: lng, name: body.name ? String(body.name).slice(0, 120) : undefined } });
      return { ok: true, messageId: sent?.key?.id || null };
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/contact') {
    const body = await readBody(req);
    const toDigits = String(body.to || '').replace(/[^0-9]/g, ''); const jid = toDigits ? toDigits + '@s.whatsapp.net' : null;
    const phone = String(body.phone || '').replace(/[^0-9]/g, '');
    if (!jid || !phone) { return sendJson(400, { ok: false, error: 'Contact-এর নম্বর লাগবে' }); return; }
    await waFeature(async () => {
      const name = String(body.name || 'Tuff Decor').slice(0, 80);
      const vcard = 'BEGIN:VCARD\nVERSION:3.0\nFN:' + name + '\nTEL;type=CELL;type=VOICE;waid=' + phone + ':+' + phone + '\nEND:VCARD';
      const sent = await sock.sendMessage(jid, { contacts: { displayName: name, contacts: [{ vcard }] } });
      return { ok: true, messageId: sent?.key?.id || null };
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/status-post') {
    const body = await readBody(req);
    await waFeature(async () => {
      const me = String((sock.user && sock.user.id) || '').split('@')[0].split(':')[0];
      const jid = 'status@broadcast';
      if (body.imageBase64) {
        const sent = await sock.sendMessage(jid, { image: Buffer.from(String(body.imageBase64), 'base64'), caption: body.text ? String(body.text).slice(0, 700) : undefined }, { broadcast: true, statusJidList: me ? [me + '@s.whatsapp.net'] : [] });
        return { ok: true, messageId: sent?.key?.id || null };
      }
      if (!body.text) throw new Error('Status-এর লেখা বা ছবি লাগবে');
      const sent = await sock.sendMessage(jid, { text: String(body.text).slice(0, 700) }, { broadcast: true, statusJidList: me ? [me + '@s.whatsapp.net'] : [] });
      return { ok: true, messageId: sent?.key?.id || null };
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/profile') {
    const body = await readBody(req);
    await waFeature(async () => {
      if (body.name) await sock.updateProfileName(String(body.name).slice(0, 25));
      if (body.about != null && body.about !== '') await sock.updateProfileStatus(String(body.about).slice(0, 139));
      if (body.imageBase64) {
        const me = sock.user?.id;
        if (!me) throw new Error('নিজের WhatsApp নম্বর পাওয়া যায়নি');
        await sock.updateProfilePicture(me, Buffer.from(String(body.imageBase64), 'base64'));
      }
      return { ok: true };
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/disappearing') {
    const body = await readBody(req);
    const toDigits = String(body.to || '').replace(/[^0-9]/g, ''); const jid = toDigits ? toDigits + '@s.whatsapp.net' : null;
    if (!jid) { return sendJson(400, { ok: false, error: 'নম্বর লাগবে' }); return; }
    await waFeature(async () => {
      const seconds = Number(body.seconds) || 0;
      await sock.sendMessage(jid, { disappearingMessagesInChat: seconds });
      return { ok: true, seconds };
    });
    return;
  }

  return sendJson(404, { ok: false, error: 'Not found' });
});

server.listen(PORT, () => console.log('QR bridge listening on port', PORT));
connect().catch((e) => {
  console.error('Connect failed — retrying, bridge stays up', (e && e.message) || e);
  reconnectTimer = setTimeout(() => { connect().catch((err) => console.error('Reconnect failed', (err && err.message) || err)); }, 5000);
});
