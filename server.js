const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { Chess } = require('chess.js');
const { Tournament, FORMATS } = require('./tournament');
const { think, acceptsDraw, LEVELS } = require('./engine');

const PORT = process.env.PORT || 3000;
const TABLES = 5;
const ROOM_SIZE = 10;
const MAX_ROOMS = 100;
const GRACE_MS = Number(process.env.GRACE_MS) || 60000;       // seat held after a disconnect
const ROOM_IDLE_MS = Number(process.env.ROOM_IDLE_MS) || 600000; // empty rooms close after 10 minutes
const CLOCKS = { none: null, '3+2': [3, 2], '5+0': [5, 0], '10+0': [10, 0], '15+10': [15, 10], '30+0': [30, 0] };
const VARIANTS = { standard: 'Standard', hill: 'King of the Hill', three: 'Three-check' };
const HILL = ['d4', 'e4', 'd5', 'e5'];
const ICE = [{ urls: 'stun:stun.l.google.com:19302' }];
if (process.env.TURN_URL) ICE.push({ urls: process.env.TURN_URL, username: process.env.TURN_USER, credential: process.env.TURN_PASS });

const users = new Map(); // secret key -> { name, pid, avatar, image, room, sockets, timer }
const rooms = new Map();
let nextPid = 1, nextRoom = 1, nextSid = 1;

const newTable = (tc = 'none', variant = 'standard') => {
  const ms = CLOCKS[tc] ? CLOCKS[tc][0] * 60000 : 0;
  return { chess: new Chess(), w: null, b: null, last: null, resigned: null, flag: null, agreed: false, won: null,
    tc, variant, clock: { w: ms, b: ms }, since: null, checks: { w: 0, b: 0 }, offer: null, pre: {} };
};
function makeRoom(name) {
  const room = { id: nextRoom++, name, admin: null, banned: new Set(), bg: null, tables: Array.from({ length: TABLES }, () => newTable()), tour: null, chats: new Map(), emptySince: Date.now() };
  rooms.set(room.id, room);
  return room;
}
const MAIN = makeRoom('Main');

const isBot = x => typeof x === 'string' && x.startsWith('bot:');
const nameOf = (room, x) => isBot(x) ? `Computer (${x.slice(4)})` : users.get(x)?.name || room.tour?.names.get(x) || 'Player';
const members = room => [...users].filter(([, u]) => u.room === room.id);
const running = room => !!(room.tour?.engine && !room.tour.engine.over);
const competing = (room, id) => running(room) && !!room.tour.engine.players.get(id)?.in;

// ---------- board rules ----------
const timeLeft = (t, c) => t.clock[c] - (t.since && t.chess.turn() === c ? Date.now() - t.since : 0);
function stopClock(t) {
  if (!t.since) return;
  t.clock[t.chess.turn()] = Math.max(0, timeLeft(t, t.chess.turn()));
  t.since = null;
}
const other = c => (c === 'w' ? 'b' : 'w');
const colour = c => (c === 'w' ? 'White' : 'Black');

// Returns { winner: 'w' | 'b' | null, text } once the game has ended, otherwise null.
function outcome(t) {
  const c = t.chess;
  const win = (w, text) => ({ winner: w, text: `${colour(w)} wins ${text}` });
  const draw = text => ({ winner: null, text });
  if (t.won) return win(t.won.colour, t.won.why);
  if (t.resigned) return win(other(t.resigned), 'by resignation');
  if (t.agreed) return draw('Draw agreed');
  if (t.flag) {
    const w = other(t.flag);
    const bare = c.board().flat().filter(p => p && p.color === w).length === 1;
    return bare && t.variant !== 'hill' ? draw('Draw: time ran out') : win(w, 'on time');
  }
  if (c.isCheckmate()) return win(other(c.turn()), 'by checkmate');
  if (c.isStalemate()) return draw('Draw by stalemate');
  if (c.isThreefoldRepetition()) return draw('Draw by repetition');
  if (c.isDrawByFiftyMoves()) return draw('Draw by the 50-move rule');
  // In the variants a lone minor piece can still win, so only two bare kings are a dead draw.
  const pieces = c.board().flat().filter(Boolean).length;
  if (t.variant === 'standard' ? c.isInsufficientMaterial() : t.variant === 'three' && pieces === 2) return draw('Draw: not enough pieces');
  return null;
}

