const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const { Chess } = require('chess.js');
const { Tournament, FORMATS } = require('./tournament');

const PORT = process.env.PORT || 3000;
const TABLES = 5;
const GRACE_MS = Number(process.env.GRACE_MS) || 60000; // seat is held this long after a disconnect

const page = path.join(__dirname, 'public', 'index.html');
const server = http.createServer((req, res) => {
  if (req.url.split('?')[0] !== '/') { res.writeHead(404); return res.end('Not found'); }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  fs.createReadStream(page).pipe(res);
});

// [minutes, increment in seconds]; "none" means no clock
const CLOCKS = { none: null, '3+2': [3, 2], '5+0': [5, 0], '10+0': [10, 0], '15+10': [15, 10], '30+0': [30, 0] };
const newTable = (tc = 'none') => {
  const ms = CLOCKS[tc] ? CLOCKS[tc][0] * 60000 : 0;
  return { chess: new Chess(), w: null, b: null, last: null, resigned: null, flag: null,
    tc, clock: { w: ms, b: ms }, since: null };
};
const chats = new Map(); // room ('lobby' or table number) -> last 50 messages
const ICE = [{ urls: 'stun:stun.l.google.com:19302' }];
if (process.env.TURN_URL) ICE.push({ urls: process.env.TURN_URL, username: process.env.TURN_USER, credential: process.env.TURN_PASS });
const tables = Array.from({ length: TABLES }, () => newTable());
const users = new Map(); // id -> { name, sockets:Set, timer, pid }
let nextPid = 1;

// The tournament: null, or { format, tc, minutes, host, ids, engine, names }
let tour = null;
const running = () => !!(tour && tour.engine && !tour.engine.over);
const competing = id => running() && !!tour.engine.players.get(id)?.in;
const nameOf = id => users.get(id)?.name || tour?.names.get(id) || 'Player';

// Gives every pending tournament match a board.
function seatMatches() {
  if (!tour?.engine) return;
  const e = tour.engine;
  tables.forEach((t, i) => { // boards of cancelled matches
    if (t.match && !t.done && !e.matches.has(t.match)) tables[i] = newTable();
  });
  for (const m of e.matches.values()) {
    if (tables.some(t => t.match === m.id && !t.done)) continue;
    tables.forEach((t, i) => {
      if (t.done && [t.w, t.b].some(x => x === m.white || x === m.black)) tables[i] = newTable();
    });
    let i = tables.findIndex(t => !t.w && !t.b);
    if (i < 0) i = tables.findIndex(t => t.done);
    if (i < 0) continue; // waits for a free board
    const t = (tables[i] = newTable(m.replay ? '3+2' : tour.tc));
    Object.assign(t, { w: m.white, b: m.black, match: m.id, final: m.final, since: Date.now() });
  }
}

// Passes finished boards to the tournament, then seats whatever comes next.
function advance() {
  if (!tour?.engine) return;
  for (let again = true; again;) {
    again = false;
    tables.forEach(t => {
      if (!t.match || t.done || !result(t)) return;
      t.done = true;
      stopClock(t);
      const loser = t.resigned || t.flag || (t.chess.isCheckmate() ? t.chess.turn() : null);
      const drawn = !loser || result(t).startsWith('Draw');
      tour.engine.report(t.match, drawn ? null : loser === 'w' ? t.b : t.w);
      again = true;
    });
    seatMatches();
  }
}

function tourView(id) {
  if (!tour) return null;
  const e = tour.engine, mineP = e?.players.get(id), offer = e?.offers.get(id);
  return {
    phase: !e ? 'open' : e.over ? 'done' : 'running',
    format: tour.format, tc: tour.tc, minutes: tour.minutes,
    host: nameOf(tour.host), isHost: tour.host === id,
    joined: e ? !!mineP?.in : tour.ids.includes(id),
    champion: e?.champion ? nameOf(e.champion) : null,
    final: !!e?.finalStage,
    endsIn: e?.ends ? Math.max(0, e.ends - Date.now()) : null,
    players: tour.ids.map(x => {
      const p = e?.players.get(x);
      let note = '';
      if (p) {
        if (!p.in) note = 'out';
        else if (tour.format === 'lives') note = '♥'.repeat(p.lives);
        else if (tour.format === 'bounty') note = p.points + ' pts';
        else if (tour.format === 'king') note = p.streak + ' in a row';
        else note = e.sitting === x ? 'free pass' : '';
      }
      return { name: nameOf(x), note };
    }),
    pick: offer ? { left: Math.max(0, offer - Date.now()), options: e.options(id).map(x => ({ pid: users.get(x)?.pid, name: nameOf(x) })) } : null
  };
}

