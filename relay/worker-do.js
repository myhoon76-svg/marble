/**
 * ============================================================================
 * 부루마블 · 세계여행 — Cloudflare Workers v3.0
 *   Durable Object(SQLite) + WebSocket 실시간 방 중계 + KV 자동 폴백 (100% 무료)
 * ============================================================================
 *  · 방 1개 = Durable Object 1개 (코드 → env.ROOM_DO.idFromName(code))
 *      - 단일 스레드 직렬 처리 + 강한 일관성 → KV 의 결과적 일관성 지연(수십 초)과
 *        읽기-수정-쓰기 경쟁(좌석 유실)이 원천적으로 사라짐.
 *      - 방 상태는 DO 저장소(ctx.storage, 무료 플랜 = SQLite)에 보관하고
 *        메모리(this.room)에도 스냅샷을 두어 읽기/쓰기가 ~1ms.
 *  · 모든 변경(create/join/lobby/start/state/action/rematch/leave)은 즉시
 *    WebSocket 으로 방 안 모두에게 push:
 *        { type:"room", room: publicRoom(room), actions: (방장만), you:{role,seatIndex} }
 *      → 게스트 토큰/방장 토큰은 절대 소켓 메시지에 담기지 않음.
 *  · GET /rooms/:code/ws?token=... (WebSocket, Hibernation API) + ping/pong.
 *  · ROOM_DO 바인딩이 아직 없으면(대시보드 코드 붙여넣기만 한 상태) v1 과
 *    똑같은 KV(ROOMS) 폴링 모드로 자동 폴백 → 절대 깨지지 않음.
 *  · 방은 마지막 쓰기로부터 4시간(ROOM_TTL) 뒤 알람(alarm)으로 정리, 닫힌 방은 15분 보관.
 *
 * 배포(자세한 한국어 안내: SETUP_DO_KO.md):
 *   Durable Object 네임스페이스는 Cloudflare 대시보드 "Edit code" 붙여넣기만으로는
 *   만들 수 없습니다(2026년 현재 wrangler 기반 배포/Workers Builds 필요).
 *   → GitHub 저장소(myhoon76-svg/marble-relay)를 기존 Worker 에 Builds 로 연결하거나
 *     `npx wrangler deploy` (wrangler.toml 포함 폴더에서) 로 배포하세요.
 *
 * API 요약 (v1 과 동일 + WS)
 *  GET  /health                              → { ok, service, hasKv, hasDo, ws, version:"3.0" }
 *  POST /rooms                               { hostName, hostColor, length } → { code, hostToken, room }
 *  GET  /rooms/:code?token=...               → { room, actions(방장만), you }
 *  GET  /rooms/:code/ws?token=...            → WebSocket (101)
 *  POST /rooms/:code/join                    { name, color } → { seatIndex, guestToken, room }
 *  POST /rooms/:code/lobby                   { hostToken, seats, length } → { room }
 *  POST /rooms/:code/start                   { hostToken, state, playerSeatMap } → { room }
 *  POST /rooms/:code/state                   { hostToken, state, fx, ackActionIds } → { room }
 *  POST /rooms/:code/action                  { guestToken, playerId, baseSeq, action } → { actionId }
 *  POST /rooms/:code/rematch                 { hostToken, seats, length } → { room }
 *  POST /rooms/:code/leave                   { token } → { ok }
 * ============================================================================
 */

const ROOM_TTL = 14400;        // 4시간 (초) — 마지막 쓰기로부터
const CLOSED_TTL = 900;        // 방이 닫힌 뒤 안내용으로 15분만 더 보관
const ROOM_KEY = 'room:';
const DO_STORE_KEY = 'room';
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 헷갈리는 O·0·I·1 제외 (32자)
const MAX_ACTIONS = 20;
const MAX_FX = 60;
const PALETTE = ['#c9403a', '#2a6fa6', '#d49a1f', '#6d4aa4', '#157a69', '#b54876'];
const ALLOWED_ORIGINS = new Set(['https://myhoon76-svg.github.io']);
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;
const STATIC_ORIGIN = 'https://myhoon76-svg.github.io';
const VERSION = '3.0';

const ERR = {
  noKv: 'KV 바인딩(ROOMS)이 연결되지 않았어요',
  noDo: '실시간 서버(ROOM_DO)가 연결되지 않았어요',
  notFound: '방을 찾을 수 없어요',
  closed: '방이 닫혔어요',
  full: '방이 가득 찼어요',
  started: '이미 시작된 방이에요',
  notStarted: '아직 게임이 시작되지 않았어요',
  notHost: '방장만 할 수 있어요',
  noSeat: '참가 정보를 찾을 수 없어요',
  forbidden: '권한이 없어요',
  notTurn: '지금은 차례가 아니에요',
  stale: '차례가 지났어요',
  over: '게임이 끝났어요',
  badState: '게임 상태가 올바르지 않아요',
  badAction: '동작이 올바르지 않아요',
  noCode: '방 코드를 만들지 못했어요. 잠시 후 다시 시도해 주세요.',
  saveFail: '방 상태를 저장하지 못했어요. 잠시 후 다시 시도해 주세요.',
  noRoute: '없는 주소예요',
  badMethod: '지원하지 않는 방식이에요',
  wsUpgrade: 'WebSocket 연결(Upgrade)이 필요해요',
  server: '서버 오류가 났어요. 잠시 후 다시 시도해 주세요.'
};

/* ------------------------------ 응답 도우미 ------------------------------ */

function corsFor(request) {
  const origin = (request && request.headers && request.headers.get('Origin')) || '';
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
  if (!origin) headers['Access-Control-Allow-Origin'] = STATIC_ORIGIN;
  else if (ALLOWED_ORIGINS.has(origin) || LOCAL_ORIGIN.test(origin)) headers['Access-Control-Allow-Origin'] = origin;
  // 그 밖의 출처: Allow-Origin 헤더를 주지 않아 브라우저가 막는다.
  return headers;
}