function doMove(t, from, to, promotion) {
  const side = t.chess.turn();
  if (t.since && timeLeft(t, side) <= 0) { t.flag = side; stopClock(t); return false; }
  const left = timeLeft(t, side);
  let mv;
  try { mv = t.chess.move({ from, to, promotion: promotion || 'q' }); } catch { return false; }
  t.last = { from: mv.from, to: mv.to };
  if (t.offer && t.offer !== side) t.offer = null; // moving declines the opponent's draw offer
  if (t.variant === 'hill' && mv.piece === 'k' && HILL.includes(mv.to)) t.won = { colour: side, why: 'by reaching the centre' };
  if (t.variant === 'three' && t.chess.inCheck() && ++t.checks[side] >= 3) t.won = { colour: side, why: 'with a third check' };
  if (CLOCKS[t.tc]) {
    if (t.since) t.clock[side] = left + CLOCKS[t.tc][1] * 1000;
    t.since = outcome(t) ? null : Date.now();
  }
  return true;
}

// Plays a stored premove, if it is still legal.
function runPremove(t) {
  if (outcome(t)) { t.pre = {}; return; }
  const side = t.chess.turn(), p = t.pre[side];
  if (!p) return;
  delete t.pre[side];
  if (doMove(t, p.from, p.to)) runPremove(t);
}

function botTurn(room, i) {
  const t = room.tables[i], side = t.chess.turn();
  if (!isBot(t[side]) || !t.w || !t.b || outcome(t) || t.thinking) return;
  t.thinking = true;
  const fen = t.chess.fen();
  think(fen, t[side].slice(4)).then(move => setTimeout(() => {
    t.thinking = false;
    if (room.tables[i] !== t || t.chess.fen() !== fen || outcome(t) || !move) return;
    if (doMove(t, move.from, move.to, move.promotion)) runPremove(t);
    broadcast(room);
  }, 400));
}

// ---------- tournaments ----------
function seatMatches(room) {
  const tour = room.tour, tables = room.tables;
  if (!tour?.engine) return;
  const e = tour.engine;
  tables.forEach((t, i) => { if (t.match && !t.done && !e.matches.has(t.match)) tables[i] = newTable(); });
  for (const m of e.matches.values()) {
    if (tables.some(t => t.match === m.id && !t.done)) continue;
    tables.forEach((t, i) => { if (t.done && [t.w, t.b].some(x => x === m.white || x === m.black)) tables[i] = newTable(); });
    let i = tables.findIndex(t => !t.w && !t.b);
    if (i < 0) i = tables.findIndex(t => t.done);
    if (i < 0) i = tables.findIndex(t => [t.w, t.b].some(isBot)); // a tournament outranks practice games
    if (i < 0) continue;
    const t = (tables[i] = newTable(m.replay ? '3+2' : tour.tc, tour.variant));
    Object.assign(t, { w: m.white, b: m.black, match: m.id, final: m.final, since: Date.now() });
  }
}

function advance(room) {
  if (!room.tour?.engine) return;
  for (let again = true; again;) {
    again = false;
    for (const t of room.tables) {
      if (!t.match || t.done) continue;
      const o = outcome(t);
      if (!o) continue;
      t.done = true;
      stopClock(t);
      room.tour.engine.report(t.match, o.winner ? t[o.winner] : null);
      again = true;
    }
    seatMatches(room);
  }
}

