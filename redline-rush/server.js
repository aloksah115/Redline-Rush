 'use strict';

/*
 * Redline Rush multiplayer server.
 * - Serves the game page.
 * - /ws: WebSocket rooms. The server relays each driver's small state object to the
 *   room (about 30 times a second) and decides who the host is. Traffic is generated
 *   on every client from a shared seed, so the server never simulates the road.
 * - /api/scores: tiny solo leaderboard.
 * Binds to the PORT environment variable (Render sets it) on 0.0.0.0.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const HOST = '0.0.0.0';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const INDEX = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));

const MAX_ROOM_MEMBERS = 8;
const MAX_ROOMS = 300;
const MAX_CONN_PER_IP = 12;
const FLUSH_MS = 33;

/* ---------- helpers ---------- */

function clientIp(req) {
  const xf = req.headers['x-forwarded-for'];
  if (typeof xf === 'string' && xf) return xf.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

function cleanName(v) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩<>&"']/g, '').trim().slice(0, 14);
}

const ID_RE = /^u_[a-z0-9]{8,32}$/;
const ROOM_RE = /^[a-z0-9][a-z0-9_.-]{0,47}$/;

/* ---------- leaderboard ---------- */

const SCORES_FILE = path.join(DATA_DIR, 'scores.json');
let scores = {};
try { scores = JSON.parse(fs.readFileSync(SCORES_FILE, 'utf8')) || {}; } catch (e) { scores = {}; }
let saveTimer = null;
function saveScores() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(SCORES_FILE, JSON.stringify(scores));
    } catch (e) { /* storage may be read-only; the board then lives in memory */ }
  }, 2000);
}
function topScores(meId) {
  return Object.keys(scores)
    .map((id) => ({ id, name: scores[id].name, best: scores[id].best }))
    .sort((a, b) => b.best - a.best)
    .slice(0, 10)
    .map((r) => ({ name: r.name || 'Driver', best: r.best, me: r.id === meId }));
}

const apiHits = new Map();
function apiLimited(ip) {
  const now = Date.now();
  let h = apiHits.get(ip);
  if (!h || now > h.reset) { h = { n: 0, reset: now + 60000 }; apiHits.set(ip, h); }
  h.n++;
  return h.n > 60;
}
setInterval(() => { const now = Date.now(); apiHits.forEach((h, k) => { if (now > h.reset) apiHits.delete(k); }); }, 60000).unref();

/* ---------- http ---------- */

const SECURITY = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self' ws: wss:; img-src 'self' data:; frame-ancestors 'self'"
};

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, SECURITY));
  res.end(body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  if (p === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); return; }

  if (p === '/api/scores') {
    const ip = clientIp(req);
    if (apiLimited(ip)) { sendJson(res, 429, { error: 'slow down' }); return; }
    if (req.method === 'GET') {
      const id = url.searchParams.get('id') || '';
      sendJson(res, 200, topScores(ID_RE.test(id) ? id : ''));
      return;
    }
    if (req.method === 'POST') {
      let body = '';
      let tooBig = false;
      req.on('data', (c) => { body += c; if (body.length > 1024) { tooBig = true; req.destroy(); } });
      req.on('end', () => {
        if (tooBig) return;
        let m;
        try { m = JSON.parse(body); } catch (e) { sendJson(res, 400, { error: 'bad json' }); return; }
        if (!m || !ID_RE.test(m.id) || !Number.isInteger(m.best) || m.best < 0 || m.best > 1000000) { sendJson(res, 400, { error: 'bad score' }); return; }
        const name = cleanName(m.name) || 'Driver';
        const cur = scores[m.id];
        if (!cur) {
          if (Object.keys(scores).length >= 2000) {
            let lowId = null;
            Object.keys(scores).forEach((k) => { if (lowId === null || scores[k].best < scores[lowId].best) lowId = k; });
            if (lowId !== null && scores[lowId].best < m.best) delete scores[lowId]; else { sendJson(res, 200, topScores(m.id)); return; }
          }
          scores[m.id] = { name, best: m.best, at: Date.now() };
        } else {
          cur.name = name;
          if (m.best > cur.best) { cur.best = m.best; cur.at = Date.now(); }
        }
        saveScores();
        sendJson(res, 200, topScores(m.id));
      });
      return;
    }
    sendJson(res, 405, { error: 'method not allowed' });
    return;
  }

  if (p === '/' || p === '/index.html') {
    res.writeHead(200, Object.assign({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }, SECURITY));
    res.end(INDEX);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

/* ---------- rooms ---------- */

const rooms = new Map(); // name -> { name, members:Set<member>, dirty:boolean }
const connsByIp = new Map();

function randomPeer() { return crypto.randomBytes(5).toString('hex'); }

function wsSend(ws, obj) {
  if (ws.readyState !== 1) return;
  if (ws.bufferedAmount > 1024 * 1024) return;
  ws.send(JSON.stringify(obj));
}

function isStr(v, max) { return typeof v === 'string' && v.length <= max; }
function isNum(v) { return typeof v === 'number' && isFinite(v) && Math.abs(v) < 1e7; }

/* Only the fields the game uses are accepted, each with a strict shape. */
function applyPatch(m, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return;
  const pr = m.presence;
  Object.keys(patch).forEach((k) => {
    const v = patch[k];
    if (v === null) { if (k !== 'host') delete pr[k]; return; }
    switch (k) {
      case 'rr': if (Number.isInteger(v) && v >= 0 && v < 100000) pr.rr = v; break;
      case 'car': if (Number.isInteger(v) && v >= 0 && v < 6) pr.car = v; break;
      case 'a': if (typeof v === 'boolean') pr.a = v; break;
      case 'x': if (isNum(v)) pr.x = v; break;
      case 's': if (isNum(v)) pr.s = v; break;
      case 'ready': if (typeof v === 'boolean') pr.ready = v; break;
      case 'start':
        if (m.isHost && v && typeof v === 'object' && Number.isInteger(v.round) && Number.isInteger(v.seed) &&
            Array.isArray(v.order) && v.order.length >= 1 && v.order.length <= 4 && v.order.every((o) => isStr(o, 40))) {
          pr.start = { round: v.round, seed: v.seed, order: v.order.slice() };
        }
        break;
      case 'emo':
        if (v && typeof v === 'object' && Number.isInteger(v.id) && isStr(v.k, 12)) pr.emo = { id: v.id, k: v.k };
        break;
      case 'msg':
        if (v && typeof v === 'object' && Number.isInteger(v.id) && isStr(v.t, 80)) pr.msg = { id: v.id, t: v.t.replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]/g, '') };
        break;
      default: break; /* unknown fields are dropped */
    }
  });
  if (m.isHost) pr.host = true; else delete pr.host;
}