function jsonResp(data, status, cors) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, cors || {})
  });
}

function okResp(cors, extra) {
  return jsonResp(Object.assign({ ok: true }, extra || {}), 200, cors);
}

function errResp(cors, status, error, extra) {
  return jsonResp(Object.assign({ ok: false, error: error }, extra || {}), status, cors);
}

async function readBody(request) {
  try {
    const b = await request.json();
    return (b && typeof b === 'object' && !Array.isArray(b)) ? b : {};
  } catch (e) {
    return {};
  }
}

/* ------------------------------ 작은 도우미 ------------------------------ */

function newToken() {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

function randomCode() {
  const buf = new Uint8Array(4);
  crypto.getRandomValues(buf);
  let code = '';
  for (let i = 0; i < 4; i++) code += CODE_ALPHABET[buf[i] % CODE_ALPHABET.length];
  return code;
}

function normalizeCode(v) {
  const s = String(v == null ? '' : v).toUpperCase().replace(/[^A-Z0-9]/g, '');
  return s.length === 4 ? s : '';
}

function newActionId() {
  const buf = new Uint8Array(4);
  crypto.getRandomValues(buf);
  let s = '';
  for (let i = 0; i < buf.length; i++) s += buf[i].toString(16).padStart(2, '0');
  return Date.now().toString(36) + '-' + s;
}

function cleanName(v, fallback) {
  const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, 12);
  return s || fallback;
}