function tourView(room, id) {
  const tour = room.tour;
  if (!tour) return null;
  const e = tour.engine, offer = e?.offers.get(id);
  let champion = null;
  if (e?.champion) champion = e.teams
    ? `Team ${e.winningTeam ? 'B' : 'A'} (${e.teams[e.winningTeam].map(x => nameOf(room, x)).join(', ')})`
    : nameOf(room, e.champion);
  return {
    phase: !e ? 'open' : e.over ? 'done' : 'running',
    format: tour.format, tc: tour.tc, variant: tour.variant, minutes: tour.minutes,
    host: nameOf(room, tour.host), isHost: tour.host === id,
    joined: e ? !!e.players.get(id)?.in : tour.ids.includes(id),
    champion, final: !!e?.finalStage,
    round: e?.rounds ? `Round ${e.round} of ${e.rounds}` : null,
    teamScore: e?.teams ? e.score.map(n => n / 2) : null,
    endsIn: e?.ends ? Math.max(0, e.ends - Date.now()) : null,
    players: tour.ids.map(x => {
      const p = e?.players.get(x);
      let note = '';
      if (p) {
        if (!p.in) note = 'out';
        else if (tour.format === 'lives') note = '♥'.repeat(p.lives);
        else if (tour.format === 'bounty' || tour.format === 'arena') note = p.points + ' pts';
        else if (tour.format === 'roundrobin' || tour.format === 'swiss') note = p.points / 2 + ' pts';
        else if (tour.format === 'team') note = 'team ' + (e.teams[0].includes(x) ? 'A' : 'B');
        else if (tour.format === 'king') note = p.streak + ' in a row';
        else note = e.sitting === x ? 'free pass' : '';
      }
      return { name: nameOf(room, x), note };
    }),
    pick: offer ? { left: Math.max(0, offer - Date.now()), options: e.options(id).map(x => ({ pid: users.get(x)?.pid, name: nameOf(room, x) })) } : null
  };
}

function tourAction(room, id, m, fail) {
  const tour = room.tour;
  if (m.action === 'create') {
    if (running(room)) return fail('A tournament is already running in this room.');
    if (tour && !tour.engine) return;
    room.tables.forEach((t, i) => { if (t.match) room.tables[i] = newTable(); });
    room.tour = { format: Object.hasOwn(FORMATS, m.format) ? m.format : 'knockout', tc: '5+0', variant: 'standard', minutes: 30,
      host: id, ids: [id], engine: null, names: new Map([[id, users.get(id).name]]) };
    return;
  }
  if (!tour) return;
  const open = !tour.engine, host = tour.host === id;
  if (m.action === 'set' && open && host) {
    if (Object.hasOwn(FORMATS, m.format)) tour.format = m.format;
    if (Object.hasOwn(CLOCKS, m.tc) && m.tc !== 'none') tour.tc = m.tc;
    if (Object.hasOwn(VARIANTS, m.variant)) tour.variant = m.variant;
    if ([15, 30, 45, 60].includes(m.minutes)) tour.minutes = m.minutes;
  } else if (m.action === 'join' && open && !tour.ids.includes(id)) {
    if (tour.ids.length >= ROOM_SIZE) return fail('The tournament is full.');
    tour.ids.push(id);
    tour.names.set(id, users.get(id).name);
  } else if (m.action === 'withdraw') {
    quitTournament(room, id);
  } else if (m.action === 'start' && open && host) {
    if (tour.ids.length < 4) return fail('At least 4 players are needed.');
    for (const x of tour.ids) leaveSeats(room, x, true);
    tour.engine = new Tournament(tour.format, tour.ids, { minutes: tour.minutes });
  } else if (m.action === 'cancel' && host) {
    room.tables.forEach((t, i) => { if (t.match) room.tables[i] = newTable(); });
    room.tour = null;
  } else if (m.action === 'pick' && running(room)) {
    const opponent = [...users].find(([, u]) => u.pid === m.pid)?.[0];
    if (!opponent || !tour.engine.pick(id, opponent)) fail('That player is no longer available.');
  }
}

function quitTournament(room, id) {
  const tour = room.tour;
  if (!tour) return;
  if (!tour.engine) {
    tour.ids = tour.ids.filter(x => x !== id);
    if (!tour.ids.length) room.tour = null;
    else if (tour.host === id) tour.host = tour.ids[0];
    return;
  }
  if (tour.host === id) tour.host = tour.engine.alive().find(x => x !== id) || id;
  const t = room.tables.find(t => t.match && !t.done && (t.w === id || t.b === id));
  if (t) { t.resigned = t.w === id ? 'w' : 'b'; stopClock(t); }
  advance(room);
  tour.engine.withdraw(id);
}