function tourAction(id, m, fail) {
  if (m.action === 'create') {
    if (running()) return fail('A tournament is already running.');
    if (tour && !tour.engine) return;
    tables.forEach((t, i) => { if (t.match) tables[i] = newTable(); });
    tour = { format: 'knockout', tc: '5+0', minutes: 30, host: id, ids: [id], engine: null, names: new Map([[id, users.get(id).name]]) };
    return;
  }
  if (!tour) return;
  const open = !tour.engine, host = tour.host === id;
  if (m.action === 'set' && open && host) {
    if (Object.hasOwn(FORMATS, m.format)) tour.format = m.format;
    if (CLOCKS[m.tc]) tour.tc = m.tc;
    if ([30, 45, 60].includes(m.minutes)) tour.minutes = m.minutes;
  } else if (m.action === 'join' && open && !tour.ids.includes(id)) {
    if (tour.ids.length >= 10) return fail('The tournament is full.');
    tour.ids.push(id);
    tour.names.set(id, users.get(id).name);
  } else if (m.action === 'withdraw') {
    quitTournament(id);
  } else if (m.action === 'start' && open && host) {
    if (tour.ids.length < 4) return fail('At least 4 players are needed.');
    for (const x of tour.ids) leaveSeats(x, true);
    tour.engine = new Tournament(tour.format, tour.ids, { minutes: tour.minutes });
  } else if (m.action === 'cancel' && host) {
    tables.forEach((t, i) => { if (t.match) tables[i] = newTable(); });
    tour = null;
  } else if (m.action === 'pick' && running()) {
    const opponent = [...users].find(([, u]) => u.pid === m.pid)?.[0];
    if (!opponent || !tour.engine.pick(id, opponent)) fail('That player is no longer available.');
  }
}

function quitTournament(id) {
  if (!tour) return;
  if (!tour.engine) {
    tour.ids = tour.ids.filter(x => x !== id);
    if (!tour.ids.length) tour = null;
    else if (tour.host === id) tour.host = tour.ids[0];
    return;
  }
  if (tour.host === id) tour.host = tour.engine.alive().find(x => x !== id) || id;
  const i = tables.findIndex(t => t.match && !t.done && (t.w === id || t.b === id));
  if (i >= 0) { tables[i].resigned = tables[i].w === id ? 'w' : 'b'; stopClock(tables[i]); }
  advance(); // counts the forfeited game first
  tour?.engine.withdraw(id);
}

const timeLeft = (t, c) => t.clock[c] - (t.since && t.chess.turn() === c ? Date.now() - t.since : 0);
function stopClock(t) {
  if (!t.since) return;
  t.clock[t.chess.turn()] = Math.max(0, timeLeft(t, t.chess.turn()));
  t.since = null;
}

function result(t) {
  if (t.flag) {
    const winner = t.flag === 'w' ? 'b' : 'w';
    const bareKing = t.chess.board().flat().filter(p => p && p.color === winner).length === 1;
    return bareKing ? 'Draw: time ran out' : `${winner === 'w' ? 'White' : 'Black'} wins on time`;
  }
  if (t.resigned) return `${t.resigned === 'w' ? 'White' : 'Black'} resigned`;
  const c = t.chess;
  if (c.isCheckmate()) return `Checkmate, ${c.turn() === 'w' ? 'Black' : 'White'} wins`;
  if (c.isStalemate()) return 'Draw by stalemate';
  if (c.isDraw()) return 'Draw';
  return null;
}

function snapshot() {
  return tables.map(t => {
    const over = result(t);
    const seat = id => id && users.has(id)
      ? { name: users.get(id).name, online: users.get(id).sockets.size > 0 } : null;
    return {
      fen: t.chess.fen(), turn: t.chess.turn(), last: t.last, over,
      check: t.chess.inCheck(), history: t.chess.history(),
      w: seat(t.w), b: seat(t.b), tc: t.tc, match: !!t.match, final: !!t.final,
      clock: CLOCKS[t.tc] ? { w: Math.max(0, timeLeft(t, 'w')), b: Math.max(0, timeLeft(t, 'b')), running: !!t.since } : null,
      moves: over ? [] : t.chess.moves({ verbose: true }).map(m => ({ from: m.from, to: m.to, promotion: m.promotion }))
    };
  });
}