function paletteColor(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (!/^#[0-9a-f]{6}$/.test(s)) return null;
  return PALETTE.indexOf(s) >= 0 ? s : null;
}

function colorInUse(seats, hex, except) {
  for (let i = 0; i < seats.length; i++) {
    const s = seats[i];
    if (s && i !== except && String(s.color || '').toLowerCase() === hex) return true;
  }
  return false;
}

function pickColor(v, seats, seatIndex) {
  const want = paletteColor(v);
  if (want && !colorInUse(seats, want, seatIndex)) return want;
  for (let i = 0; i < PALETTE.length; i++) {
    if (!colorInUse(seats, PALETTE[i], seatIndex)) return PALETTE[i];
  }
  return PALETTE[0];
}

function normalizeLength(v) {
  return v === 'classic' ? 'classic' : 'quick';
}

function emptySeats() { return [null, null, null, null]; }

function findFreeSeat(seats) {
  for (let i = 1; i < 4; i++) if (!seats[i]) return i;
  return -1;
}

function occupiedCount(seats) {
  let n = 0;
  for (let i = 0; i < 4; i++) if (seats[i]) n++;
  return n;
}

function findGuestSeat(room, token) {
  const t = String(token || '');
  if (!t || !Array.isArray(room.seats)) return -1;
  for (let i = 1; i < room.seats.length; i++) {
    const s = room.seats[i];
    if (s && s.token && s.token === t) return i;
  }
  return -1;
}

function publicRoom(room) {
  return {
    code: room.code,
    phase: room.phase,
    length: room.length,
    seq: room.seq,
    closed: !!room.closed,
    seats: Array.isArray(room.seats)
      ? room.seats.map(function (s) { return s ? { name: s.name, color: s.color, ai: !!s.ai, isHost: !!s.isHost } : null; })
      : emptySeats(),
    state: room.state || null,
    fx: Array.isArray(room.fx) ? room.fx : [],
    fxSeq: room.fxSeq || 0,
    playerSeatMap: Array.isArray(room.playerSeatMap) ? room.playerSeatMap : emptySeats(),
    updatedAt: room.updatedAt || 0
  };
}

/** 토큰 → 역할. 공개 메시지에는 토큰을 절대 넣지 않는다. */
function roleForToken(room, token) {
  const t = String(token || '');
  if (room && t && t === room.hostToken) return { role: 'host', seatIndex: 0 };
  if (room && t) {
    const idx = findGuestSeat(room, t);
    if (idx > 0) return { role: 'guest', seatIndex: idx };
  }
  return { role: 'none', seatIndex: null };
}

/**
 * 방장이 보낸 좌석표에서 「AI 자리·게임 길이」만 반영한다.
 * 사람 게스트 자리(토큰이 있는 자리)는 방장이 지울 수 없고 그대로 유지된다.
 */
function applySeatUpdate(room, incoming) {
  const seats = Array.isArray(room.seats) ? room.seats.map(function (s) { return s ? Object.assign({}, s) : null; }) : emptySeats();
  const inc = Array.isArray(incoming) ? incoming : [];

  // 0번 자리: 방장 자리 (이름·색만 갱신 허용)
  if (seats[0]) {
    const h = inc[0];
    if (h && typeof h === 'object') {
      const nm = cleanName(h.name, seats[0].name);
      const col = paletteColor(h.color);
      seats[0] = Object.assign({}, seats[0], { name: nm, ai: false, isHost: true, color: col || seats[0].color });
    }
  }

  // 1~3번 자리: 사람 게스트는 유지, 나머지는 비운 뒤 AI 만 채운다
  for (let i = 1; i < 4; i++) {
    if (seats[i] && !seats[i].token) seats[i] = null;
  }
  const makeAi = function (s, i) {
    return { name: cleanName(s.name, 'AI ' + i), color: pickColor(s.color, seats, i), ai: true, isHost: false };
  };
  const placed = [false, false, false, false];
  // 1차: 방장이 보낸 자리 그대로
  for (let i = 1; i < 4; i++) {
    const s = inc[i];
    if (s && typeof s === 'object' && s.ai && !seats[i]) {
      seats[i] = makeAi(s, i);
      placed[i] = true;
    }
  }
  // 2차: 그 자리에 방금 들어온 게스트가 있으면 남은 빈 자리로 (방장이 게스트 입장을 아직 몰라도 AI 가 사라지지 않게)
  for (let i = 1; i < 4; i++) {
    const s = inc[i];
    if (!(s && typeof s === 'object' && s.ai) || placed[i]) continue;
    for (let j = 1; j < 4; j++) {
      if (!seats[j]) { seats[j] = makeAi(s, j); break; }
    }
  }
  room.seats = seats;
}

function normalizeSeatMap(input, seats, playerCount) {
  const out = emptySeats();
  const pick = function (i) {
    if (Array.isArray(input)) return input[i];
    if (input && typeof input === 'object') return input[String(i)];
    return undefined;
  };
  let any = false;
  for (let i = 0; i < 4; i++) {
    const v = pick(i);
    if (Number.isInteger(v) && v >= 0 && v < playerCount) { out[i] = v; any = true; }
  }
  if (!any) {
    // 입력이 없거나 잘못됐으면: 자리 순서대로 차지한 좌석 = players 순서로 간주
    let pid = 0;
    for (let i = 0; i < 4; i++) {
      if (!seats[i]) continue;
      if (pid < playerCount) out[i] = pid;
      pid++;
    }
  }
  return out;
}

/**
 * 101 WebSocket 업그레이드 응답.
 * Cloudflare Workers 런타임은 ResponseInit.webSocket 을 지원한다.
 * (로컬 Node 테스트 서버는 status 101 Response 를 만들 수 없어 표식 객체를 돌려받는다.)
 */
function wsUpgradeResponse(client, cors) {
  try {
    const init = { status: 101 };
    Object.defineProperty(init, 'webSocket', { value: client, enumerable: true });
    return new Response(null, init);
  } catch (e) {
    return { __marbleWsResponse: true, status: 101, webSocket: client, headers: new Headers(cors || {}) };
  }
}

/* ============================================================================
   Durable Object — 방 1개 = RoomDO 1개 (단일 스레드 · 강한 일관성 · 즉시 push)
   ========================================================================== */

export class RoomDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env || {};
    this.room = null;
    this.loaded = false;
  }

  /* ---------- 저장소 / 수명 ---------- */

  isExpired(room, now) {
    const updated = Number(room && room.updatedAt) || 0;
    const ttl = room && room.closed ? CLOSED_TTL : ROOM_TTL;
    return (now - updated) > ttl * 1000;
  }

  async ensureLoaded() {
    if (this.loaded) return;
    let stored = null;
    try { stored = await this.ctx.storage.get(DO_STORE_KEY); } catch (e) { stored = null; }
    this.room = (stored && typeof stored === 'object') ? stored : null;
    this.loaded = true;
    if (this.room && this.isExpired(this.room, Date.now())) {
      this.room = null;
      try { await this.ctx.storage.delete(DO_STORE_KEY); } catch (e) {}
    }
  }

  async saveRoom(room) {
    room.updatedAt = Date.now();
    room.seq = (Number(room.seq) || 0) + 1;
    this.room = room;
    const ttl = room.closed ? CLOSED_TTL : ROOM_TTL;
    try {
      await this.ctx.storage.put(DO_STORE_KEY, room);
      if (typeof this.ctx.storage.setAlarm === 'function') {
        await this.ctx.storage.setAlarm(room.updatedAt + ttl * 1000);
      }
    } catch (e) { /* 메모리 스냅샷은 살아 있으므로 계속 진행 */ }
    return room;
  }

  async alarm() {
    await this.ensureLoaded();
    const room = this.room;
    if (!room) return;
    const now = Date.now();
    if (this.isExpired(room, now)) {
      this.room = null;
      this.loaded = true;
      try { await this.ctx.storage.delete(DO_STORE_KEY); } catch (e) {}
      this.closeAllSockets(1000, 'room-expired');
      return;
    }
    const ttl = room.closed ? CLOSED_TTL : ROOM_TTL;
    try {
      if (typeof this.ctx.storage.setAlarm === 'function') {
        await this.ctx.storage.setAlarm(Math.max(now + 1000, (Number(room.updatedAt) || now) + ttl * 1000));
      }
    } catch (e) {}
  }

  /* ---------- WebSocket (Hibernation API) ---------- */

  listSockets() {
    try { return this.ctx.getWebSockets ? this.ctx.getWebSockets() : []; } catch (e) { return []; }
  }

  safeAttachment(ws) {
    try { return (ws && typeof ws.deserializeAttachment === 'function' && ws.deserializeAttachment()) || {}; } catch (e) { return {}; }
  }

  wsSend(ws, obj) {
    try { ws.send(JSON.stringify(obj)); return true; } catch (e) { return false; }
  }

  sendSnapshot(ws, room, token) {
    const who = roleForToken(room, token);
    return this.wsSend(ws, {
      type: 'room',
      ok: true,
      room: publicRoom(room),
      actions: who.role === 'host' ? (Array.isArray(room.actions) ? room.actions : []) : [],
      you: { role: who.role, seatIndex: who.seatIndex }
    });
  }

  /** 방 안 모든 소켓에 최신 스냅샷 push. 방장 소켓에만 actions 를 담는다(토큰은 절대 포함 안 함). */
  broadcast() {
    const room = this.room;
    if (!room) return;
    const sockets = this.listSockets();
    for (let i = 0; i < sockets.length; i++) {
      const ws = sockets[i];
      const att = this.safeAttachment(ws);
      const token = String(att && att.token ? att.token : '');
      const who = roleForToken(room, token);
      if (att.role !== who.role || att.seatIndex !== who.seatIndex) {
        try { ws.serializeAttachment({ token: token, role: who.role, seatIndex: who.seatIndex }); } catch (e) {}
      }
      this.wsSend(ws, {
        type: 'room',
        ok: true,
        room: publicRoom(room),
        actions: who.role === 'host' ? (Array.isArray(room.actions) ? room.actions : []) : [],
        you: { role: who.role, seatIndex: who.seatIndex }
      });
    }
  }

  closeAllSockets(code, reason) {
    const sockets = this.listSockets();
    for (let i = 0; i < sockets.length; i++) {
      try { sockets[i].close(code || 1000, reason || ''); } catch (e) {}
    }
  }

  async handleWs(request, url, cors) {
    const upgrade = String((request.headers && request.headers.get && request.headers.get('Upgrade')) || '').toLowerCase();
    if (upgrade !== 'websocket') return errResp(cors, 426, ERR.wsUpgrade);
    await this.ensureLoaded();
    const room = this.room;
    if (!room || room.closed) return errResp(cors, room ? 410 : 404, room ? ERR.closed : ERR.notFound);
    const token = String(url.searchParams.get('token') || '');
    const who = roleForToken(room, token);
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    try { server.serializeAttachment({ token: token, role: who.role, seatIndex: who.seatIndex }); } catch (e) {}
    // 연결 직후 최신 스냅샷을 바로 push
    this.sendSnapshot(server, room, token);
    return wsUpgradeResponse(client, cors);
  }

  async webSocketMessage(ws, message) {
    let data = null;
    try { data = (typeof message === 'string') ? JSON.parse(message) : null; } catch (e) { data = null; }
    if (!data) {
      if (message === 'ping' || message === 'pong') this.wsSend(ws, { type: 'pong', t: Date.now() });
      return;
    }
    if (data.type === 'ping') { this.wsSend(ws, { type: 'pong', t: Date.now() }); return; }
    if (data.type === 'pong') return;
    if (data.type === 'sync') {
      await this.ensureLoaded();
      const att = this.safeAttachment(ws);
      if (this.room) this.sendSnapshot(ws, this.room, String(att && att.token ? att.token : ''));
      else this.wsSend(ws, { type: 'gone' });
    }
  }

  async webSocketClose(ws, code, reason) {
    try {
      const c = (code === 1005 || code === 1006 || !code) ? 1000 : code;
      ws.close(c, reason || '');
    } catch (e) {}
  }

  async webSocketError(ws) {
    try { ws.close(1011, 'error'); } catch (e) {}
  }

  /* ---------- HTTP 라우트 ---------- */

  async fetch(request) {
    const cors = corsFor(request);
    let url;
    try { url = new URL(request.url); } catch (e) { return errResp(cors, 400, ERR.noRoute); }
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    let path = url.pathname || '/';
    if (path.length > 1) path = path.replace(/\/+$/, '');

    try {
      if (path === '/__do/create') {
        if (request.method !== 'POST') return errResp(cors, 405, ERR.badMethod);
        return await this.handleCreate(request, cors);
      }
      const m = /^\/rooms\/([A-Za-z0-9]{4})(?:\/(join|lobby|start|state|action|rematch|leave|ws))?$/.exec(path);
      if (!m) return errResp(cors, 404, ERR.noRoute);
      const code = m[1].toUpperCase();
      const sub = m[2] || '';
      await this.ensureLoaded();
      const room = this.room;
      if (room && room.code && room.code !== code) return errResp(cors, 404, ERR.notFound);

      if (!sub) {
        if (request.method !== 'GET') return errResp(cors, 405, ERR.badMethod);
        if (!room) return errResp(cors, 404, ERR.notFound);
        const token = String(url.searchParams.get('token') || '');
        const who = roleForToken(room, token);
        return jsonResp({
          ok: true,
          room: publicRoom(room),
          actions: who.role === 'host' ? (Array.isArray(room.actions) ? room.actions : []) : [],
          you: { role: who.role, seatIndex: who.seatIndex }
        }, 200, cors);
      }
      if (sub === 'ws') {
        if (request.method !== 'GET') return errResp(cors, 405, ERR.badMethod);
        return await this.handleWs(request, url, cors);
      }
      if (request.method !== 'POST') return errResp(cors, 405, ERR.badMethod);
      if (sub === 'join') return await this.handleJoin(request, cors, code);
      if (sub === 'lobby') return await this.handleLobby(request, cors, code);
      if (sub === 'start') return await this.handleStart(request, cors, code);
      if (sub === 'state') return await this.handleState(request, cors, code);
      if (sub === 'action') return await this.handleAction(request, cors, code);
      if (sub === 'rematch') return await this.handleRematch(request, cors, code);
      if (sub === 'leave') return await this.handleLeave(request, cors, code);
      return errResp(cors, 404, ERR.noRoute);
    } catch (e) {
      return errResp(cors, 500, ERR.server);
    }
  }

  /* ---------- 방 변경 핸들러 (모두 즉시 broadcast) ---------- */

  async handleCreate(request, cors) {
    const code = normalizeCode(request.headers.get('x-marble-code'));
    if (!code) return errResp(cors, 400, ERR.noCode);
    await this.ensureLoaded();
    if (this.room) return errResp(cors, 409, 'code_in_use');   // Worker 가 다른 코드로 재시도

    const body = await readBody(request);
    const hostName = cleanName(body.hostName, '플레이어 1');
    const hostColor = pickColor(body.hostColor, emptySeats(), 0);
    const hostToken = newToken();
    const now = Date.now();
    const room = {
      code: code,
      hostToken: hostToken,
      phase: 'lobby',
      length: normalizeLength(body.length),
      seq: 1,
      closed: false,
      seats: [{ name: hostName, color: hostColor, ai: false, isHost: true }, null, null, null],
      state: null,
      fx: [],
      fxSeq: 0,
      actions: [],
      playerSeatMap: emptySeats(),
      createdAt: now,
      updatedAt: now
    };
    await this.saveRoom(room);
    this.broadcast();
    return okResp(cors, { code: code, hostToken: hostToken, room: publicRoom(room) });
  }

  async handleJoin(request, cors, code) {
    const body = await readBody(request);
    const room = this.room;
    if (!room) return errResp(cors, 404, ERR.notFound);
    if (room.closed) return errResp(cors, 410, ERR.closed);
    if (room.phase !== 'lobby') return errResp(cors, 409, ERR.started);
    const free = findFreeSeat(room.seats);
    if (free < 0) return errResp(cors, 409, ERR.full);

    const name = cleanName(body.name, '플레이어 ' + (occupiedCount(room.seats) + 1));
    const color = pickColor(body.color, room.seats, free);
    const guestToken = newToken();
    room.seats[free] = { name: name, color: color, ai: false, isHost: false, token: guestToken };
    await this.saveRoom(room);
    this.broadcast();
    return okResp(cors, { seatIndex: free, guestToken: guestToken, room: publicRoom(room) });
  }

  requireHost(room, body, cors) {
    if (!body || body.hostToken !== room.hostToken) return errResp(cors, 403, ERR.notHost);
    return null;
  }

  async handleLobby(request, cors) {
    const body = await readBody(request);
    const room = this.room;
    if (!room) return errResp(cors, 404, ERR.notFound);
    if (room.closed) return errResp(cors, 410, ERR.closed);
    const denied = this.requireHost(room, body, cors);
    if (denied) return denied;
    if (room.phase !== 'lobby') return errResp(cors, 409, ERR.started);

    applySeatUpdate(room, body.seats);
    if (body.length != null) room.length = normalizeLength(body.length);
    await this.saveRoom(room);
    this.broadcast();
    return okResp(cors, { room: publicRoom(room) });
  }

  async handleStart(request, cors) {
    const body = await readBody(request);
    const room = this.room;
    if (!room) return errResp(cors, 404, ERR.notFound);
    if (room.closed) return errResp(cors, 410, ERR.closed);
    const denied = this.requireHost(room, body, cors);
    if (denied) return denied;
    if (room.phase !== 'lobby') return errResp(cors, 409, ERR.started);

    const st = body.state;
    if (!st || typeof st !== 'object' || !Array.isArray(st.players) || !st.players.length) return errResp(cors, 400, ERR.badState);

    const map = normalizeSeatMap(body.playerSeatMap, room.seats, st.players.length);
    room.playerSeatMap = map;
    for (let i = 0; i < 4; i++) {
      const s = room.seats[i];
      if (s && s.token) {
        if (map[i] != null) s.playerId = map[i];
        else delete s.playerId;
      }
    }
    room.phase = 'playing';
    room.state = st;
    room.fx = [];
    room.fxSeq = Number(st.seq) || 0;
    room.actions = [];
    await this.saveRoom(room);
    this.broadcast();
    return okResp(cors, { room: publicRoom(room) });
  }

  async handleState(request, cors) {
    const body = await readBody(request);
    const room = this.room;
    if (!room) return errResp(cors, 404, ERR.notFound);
    if (room.closed) return errResp(cors, 410, ERR.closed);
    const denied = this.requireHost(room, body, cors);
    if (denied) return denied;
    if (room.phase !== 'playing') return errResp(cors, 409, ERR.notStarted);

    const st = body.state;
    if (!st || typeof st !== 'object' || !Array.isArray(st.players)) return errResp(cors, 400, ERR.badState);

    // 늦게 도착한 옛 상태가 최신 상태를 덮어쓰지 않도록 막는다.
    const nextSeq = Number(st.seq);
    const curSeq = room.state ? Number(room.state.seq) : -1;
    if (Number.isFinite(nextSeq) && Number.isFinite(curSeq) && nextSeq < curSeq) {
      return okResp(cors, { ignored: true, room: publicRoom(room) });
    }

    room.state = st;
    room.fx = Array.isArray(body.fx) ? body.fx.slice(0, MAX_FX) : [];
    room.fxSeq = Number.isFinite(nextSeq) ? nextSeq : 0;
    if (Array.isArray(body.ackActionIds) && body.ackActionIds.length) {
      const ack = {};
      for (let i = 0; i < body.ackActionIds.length; i++) ack[String(body.ackActionIds[i])] = true;
      room.actions = (Array.isArray(room.actions) ? room.actions : []).filter(function (a) { return a && !ack[String(a.id)]; });
    }
    await this.saveRoom(room);
    this.broadcast();
    return okResp(cors, { room: publicRoom(room) });
  }

  async handleAction(request, cors) {
    const body = await readBody(request);
    const room = this.room;
    if (!room) return errResp(cors, 404, ERR.notFound);
    if (room.closed) return errResp(cors, 410, ERR.closed);
    if (room.phase !== 'playing' || !room.state) return errResp(cors, 409, ERR.notStarted);

    const seatIndex = findGuestSeat(room, body.guestToken);
    if (seatIndex < 0) return errResp(cors, 403, ERR.noSeat);
    const seat = room.seats[seatIndex];
    const pid = seat.playerId != null ? seat.playerId : (room.playerSeatMap ? room.playerSeatMap[seatIndex] : null);
    if (pid == null || pid !== body.playerId) return errResp(cors, 403, ERR.forbidden);

    const st = room.state;
    const seq = Number(st.seq) || 0;
    if (st.over) return errResp(cors, 409, ERR.over, { stale: true, seq: seq });
    const cur = Array.isArray(st.players) ? st.players[st.turnIndex] : null;
    if (!cur || cur.id !== pid) return errResp(cors, 409, ERR.notTurn, { stale: true, seq: seq });
    if (Number(body.baseSeq) !== seq) return errResp(cors, 409, ERR.stale, { stale: true, seq: seq });

    const action = body.action;
    if (!action || typeof action !== 'object' || typeof action.type !== 'string') return errResp(cors, 400, ERR.badAction);

    const list = Array.isArray(room.actions) ? room.actions : [];
    // 네트워크 재시도로 같은 동작이 두 번 쌓이지 않게
    const dup = list.find(function (a) { return a && a.playerId === pid && a.baseSeq === seq; });
    if (dup) return okResp(cors, { actionId: dup.id, duplicate: true });

    const entry = { id: newActionId(), playerId: pid, baseSeq: seq, action: action, ts: Date.now() };
    list.push(entry);
    room.actions = list.length > MAX_ACTIONS ? list.slice(list.length - MAX_ACTIONS) : list;
    await this.saveRoom(room);
    this.broadcast();   // 방장 소켓에 actions 가 즉시 전달
    return okResp(cors, { actionId: entry.id, seq: seq });
  }

  async handleRematch(request, cors) {
    const body = await readBody(request);
    const room = this.room;
    if (!room) return errResp(cors, 404, ERR.notFound);
    if (room.closed) return errResp(cors, 410, ERR.closed);
    const denied = this.requireHost(room, body, cors);
    if (denied) return denied;

    applySeatUpdate(room, body.seats);
    if (body.length != null) room.length = normalizeLength(body.length);
    room.phase = 'lobby';
    room.state = null;
    room.fx = [];
    room.fxSeq = 0;
    room.actions = [];
    room.playerSeatMap = emptySeats();
    for (let i = 0; i < 4; i++) {
      const s = room.seats[i];
      if (s) delete s.playerId;
    }
    await this.saveRoom(room);
    this.broadcast();
    return okResp(cors, { room: publicRoom(room) });
  }

  async handleLeave(request, cors) {
    const body = await readBody(request);
    const token = String(body.token || '');
    const room = this.room;
    if (!room) return okResp(cors, { gone: true });

    if (token && token === room.hostToken) {
      room.closed = true;
      room.actions = [];
      await this.saveRoom(room, CLOSED_TTL);
      this.broadcast();
      this.closeAllSockets(1000, 'room-closed');
      return okResp(cors, { closed: true });
    }

    const idx = findGuestSeat(room, token);
    if (idx > 0) {
      room.seats[idx] = null;
      if (Array.isArray(room.playerSeatMap)) room.playerSeatMap[idx] = null;
      await this.saveRoom(room);
      this.broadcast();
      // 나간 게스트의 소켓은 정리
      const sockets = this.listSockets();
      for (let i = 0; i < sockets.length; i++) {
        const ws = sockets[i];
        const att = this.safeAttachment(ws);
        if (att && att.token === token) { try { ws.close(1000, 'left'); } catch (e) {} }
      }
      return okResp(cors, { left: true, room: publicRoom(room) });
    }
    return okResp(cors, { ignored: true });
  }
}