// ---------- seats, rooms, messages ----------
function leaveSeats(room, id, forTournament) {
  room.tables.forEach((t, i) => {
    const side = t.w === id ? 'w' : t.b === id ? 'b' : null;
    if (!side) return;
    if (t.match) { if (!forTournament) t[side] = null; return; }
    if (t.w && t.b && t.last && !outcome(t)) { t.resigned = side; stopClock(t); } // leaving mid-game resigns
    t[side] = null;
    t.offer = null;
    t.pre = {};
    const rest = t.w || t.b;
    if (!rest || isBot(rest)) room.tables[i] = newTable();
    else if (outcome(t)) room.tables[i] = Object.assign(newTable(t.tc, t.variant), { w: t.w, b: t.b });
  });
}

function exitRoom(id) {
  const u = users.get(id);
  const room = u && rooms.get(u.room);
  if (!room) return;
  quitTournament(room, id);
  leaveSeats(room, id);
  for (const ws of u.sockets) { leaveVoice(ws); ws.view = null; }
  u.room = null;
  if (room.admin === id) room.admin = members(room)[0]?.[0] || null; // pass the role on
  broadcast(room);
}

const send = (ws, o) => ws.readyState === 1 && ws.send(JSON.stringify(o));
const socketsIn = (room, view) => members(room).flatMap(([, u]) => [...u.sockets]).filter(ws => ws.view === view);
const inVoice = key => [...wss.clients].filter(c => c.voice === key);
const voiceKey = ws => `${users.get(ws.id)?.room}:${ws.view}`;
function voiceList(key) {
  const peers = inVoice(key).map(c => ({ sid: c.sid, name: users.get(c.id)?.name }));
  for (const c of wss.clients) if (c.id && voiceKey(c) === key) send(c, { type: 'voicelist', peers });
}
function leaveVoice(ws) {
  const key = ws.voice;
  if (!key) return;
  ws.voice = null;
  voiceList(key);
}

function sendRooms() {
  const list = [...rooms.values()].map(r => ({ id: r.id, name: r.name, n: members(r).length, tour: running(r) }));
  for (const [, u] of users) if (!u.room) for (const ws of u.sockets) send(ws, { type: 'rooms', rooms: list, name: u.name });
}

const person = (room, x) => {
  if (!x) return null;
  if (isBot(x)) return { name: nameOf(room, x), online: true, avatar: '🤖', bot: true };
  const u = users.get(x);
  return u ? { name: u.name, online: u.sockets.size > 0, avatar: u.avatar, pid: u.pid } : { name: nameOf(room, x), online: false, avatar: '' };
};

function snapshot(room) {
  return room.tables.map(t => {
    const o = outcome(t);
    return {
      fen: t.chess.fen(), turn: t.chess.turn(), last: t.last, over: o?.text || null, check: t.chess.inCheck(),
      history: t.chess.history(), taken: taken(t.chess), score: material(t.chess), w: person(room, t.w), b: person(room, t.b), tc: t.tc, variant: t.variant,
      checks: t.checks, offer: t.offer, match: !!t.match, final: !!t.final,
      clock: CLOCKS[t.tc] ? { w: Math.max(0, timeLeft(t, 'w')), b: Math.max(0, timeLeft(t, 'b')), running: !!t.since } : null,
      moves: o ? [] : t.chess.moves({ verbose: true }).map(m => ({ from: m.from, to: m.to, promotion: m.promotion }))
    };
  });
}

// Which pieces each side has captured, and who is ahead on the board (pawn = 1).
const taken = chess => {
  const out = { w: [], b: [] };
  for (const m of chess.history({ verbose: true })) if (m.captured) out[m.color].push(m.captured);
  return out;
};
const VALUES = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
const material = chess => chess.board().flat().reduce((n, p) => (p ? n + (p.color === 'w' ? 1 : -1) * VALUES[p.type] : n), 0); // + means White is ahead

function broadcast(room) {
  if (!rooms.has(room.id)) return;
  advance(room);
  const tables = snapshot(room);
  const here = members(room);
  const online = here.filter(([, u]) => u.sockets.size).map(([key, u]) => ({ name: u.name, avatar: u.avatar, pid: u.pid, admin: key === room.admin }));
  for (const [id, u] of here) {
    const mine = room.tables.map(t => (t.w === id ? 'w' : t.b === id ? 'b' : null));
    const pre = room.tables.map((t, i) => (mine[i] && t.pre[mine[i]]) || null);
    const msg = { type: 'state', room: { id: room.id, name: room.name, bg: room.bg?.url || null, admin: id === room.admin }, tables, mine, pre, online, name: u.name, tour: tourView(room, id) };
    for (const ws of u.sockets) send(ws, msg);
  }
  room.tables.forEach((_, i) => botTurn(room, i));
  sendRooms();
}