function broadcast() {
  advance();
  const snap = snapshot();
  for (const [id, u] of users) {
    const mine = tables.map(t => (t.w === id ? 'w' : t.b === id ? 'b' : null));
    const msg = JSON.stringify({ type: 'state', tables: snap, mine, name: u.name, tour: tourView(id),
      online: [...users.values()].filter(x => x.sockets.size).map(x => x.name) });
    for (const s of u.sockets) s.send(msg);
  }
}

function leaveSeats(id, forTournament) {
  tables.forEach((t, i) => {
    if (t.w !== id && t.b !== id) return;
    if (t.match) { if (!forTournament) tables[i] = Object.assign(t, { [t.w === id ? 'w' : 'b']: null }); return; }
    if (forTournament && t.w && t.b && t.last && !result(t)) t.resigned = t.w === id ? 'w' : 'b';
    if (t.w === id) t.w = null; else t.b = null;
    // A finished or abandoned game is cleared so the table is fresh for the next pair.
    if (result(t) || (!t.w && !t.b)) tables[i] = Object.assign(newTable(t.tc), { w: t.w, b: t.b });
  });
}

const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });
let nextSid = 1;
const send = (ws, o) => ws.readyState === 1 && ws.send(JSON.stringify(o));
const inRoom = room => [...wss.clients].filter(c => c.name && c.room === room);
const inVoice = room => [...wss.clients].filter(c => c.voice === room);
const validRoom = r => r === 'lobby' || (Number.isInteger(r) && r >= 0 && r < TABLES);

function voiceList(room) {
  const peers = inVoice(room).map(c => ({ sid: c.sid, name: c.name }));
  for (const c of inRoom(room)) send(c, { type: 'voicelist', room, peers });
}
function leaveVoice(ws) {
  const room = ws.voice;
  if (room === null) return;
  ws.voice = null;
  voiceList(room);
}