/* ============================================================================
   KV 폴백 (ROOM_DO 바인딩이 없을 때 — v1 worker.js 와 동일 동작)
   ========================================================================== */

async function kvLoadRoom(env, code) {
  let raw = null;
  try { raw = await env.ROOMS.get(ROOM_KEY + code); } catch (e) { return null; }
  if (!raw) return null;
  try {
    const room = JSON.parse(raw);
    return (room && typeof room === 'object' && room.code === code) ? room : null;
  } catch (e) {
    return null;
  }
}

async function kvSaveRoom(env, room, ttl) {
  room.updatedAt = Date.now();
  room.seq = (Number(room.seq) || 0) + 1;
  await env.ROOMS.put(ROOM_KEY + room.code, JSON.stringify(room), { expirationTtl: ttl || ROOM_TTL });
  return room;
}

async function kvCreateRoom(request, env, cors) {
  const body = await readBody(request);
  let code = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    const c = randomCode();
    const existing = await kvLoadRoom(env, c);
    if (!existing) { code = c; break; }
  }
  if (!code) return errResp(cors, 503, ERR.noCode);

  const hostName = cleanName(body.hostName, '플레이어 1');
  const hostColor = pickColor(body.hostColor, emptySeats(), 0);
  const hostToken = newToken();
  const room = {
    code: code,
    hostToken: hostToken,
    phase: 'lobby',
    length: normalizeLength(body.length),
    seq: 1,
    closed: false,
    seats: [{ name: hostName, color: hostColor, ai: false, isHost: true }, null, null, null],
    state: null,
    fx: [],
    fxSeq: 0,
    actions: [],
    playerSeatMap: emptySeats(),
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
  await env.ROOMS.put(ROOM_KEY + code, JSON.stringify(room), { expirationTtl: ROOM_TTL });
  return okResp(cors, { code: code, hostToken: hostToken, room: publicRoom(room) });
}