// Pictures are shrunk by the browser; anything that is not a small JPEG is refused.
function setAvatar(u, value) {
  const v = typeof value === 'string' ? value : '';
  const data = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]{100,20000})$/.exec(v);
  if (data) {
    const image = Buffer.from(data[1], 'base64');
    if (image[0] === 0xff && image[1] === 0xd8) {
      u.image = image;
      u.avatar = `/avatar/${u.pid}?v=${crypto.createHash('sha1').update(image).digest('hex').slice(0, 8)}`;
      return;
    }
  }
  u.image = null;
  u.avatar = [...v].length <= 2 ? v : '';
}

const page = path.join(__dirname, 'public', 'index.html');
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return fs.createReadStream(page).pipe(res);
  }
  const bg = /^\/background\/(\d+)$/.exec(url);
  const picture = bg && rooms.get(Number(bg[1]))?.bg?.image;
  if (picture) {
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'max-age=3600' });
    return res.end(picture);
  }
  const m = /^\/avatar\/(\d+)$/.exec(url);
  const u = m && [...users.values()].find(x => x.pid === Number(m[1]));
  if (u?.image) {
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'max-age=3600' });
    return res.end(u.image);
  }
  res.writeHead(404);
  res.end('Not found');
});

const wss = new WebSocketServer({ server, maxPayload: 512 * 1024 });
wss.on('connection', ws => {
  Object.assign(ws, { sid: nextSid++, id: null, view: null, voice: null, sent: [], alive: true });
  ws.on('pong', () => (ws.alive = true));
  ws.on('error', () => {});
  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (m && typeof m === 'object') handle(ws, m);
  });
  ws.on('close', () => {
    const id = ws.id, u = users.get(id);
    leaveVoice(ws);
    if (!u) return;
    u.sockets.delete(ws);
    if (u.sockets.size) return;
    const room = rooms.get(u.room);
    const hold = room?.tour?.ids.includes(id) ? GRACE_MS * 3 : GRACE_MS;
    u.timer = setTimeout(() => { exitRoom(id); users.delete(id); sendRooms(); }, hold);
    if (room) broadcast(room);
  });
});