function markDirty(room) { room.dirty = true; }

function leaveRoom(st) {
  const m = st.m;
  if (!m) return;
  const room = st.room;
  st.m = null; st.room = null;
  room.members.delete(m);
  if (room.members.size === 0) rooms.delete(room.name); else markDirty(room);
}

function onJoin(ws, st, msg) {
  if (!isStr(msg.room, 48) || !ROOM_RE.test(msg.room) || typeof msg.id !== 'string' || !ID_RE.test(msg.id)) {
    wsSend(ws, { t: 'err', code: 'invalid_argument' }); return;
  }
  leaveRoom(st);
  let room = rooms.get(msg.room);
  const create = msg.create === true;
  if (create) {
    if (room) { wsSend(ws, { t: 'err', code: 'exists' }); return; }
    if (rooms.size >= MAX_ROOMS) { wsSend(ws, { t: 'err', code: 'limit_reached' }); return; }
    room = { name: msg.room, members: new Set(), dirty: false };
    rooms.set(msg.room, room);
  } else if (!room) {
    wsSend(ws, { t: 'err', code: 'not_found' }); return;
  }
  if (room.members.size >= MAX_ROOM_MEMBERS) { wsSend(ws, { t: 'err', code: 'limit_reached' }); return; }

  const m = { ws, peer: randomPeer(), by: msg.id, name: cleanName(msg.name), presence: {}, isHost: create };
  if (create) m.presence.host = true;
  room.members.add(m);
  st.m = m; st.room = room;
  wsSend(ws, { t: 'joined', peer: m.peer });
  markDirty(room);
}

setInterval(() => {
  rooms.forEach((room) => {
    if (!room.dirty) return;
    room.dirty = false;
    const peers = [];
    room.members.forEach((m) => peers.push({ peer: m.peer, by: m.by, name: m.name, presence: m.presence }));
    const payload = JSON.stringify({ t: 'peers', peers });
    room.members.forEach((m) => {
      if (m.ws.readyState === 1 && m.ws.bufferedAmount < 1024 * 1024) m.ws.send(payload);
    });
  });
}, FLUSH_MS);

/* ---------- websocket ---------- */

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 8 * 1024 });

wss.on('connection', (ws, req) => {
  const origin = req.headers.origin;
  if (origin) {
    let ok = false;
    try { ok = new URL(origin).host === req.headers.host; } catch (e) { ok = false; }
    if (!ok) { ws.close(1008, 'origin'); return; }
  }
  const ip = clientIp(req);
  const n = (connsByIp.get(ip) || 0) + 1;
  if (n > MAX_CONN_PER_IP) { ws.close(1013, 'busy'); return; }
  connsByIp.set(ip, n);

  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  const st = { m: null, room: null };
  const bucket = { t: Date.now(), n: 0 };

  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    const now = Date.now();
    if (now - bucket.t > 1000) { bucket.t = now; bucket.n = 0; }
    if (++bucket.n > 200) return;
    let msg;
    try { msg = JSON.parse(data.toString()); } catch (e) { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.t === 'join') onJoin(ws, st, msg);
    else if (msg.t === 'p') { if (st.m) { applyPatch(st.m, msg.patch); markDirty(st.room); } }
    else if (msg.t === 'leave') leaveRoom(st);
  });

  ws.on('close', () => {
    leaveRoom(st);
    const c = (connsByIp.get(ip) || 1) - 1;
    if (c <= 0) connsByIp.delete(ip); else connsByIp.set(ip, c);
  });
  ws.on('error', () => {});
});

/* Render and other proxies drop idle sockets, so ping all of them. */
const hb = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) { ws.terminate(); return; }
    ws.isAlive = false;
    try { ws.ping(); } catch (e) { /* closing */ }
  });
}, 25000);
hb.unref();

server.listen(PORT, HOST, () => {
  console.log('Redline Rush listening on ' + HOST + ':' + PORT);
});

function shutdown() {
  console.log('Shutting down');
  try { if (saveTimer) { clearTimeout(saveTimer); fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(SCORES_FILE, JSON.stringify(scores)); } } catch (e) {}
  wss.clients.forEach((ws) => ws.close(1001, 'restart'));
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