async function kvGetRoom(env, code, url, cors) {
  const room = await kvLoadRoom(env, code);
  if (!room) return errResp(cors, 404, ERR.notFound);
  const token = String(url.searchParams.get('token') || '');
  const who = roleForToken(room, token);
  return jsonResp({
    ok: true,
    room: publicRoom(room),
    actions: who.role === 'host' && Array.isArray(room.actions) ? room.actions : [],
    you: { role: who.role, seatIndex: who.seatIndex }
  }, 200, cors);
}

async function kvJoinRoom(request, env, code, cors) {
  const body = await readBody(request);
  const room = await kvLoadRoom(env, code);
  if (!room) return errResp(cors, 404, ERR.notFound);
  if (room.closed) return errResp(cors, 410, ERR.closed);
  if (room.phase !== 'lobby') return errResp(cors, 409, ERR.started);
  const free = findFreeSeat(room.seats);
  if (free < 0) return errResp(cors, 409, ERR.full);

  const name = cleanName(body.name, '플레이어 ' + (occupiedCount(room.seats) + 1));
  const color = pickColor(body.color, room.seats, free);
  const guestToken = newToken();
  room.seats[free] = { name: name, color: color, ai: false, isHost: false, token: guestToken };
  await kvSaveRoom(env, room);
  return okResp(cors, { seatIndex: free, guestToken: guestToken, room: publicRoom(room) });
}