function handle(ws, m) {
  const fail = text => send(ws, { type: 'error', text });
  if (m.type !== 'background' && JSON.stringify(m).length > 64 * 1024) return;
  if (m.type === 'join') {
    if (ws.id) return;
    const name = String(m.name || '').replace(/\s+/g, ' ').trim().slice(0, 20);
    const key = String(m.key || '').slice(0, 64);
    if (!name || key.length < 16) return fail('Please enter a name.');
    const taken = /^computer/i.test(name) || [...users].some(([k, u]) => k !== key && u.name.toLowerCase() === name.toLowerCase());
    if (taken) return fail('That name is in use. Pick another.');
    const u = users.get(key) || { sockets: new Set(), pid: nextPid++, room: null };
    clearTimeout(u.timer);
    u.name = name;
    setAvatar(u, m.avatar);
    u.sockets.add(ws);
    users.set(key, u);
    ws.id = key;
    send(ws, { type: 'hello', sid: ws.sid, ice: ICE, clocks: Object.keys(CLOCKS), formats: FORMATS, variants: VARIANTS, levels: Object.keys(LEVELS) });
    const room = rooms.get(u.room);
    if (room) { room.tour?.names.has(key) && room.tour.names.set(key, name); return broadcast(room); }
    u.room = null;
    return sendRooms();
  }
  const id = ws.id, u = users.get(id);
  if (!u) return;

  if (m.type === 'enter' || m.type === 'create') {
    let room = m.type === 'enter' ? rooms.get(m.room) : null;
    if (m.type === 'create') {
      const name = String(m.name || '').replace(/\s+/g, ' ').trim().slice(0, 24);
      if (!name) return fail('Give the room a name.');
      if ([...rooms.values()].some(r => r.name.toLowerCase() === name.toLowerCase())) return fail('A room with that name exists.');
      if (rooms.size >= MAX_ROOMS) return fail('Too many rooms open. Join one of them.');
    } else if (!room) return fail('That room has closed.');
    if (room?.banned.has(id) || room?.banned.has(u.name.toLowerCase())) return fail('The admin has removed you from that room.');
    if (room && u.room !== room.id && members(room).length >= ROOM_SIZE) return fail('That room is full (10 people).');
    if (u.room && u.room !== room?.id) exitRoom(id);
    if (!room) room = makeRoom(String(m.name).replace(/\s+/g, ' ').trim().slice(0, 24));
    u.room = room.id;
    if (!room.admin && room !== MAIN) room.admin = id; // the creator, or the next to arrive if everyone left
    return broadcast(room);
  }
  if (m.type === 'exit') { exitRoom(id); return sendRooms(); }

  const room = rooms.get(u.room);
  if (!room) return;
  if (m.type === 'kick' || m.type === 'background') {
    if (room.admin !== id) return fail('Only the room admin can do that.');
    if (m.type === 'kick') {
      const found = members(room).find(([key, x]) => x.pid === m.pid && key !== id);
      if (!found) return;
      const [key, target] = found;
      room.banned.add(key);
      room.banned.add(target.name.toLowerCase());
      exitRoom(key);
      for (const c of target.sockets) send(c, { type: 'kicked', room: room.name });
      return sendRooms();
    }
    if (m.image === null) room.bg = null;
    else {
      const data = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]{100,400000})$/.exec(String(m.image));
      const image = data && Buffer.from(data[1], 'base64');
      if (!image || image[0] !== 0xff || image[1] !== 0xd8) return fail('That picture could not be used.');
      const version = crypto.createHash('sha1').update(image).digest('hex').slice(0, 8);
      room.bg = { image, url: `/background/${room.id}?v=${version}` };
    }
    return broadcast(room);
  }
  if (m.type === 'view') {
    if (m.view !== 'lobby' && !(Number.isInteger(m.view) && m.view >= 0 && m.view < TABLES)) return;
    if (ws.voice && ws.voice !== `${room.id}:${m.view}`) leaveVoice(ws);
    ws.view = m.view;
    send(ws, { type: 'history', room: room.id, view: m.view, lines: room.chats.get(m.view) || [] });
    return voiceList(voiceKey(ws));
  }
  if (m.type === 'chat') {
    const text = String(m.text || '').trim().slice(0, 300);
    const now = Date.now();
    ws.sent = ws.sent.filter(x => now - x < 10000);
    if (!text || ws.view === null) return;
    if (ws.sent.length >= 8) return fail('Slow down a little.');
    ws.sent.push(now);
    const line = { name: u.name, avatar: u.avatar, text };
    room.chats.set(ws.view, [...(room.chats.get(ws.view) || []), line].slice(-50));
    for (const c of socketsIn(room, ws.view)) send(c, { type: 'chat', room: room.id, view: ws.view, line });
    return;
  }
  if (m.type === 'voice') {
    if (!m.on) return leaveVoice(ws);
    if (ws.voice || ws.view === null) return;
    const key = voiceKey(ws), peers = inVoice(key);
    if (peers.length >= 8) return fail('The call is full (8 people).');
    ws.voice = key;
    send(ws, { type: 'peers', sids: peers.map(c => c.sid) });
    return voiceList(key);
  }
  if (m.type === 'signal') {
    const to = ws.voice && inVoice(ws.voice).find(c => c.sid === m.to);
    if (to) send(to, { type: 'signal', from: ws.sid, data: m.data });
    return;
  }
  if (m.type === 'tour') { tourAction(room, id, m, fail); return broadcast(room); }

  const i = m.table, t = room.tables[i];
  if (!Number.isInteger(i) || !t) return;
  const side = t.w === id ? 'w' : t.b === id ? 'b' : null;
  const o = outcome(t);
  const playing = !!(t.w && t.b && !o);
  const inGame = playing && (!!t.last || !!t.match);

  if (['sit', 'bot', 'leave', 'set', 'new'].includes(m.type) && (competing(room, id) || (t.match && !t.done))) {
    return fail('Not available during a tournament.');
  }
  if (m.type === 'sit' || m.type === 'bot') {
    if (room.tables.some(x => (x.w === id || x.b === id) && !x.done)) return fail('You already have a seat. Leave it first.');
    let table = t;
    if (table.done) table = room.tables[i] = newTable();
    if (table.w && table.b) return fail('That table is full.');
    if (m.type === 'bot') {
      if (table.w || table.b) return fail('Someone is waiting at that table.');
      if (!Object.hasOwn(LEVELS, m.level)) return;
      table.variant = 'standard';
      table.w = id;
      table.b = 'bot:' + m.level;
    } else table[table.w ? 'b' : 'w'] = id;
    // Colours are drawn at random once both players are there.
    if (table.w && table.b && Math.random() < 0.5) [table.w, table.b] = [table.b, table.w];
  } else if (m.type === 'leave' && side) {
    if (inGame) return fail('Resign first, then leave.');
    leaveSeats(room, id);
  } else if (m.type === 'set' && side && !t.last) {
    const tc = Object.hasOwn(CLOCKS, m.tc) ? m.tc : t.tc;
    const variant = Object.hasOwn(VARIANTS, m.variant) && !isBot(t.w) && !isBot(t.b) ? m.variant : t.variant;
    room.tables[i] = Object.assign(newTable(tc, variant), { w: t.w, b: t.b });
  } else if (m.type === 'new' && side && o && !t.match) {
    room.tables[i] = Object.assign(newTable(t.tc, t.variant), { w: t.b, b: t.w }); // rematch, colours swapped
  } else if (m.type === 'resign' && side && playing) {
    t.resigned = side;
    stopClock(t);
  } else if (m.type === 'draw' && side && playing && t.last) {
    const opponent = t[other(side)];
    if (m.action === 'offer') {
      if (isBot(opponent)) {
        if (acceptsDraw(t.chess.fen(), other(side))) { t.agreed = true; stopClock(t); }
        else return fail('The computer declines the draw.');
      } else if (t.offer === other(side)) { t.agreed = true; stopClock(t); }
      else t.offer = side;
    } else if (m.action === 'accept' && t.offer === other(side)) { t.agreed = true; stopClock(t); }
    else if (m.action === 'decline' && t.offer === other(side)) t.offer = null;
    else return;
  } else if (m.type === 'move' && side === t.chess.turn() && playing) {
    if (!doMove(t, m.from, m.to, m.promotion) && !t.flag) return fail('Illegal move.');
    runPremove(t);
  } else if (m.type === 'premove' && side && playing) {
    const square = /^[a-h][1-8]$/;
    if (!square.test(m.from) || !square.test(m.to)) delete t.pre[side];
    else if (t.chess.turn() === side) { if (!doMove(t, m.from, m.to)) return broadcast(room); runPremove(t); } // it became my turn meanwhile
    else if (t.chess.get(m.from)?.color === side) t.pre[side] = { from: m.from, to: m.to };
  } else return;
  broadcast(room);
}

// Clocks running out, tournament deadlines and idle rooms.
setInterval(() => {
  for (const room of rooms.values()) {
    let changed = false;
    for (const t of room.tables) {
      if (t.since && timeLeft(t, t.chess.turn()) <= 0) { t.flag = t.chess.turn(); stopClock(t); changed = true; }
    }
    if (running(room)) {
      const e = room.tour.engine;
      const stamp = () => JSON.stringify([[...e.matches.keys()], [...e.offers], e.over]);
      const before = stamp();
      e.update();
      if (stamp() !== before) changed = true;
    }
    if (changed) broadcast(room);
    if (members(room).some(([, u]) => u.sockets.size)) room.emptySince = null;
    else if (!room.emptySince) room.emptySince = Date.now();
    else if (room !== MAIN && Date.now() - room.emptySince >= ROOM_IDLE_MS) {
      for (const [, u] of members(room)) u.room = null;
      rooms.delete(room.id);
      sendRooms();
    }
  }
}, 250);

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
}, 25000);

server.listen(PORT, () => console.log(`Chess tables on http://localhost:${PORT}`));