wss.on('connection', ws => {
  let id = null;
  ws.sid = nextSid++;
  ws.room = 'lobby';
  ws.voice = null;
  ws.sent = [];
  ws.alive = true;
  ws.on('pong', () => (ws.alive = true));
  ws.on('error', () => {});
  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    const fail = text => ws.send(JSON.stringify({ type: 'error', text }));

    if (m.type === 'join') {
      if (id) return;
      const name = String(m.name || '').replace(/\s+/g, ' ').trim().slice(0, 20);
      const key = String(m.key || '').slice(0, 64); // random id kept by the browser
      if (!name || key.length < 16) return fail('Please enter a name.');
      const taken = [...users].some(([k, u]) => k !== key && u.name.toLowerCase() === name.toLowerCase());
      if (taken) return fail('That name is in use. Pick another.');
      id = key;
      const u = users.get(id) || { sockets: new Set(), pid: nextPid++ };
      clearTimeout(u.timer);
      u.name = name;
      if (tour?.names.has(id)) tour.names.set(id, name);
      u.sockets.add(ws);
      users.set(id, u);
      ws.name = name;
      send(ws, { type: 'hello', sid: ws.sid, ice: ICE, clocks: Object.keys(CLOCKS), formats: FORMATS });
      return broadcast();
    }
    if (!id) return;

    if (m.type === 'view' && validRoom(m.room)) {
      if (ws.voice !== null && ws.voice !== m.room) leaveVoice(ws);
      ws.room = m.room;
      send(ws, { type: 'history', room: m.room, lines: chats.get(m.room) || [] });
      return voiceList(m.room);
    }
    if (m.type === 'chat') {
      const text = String(m.text || '').trim().slice(0, 300);
      const now = Date.now();
      ws.sent = ws.sent.filter(x => now - x < 10000);
      if (!text) return;
      if (ws.sent.length >= 8) return fail('Slow down a little.');
      ws.sent.push(now);
      const line = { name: ws.name, text };
      chats.set(ws.room, [...(chats.get(ws.room) || []), line].slice(-50));
      for (const c of inRoom(ws.room)) send(c, { type: 'chat', room: ws.room, line });
      return;
    }
    if (m.type === 'voice') {
      if (!m.on) return leaveVoice(ws);
      if (ws.voice !== null) return;
      const peers = inVoice(ws.room);
      if (peers.length >= 8) return fail('Voice is full in this room.');
      ws.voice = ws.room;
      send(ws, { type: 'peers', sids: peers.map(c => c.sid) }); // the newcomer calls everyone already there
      return voiceList(ws.room);
    }
    if (m.type === 'signal') {
      const to = inVoice(ws.voice).find(c => c.sid === m.to);
      if (ws.voice !== null && to) send(to, { type: 'signal', from: ws.sid, data: m.data });
      return;
    }

    if (m.type === 'tour') { tourAction(id, m, fail); return broadcast(); }

    const t = tables[m.table];
    if (!Number.isInteger(m.table) || !t) return;
    const side = t.w === id ? 'w' : t.b === id ? 'b' : null;

    // Tournament boards and players follow the tournament: resigning is the only table action.
    if (m.type !== 'move' && m.type !== 'resign' && (competing(id) || (t.match && !t.done))) {
      return fail('Not available during a tournament.');
    }
    if (m.type === 'sit') {
      if (m.color !== 'w' && m.color !== 'b') return;
      if (tables.some(x => x.w === id || x.b === id)) return fail('You already have a seat. Stand up first.');
      if (t.done) tables[m.table] = newTable();
      else if (t[m.color]) return fail('That seat is taken.');
      tables[m.table][m.color] = id;
    } else if (m.type === 'clock' && side && !t.last && Object.hasOwn(CLOCKS, m.tc)) {
      tables[m.table] = Object.assign(newTable(m.tc), { w: t.w, b: t.b });
    } else if (m.type === 'leave' && side) {
      if (t.w && t.b && t.last && !result(t)) t.resigned = side; // leaving mid-game counts as resigning
      if (t.resigned) stopClock(t);
      leaveSeats(id);
    } else if (m.type === 'resign' && side && t.w && t.b && !result(t)) {
      t.resigned = side;
      stopClock(t);
    } else if (m.type === 'new' && side && result(t) && !t.match) {
      tables[m.table] = Object.assign(newTable(t.tc), { w: t.b, b: t.w }); // rematch, colours swapped
    } else if (m.type === 'move') {
      if (side !== t.chess.turn() || result(t)) return;
      if (!t.w || !t.b) return fail('Waiting for an opponent.');
      if (t.since && timeLeft(t, side) <= 0) { t.flag = side; stopClock(t); return broadcast(); }
      const left = timeLeft(t, side);
      try {
        const mv = t.chess.move({ from: m.from, to: m.to, promotion: m.promotion || 'q' });
        t.last = { from: mv.from, to: mv.to };
        if (CLOCKS[t.tc]) { // clocks start after White's first move
          if (t.since) t.clock[side] = left + CLOCKS[t.tc][1] * 1000;
          t.since = result(t) ? null : Date.now();
        }
      } catch { return fail('Illegal move.'); }
    } else return;
    broadcast();
  });

  ws.on('close', () => {
    leaveVoice(ws);
    const u = users.get(id);
    if (!u) return;
    u.sockets.delete(ws);
    if (u.sockets.size) return;
    const hold = tour?.ids.includes(id) ? GRACE_MS * 3 : GRACE_MS;
    u.timer = setTimeout(() => { quitTournament(id); leaveSeats(id); users.delete(id); broadcast(); }, hold);
    broadcast();
  });
});

setInterval(() => {
  let changed = false;
  for (const t of tables) {
    if (t.since && timeLeft(t, t.chess.turn()) <= 0) { t.flag = t.chess.turn(); stopClock(t); changed = true; }
  }
  if (running()) {
    const e = tour.engine;
    const before = JSON.stringify([[...e.matches.keys()], [...e.offers], e.over]);
    e.update();
    if (JSON.stringify([[...e.matches.keys()], [...e.offers], e.over]) !== before) changed = true;
  }
  if (changed) broadcast();
}, 250);

// Drop dead connections and keep hosting proxies from closing idle ones.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
}, 25000);

server.listen(PORT, () => console.log(`Chess tables on http://localhost:${PORT}`));