function kvRequireHost(room, body, cors) {
  if (!body || body.hostToken !== room.hostToken) return errResp(cors, 403, ERR.notHost);
  return null;
}

async function kvLobby(request, env, code, cors) {
  const body = await readBody(request);
  const room = await kvLoadRoom(env, code);
  if (!room) return errResp(cors, 404, ERR.notFound);
  if (room.closed) return errResp(cors, 410, ERR.closed);
  const denied = kvRequireHost(room, body, cors);
  if (denied) return denied;
  if (room.phase !== 'lobby') return errResp(cors, 409, ERR.started);

  applySeatUpdate(room, body.seats);
  if (body.length != null) room.length = normalizeLength(body.length);
  await kvSaveRoom(env, room);
  return okResp(cors, { room: publicRoom(room) });
}

async function kvStart(request, env, code, cors) {
  const body = await readBody(request);
  const room = await kvLoadRoom(env, code);
  if (!room) return errResp(cors, 404, ERR.notFound);
  if (room.closed) return errResp(cors, 410, ERR.closed);
  const denied = kvRequireHost(room, body, cors);
  if (denied) return denied;
  if (room.phase !== 'lobby') return errResp(cors, 409, ERR.started);

  const st = body.state;
  if (!st || typeof st !== 'object' || !Array.isArray(st.players) || !st.players.length) return errResp(cors, 400, ERR.badState);

  const map = normalizeSeatMap(body.playerSeatMap, room.seats, st.players.length);
  room.playerSeatMap = map;
  for (let i = 0; i < 4; i++) {
    const s = room.seats[i];
    if (s && s.token) {
      if (map[i] != null) s.playerId = map[i];
      else delete s.playerId;
    }
  }
  room.phase = 'playing';
  room.state = st;
  room.fx = [];
  room.fxSeq = Number(st.seq) || 0;
  room.actions = [];
  await kvSaveRoom(env, room);
  return okResp(cors, { room: publicRoom(room) });
}

async function kvState(request, env, code, cors) {
  const body = await readBody(request);
  const room = await kvLoadRoom(env, code);
  if (!room) return errResp(cors, 404, ERR.notFound);
  if (room.closed) return errResp(cors, 410, ERR.closed);
  const denied = kvRequireHost(room, body, cors);
  if (denied) return denied;
  if (room.phase !== 'playing') return errResp(cors, 409, ERR.notStarted);

  const st = body.state;
  if (!st || typeof st !== 'object' || !Array.isArray(st.players)) return errResp(cors, 400, ERR.badState);

  const nextSeq = Number(st.seq);
  const curSeq = room.state ? Number(room.state.seq) : -1;
  if (Number.isFinite(nextSeq) && Number.isFinite(curSeq) && nextSeq < curSeq) {
    return okResp(cors, { ignored: true, room: publicRoom(room) });
  }

  room.state = st;
  room.fx = Array.isArray(body.fx) ? body.fx.slice(0, MAX_FX) : [];
  room.fxSeq = Number.isFinite(nextSeq) ? nextSeq : 0;
  if (Array.isArray(body.ackActionIds) && body.ackActionIds.length) {
    const ack = {};
    for (let i = 0; i < body.ackActionIds.length; i++) ack[String(body.ackActionIds[i])] = true;
    room.actions = (Array.isArray(room.actions) ? room.actions : []).filter(function (a) { return a && !ack[String(a.id)]; });
  }
  await kvSaveRoom(env, room);
  return okResp(cors, { room: publicRoom(room) });
}

async function kvAction(request, env, code, cors) {
  const body = await readBody(request);
  const room = await kvLoadRoom(env, code);
  if (!room) return errResp(cors, 404, ERR.notFound);
  if (room.closed) return errResp(cors, 410, ERR.closed);
  if (room.phase !== 'playing' || !room.state) return errResp(cors, 409, ERR.notStarted);

  const seatIndex = findGuestSeat(room, body.guestToken);
  if (seatIndex < 0) return errResp(cors, 403, ERR.noSeat);
  const seat = room.seats[seatIndex];
  const pid = seat.playerId != null ? seat.playerId : (room.playerSeatMap ? room.playerSeatMap[seatIndex] : null);
  if (pid == null || pid !== body.playerId) return errResp(cors, 403, ERR.forbidden);

  const st = room.state;
  const seq = Number(st.seq) || 0;
  if (st.over) return errResp(cors, 409, ERR.over, { stale: true, seq: seq });
  const cur = Array.isArray(st.players) ? st.players[st.turnIndex] : null;
  if (!cur || cur.id !== pid) return errResp(cors, 409, ERR.notTurn, { stale: true, seq: seq });
  if (Number(body.baseSeq) !== seq) return errResp(cors, 409, ERR.stale, { stale: true, seq: seq });

  const action = body.action;
  if (!action || typeof action !== 'object' || typeof action.type !== 'string') return errResp(cors, 400, ERR.badAction);

  const list = Array.isArray(room.actions) ? room.actions : [];
  const dup = list.find(function (a) { return a && a.playerId === pid && a.baseSeq === seq; });
  if (dup) return okResp(cors, { actionId: dup.id, duplicate: true });

  const entry = { id: newActionId(), playerId: pid, baseSeq: seq, action: action, ts: Date.now() };
  list.push(entry);
  room.actions = list.length > MAX_ACTIONS ? list.slice(list.length - MAX_ACTIONS) : list;
  await kvSaveRoom(env, room);
  return okResp(cors, { actionId: entry.id, seq: seq });
}

async function kvRematch(request, env, code, cors) {
  const body = await readBody(request);
  const room = await kvLoadRoom(env, code);
  if (!room) return errResp(cors, 404, ERR.notFound);
  if (room.closed) return errResp(cors, 410, ERR.closed);
  const denied = kvRequireHost(room, body, cors);
  if (denied) return denied;

  applySeatUpdate(room, body.seats);
  if (body.length != null) room.length = normalizeLength(body.length);
  room.phase = 'lobby';
  room.state = null;
  room.fx = [];
  room.fxSeq = 0;
  room.actions = [];
  room.playerSeatMap = emptySeats();
  for (let i = 0; i < 4; i++) {
    const s = room.seats[i];
    if (s) delete s.playerId;
  }
  await kvSaveRoom(env, room);
  return okResp(cors, { room: publicRoom(room) });
}

async function kvLeave(request, env, code, cors) {
  const body = await readBody(request);
  const token = String(body.token || '');
  const room = await kvLoadRoom(env, code);
  if (!room) return okResp(cors, { gone: true });

  if (token && token === room.hostToken) {
    room.closed = true;
    room.actions = [];
    await kvSaveRoom(env, room, CLOSED_TTL);
    return okResp(cors, { closed: true });
  }

  const idx = findGuestSeat(room, token);
  if (idx > 0) {
    room.seats[idx] = null;
    if (Array.isArray(room.playerSeatMap)) room.playerSeatMap[idx] = null;
    await kvSaveRoom(env, room);
    return okResp(cors, { left: true, room: publicRoom(room) });
  }
  return okResp(cors, { ignored: true });
}

/* ============================================================================
   Worker 라우터
   ========================================================================== */

async function routeToDO(request, env, url, path, cors) {
  if (path === '/rooms') {
    if (request.method !== 'POST') return errResp(cors, 405, ERR.badMethod);
    let bodyText = '';
    try { bodyText = await request.text(); } catch (e) { bodyText = ''; }
    for (let attempt = 0; attempt < 8; attempt++) {
      const code = randomCode();
      const id = env.ROOM_DO.idFromName(code);
      const stub = env.ROOM_DO.get(id);
      const headers = new Headers();
      headers.set('Content-Type', 'application/json');
      headers.set('x-marble-code', code);
      const origin = request.headers.get('Origin');
      if (origin) headers.set('Origin', origin);
      const internal = new Request('https://room-do.internal/__do/create', { method: 'POST', headers: headers, body: bodyText });
      const resp = await stub.fetch(internal);
      if (resp && resp.status === 409) continue;   // 그 코드가 이미 사용 중 → 다른 코드로 재시도
      return resp;
    }
    return errResp(cors, 503, ERR.noCode);
  }

  const m = /^\/rooms\/([A-Za-z0-9]{4})(?:\/(join|lobby|start|state|action|rematch|leave|ws))?$/.exec(path);
  if (!m) return errResp(cors, 404, ERR.noRoute);
  const code = m[1].toUpperCase();
  const sub = m[2] || '';
  if (!sub || sub === 'ws') {
    if (request.method !== 'GET') return errResp(cors, 405, ERR.badMethod);
  } else if (request.method !== 'POST') {
    return errResp(cors, 405, ERR.badMethod);
  }
  const id = env.ROOM_DO.idFromName(code);
  const stub = env.ROOM_DO.get(id);
  return await stub.fetch(request);
}

async function routeKV(request, env, url, path, cors) {
  if (path === '/rooms') {
    if (request.method !== 'POST') return errResp(cors, 405, ERR.badMethod);
    return await kvCreateRoom(request, env, cors);
  }
  const m = /^\/rooms\/([A-Za-z0-9]{4})(?:\/(join|lobby|start|state|action|rematch|leave|ws))?$/.exec(path);
  if (m) {
    const code = m[1].toUpperCase();
    const sub = m[2] || '';
    if (!sub) {
      if (request.method !== 'GET') return errResp(cors, 405, ERR.badMethod);
      return await kvGetRoom(env, code, url, cors);
    }
    if (sub === 'ws') {
      // ROOM_DO 가 없으면 실시간 WebSocket 은 제공되지 않는다 (클라이언트는 KV 폴링으로 폴백)
      return errResp(cors, 503, ERR.noDo);
    }
    if (request.method !== 'POST') return errResp(cors, 405, ERR.badMethod);
    if (sub === 'join') return await kvJoinRoom(request, env, code, cors);
    if (sub === 'lobby') return await kvLobby(request, env, code, cors);
    if (sub === 'start') return await kvStart(request, env, code, cors);
    if (sub === 'state') return await kvState(request, env, code, cors);
    if (sub === 'action') return await kvAction(request, env, code, cors);
    if (sub === 'rematch') return await kvRematch(request, env, code, cors);
    if (sub === 'leave') return await kvLeave(request, env, code, cors);
  }
  return errResp(cors, 404, ERR.noRoute);
}

export default {
  async fetch(request, env) {
    const cors = corsFor(request);
    let url;
    try { url = new URL(request.url); } catch (e) { return errResp(cors, 400, ERR.noRoute); }

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    let path = url.pathname || '/';
    if (path.length > 1) path = path.replace(/\/+$/, '');

    try {
      if (path === '/health' || path === '/') {
        if (request.method !== 'GET') return errResp(cors, 405, ERR.badMethod);
        const hasDo = Boolean(env && env.ROOM_DO);
        return okResp(cors, {
          service: 'marble-relay',
          hasKv: Boolean(env && env.ROOMS),
          hasDo: hasDo,
          ws: hasDo,
          version: VERSION
        });
      }

      const hasDo = Boolean(env && env.ROOM_DO);
      if (hasDo) return await routeToDO(request, env, url, path, cors);
      if (!env || !env.ROOMS) return errResp(cors, 500, ERR.noKv);
      return await routeKV(request, env, url, path, cors);
    } catch (e) {
      return errResp(cors, 500, ERR.server);
    }
  }
};
