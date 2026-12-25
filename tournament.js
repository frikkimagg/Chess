// Tournament rules only: no networking or boards, so they can be tested on their own.
const FORMATS = { knockout: 'Knockout', king: 'King of the Table', lives: 'Two Lives', bounty: 'Bounty Race',
  roundrobin: 'Round Robin', swiss: 'Swiss', arena: 'Arena', team: 'Team Battle' };
const TIMED = ['bounty', 'arena'];
const SCORED = ['bounty', 'arena', 'roundrobin', 'swiss', 'team']; // draws count instead of being replayed
const PICK_MS = 30000;

class Tournament {
  constructor(format, ids, { minutes = 30, now = Date.now, rng = Math.random } = {}) {
    Object.assign(this, { format, now, rng });
    this.players = new Map(ids.map(id => [id, { in: true, lives: 2, points: 0, wins: 0, streak: 0, last: null, bye: false }]));
    this.matches = new Map(); // id -> { id, black, white, replay, final }
    this.offers = new Map();  // picker id -> deadline (null until there is someone to pick)
    this.champion = null;
    this.over = false;
    this.nextId = 1;
    this.ends = TIMED.includes(format) ? now() + minutes * 60000 : null;
    this.finalStage = false;
    this.start();
  }

  shuffle(a) {
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(this.rng() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    return a;
  }
  alive() { return [...this.players].filter(([, p]) => p.in).map(([id]) => id); }
  playing(id) { return [...this.matches.values()].some(m => m.black === id || m.white === id); }

  match(black, white, extra = {}) {
    if (!extra.replay && this.rng() < 0.5) [black, white] = [white, black]; // random colours
    const m = { id: this.nextId++, black, white, replay: false, final: false, ...extra };
    this.offers.delete(black);
    this.offers.delete(white);
    this.matches.set(m.id, m);
  }

  start() {
    const order = this.shuffle(this.alive());
    if (this.format === 'arena') return this.update();
    if (this.format === 'roundrobin') { // circle method: everyone meets everyone once
      const ring = order.length % 2 ? [...order, null] : [...order];
      this.schedule = [];
      for (let r = 0; r < ring.length - 1; r++) {
        this.schedule.push(Array.from({ length: ring.length / 2 }, (_, i) => [ring[i], ring[ring.length - 1 - i]]));
        ring.splice(1, 0, ring.pop());
      }
      this.rounds = this.schedule.length;
      this.round = 0;
      return this.update();
    }
    if (this.format === 'swiss') {
      this.rounds = Math.ceil(Math.log2(order.length));
      this.round = 0;
      this.met = new Set();
      return this.update();
    }
    if (this.format === 'team') {
      this.teams = [order.filter((_, i) => i % 2 === 0), order.filter((_, i) => i % 2 === 1)];
      this.score = [0, 0];
      this.rounds = 3;
      this.round = 0;
      return this.update();
    }
    if (this.format === 'king') { this.queue = order.slice(2); return this.match(order[0], order[1]); }
    if (this.format === 'knockout') {
      this.winners = [];
      this.unpaired = [];
      this.sitting = order.length % 2 ? order.pop() : null;
      if (this.sitting) this.players.get(this.sitting).bye = true;
    }
    while (order.length > 1) this.match(order.pop(), order.pop());
  }

  options(picker) {
    const me = this.players.get(picker);
    let list;
    if (this.format === 'knockout') list = this.unpaired.filter(id => id !== picker);
    else {
      list = this.alive().filter(id => id !== picker && !this.playing(id));
      // Never the same opponent twice in a row, unless only two players are left.
      if (this.alive().length > 2) list = list.filter(id => id !== me.last);
    }
    return list;
  }

  pick(picker, opponent) {
    if (!this.offers.has(picker) || !this.options(picker).includes(opponent)) return false;
    if (this.format === 'knockout') this.unpaired = this.unpaired.filter(id => id !== picker && id !== opponent);
    if (this.format === 'king') this.queue = this.queue.filter(id => id !== opponent);
    this.match(picker, opponent);
    this.update();
    return true;
  }

  // winner is a player id, or null for a draw
  report(matchId, winner) {
    const m = this.matches.get(matchId);
    if (!m) return;
    this.matches.delete(matchId);
    const loser = winner === m.black ? m.white : m.black;
    const a = this.players.get(m.black), b = this.players.get(m.white);
    a.last = m.white;
    b.last = m.black;

    if (!winner && (!SCORED.includes(this.format) || m.final)) {
      this.match(m.white, m.black, { replay: true, final: m.final }); // colours swapped, faster clock
      return;
    }
    if (m.final) return this.finish(winner);
    const side = id => this.teams[0].includes(id) ? 0 : 1;

    if (!winner) { // a scored draw
      a.points++;
      b.points++;
      a.streak = b.streak = 0;
      if (this.teams) { this.score[side(m.black)]++; this.score[side(m.white)]++; }
      if (this.format === 'bounty') this.offers.set(this.rng() < 0.5 ? m.black : m.white, null);
      return this.update();
    }

    const w = this.players.get(winner), l = this.players.get(loser);
    const top = Math.max(...[...this.players.values()].map(p => p.points));
    const bonus = top > 0 && l.points === top ? 1 : 0;
    w.wins++;
    w.streak++;
    l.streak = 0;
    this.offers.delete(loser);

    if (this.format === 'knockout') {
      l.in = false;
      this.winners.push(winner);
    } else if (this.format === 'king') {
      if (w.streak >= 3) return this.finish(winner);
      this.queue.push(loser);
      this.offers.set(winner, null);
    } else if (this.format === 'lives') {
      if (--l.lives <= 0) l.in = false;
      this.offers.set(winner, null);
    } else if (this.format === 'bounty') {
      w.points += 2 + bonus;
      this.offers.set(winner, null);
    } else {
      // Arena doubles the points from the third win in a row.
      w.points += this.format === 'arena' && w.streak >= 3 ? 4 : 2;
      if (this.teams) this.score[side(winner)] += 2;
    }
    this.update();
  }

  withdraw(id) {
    const p = this.players.get(id);
    if (!p || !p.in || this.over) return;
    p.in = false;
    this.offers.delete(id);
    if (this.queue) this.queue = this.queue.filter(x => x !== id);
    if (this.unpaired) this.unpaired = this.unpaired.filter(x => x !== id);
    if (this.winners) this.winners = this.winners.filter(x => x !== id);
    if (this.sitting === id) this.sitting = null;
    const m = [...this.matches.values()].find(x => x.black === id || x.white === id);
    if (m) this.report(m.id, m.black === id ? m.white : m.black);
    else this.update();
  }

  // Highest score wins; a tie for first is settled by one final game.
  settle() {
    const p = id => this.players.get(id);
    const [x, y] = this.shuffle(this.alive()).sort((i, j) => p(j).points - p(i).points || p(j).wins - p(i).wins);
    if (p(x).points > p(y).points) return this.finish(x);
    this.finalStage = true;
    this.match(x, y, { final: true });
  }

  nextRound() {
    if (this.matches.size || this.finalStage) return;
    const p = id => this.players.get(id);
    if (this.format === 'team') {
      const [a, b] = this.teams.map(t => t.filter(id => p(id).in));
      if (!a.length || !b.length) return this.finishTeam(a.length ? 0 : 1);
      if (this.round >= this.rounds) {
        if (this.score[0] !== this.score[1]) return this.finishTeam(this.score[0] > this.score[1] ? 0 : 1);
        this.finalStage = true;
        const best = t => [...t].sort((i, j) => p(j).points - p(i).points)[0];
        return this.match(best(a), best(b), { final: true });
      }
      const [small, big] = a.length <= b.length ? [a, b] : [b, a];
      small.forEach((id, i) => this.match(id, big[(i + this.round) % big.length]));
      this.round++;
      return;
    }
    if (this.round >= this.rounds) return this.settle();
    if (this.format === 'roundrobin') {
      for (const [x, y] of this.schedule[this.round++]) if (x && y && p(x).in && p(y).in) this.match(x, y);
    } else { // swiss: pair similar scores, avoiding rematches where possible
      const list = this.shuffle(this.alive()).sort((i, j) => p(j).points - p(i).points);
      if (list.length % 2) {
        const free = [...list].reverse().find(id => !p(id).bye) || list[list.length - 1];
        list.splice(list.indexOf(free), 1);
        p(free).bye = true;
        p(free).points += 2;
      }
      while (list.length) {
        const x = list.shift();
        let i = list.findIndex(y => !this.met.has([x, y].sort().join()));
        if (i < 0) i = 0;
        const [y] = list.splice(i, 1);
        this.met.add([x, y].sort().join());
        this.match(x, y);
      }
      this.round++;
    }
    if (!this.matches.size) this.nextRound(); // everyone in this round had withdrawn
  }

  finishTeam(n) {
    this.finish(this.teams[n][0]);
    this.champion = this.teams[n][0];
    this.winningTeam = n;
  }

  finish(champion) {
    if (this.teams && this.winningTeam === undefined && champion) this.winningTeam = this.teams[0].includes(champion) ? 0 : 1;
    this.champion = champion;
    this.over = true;
    this.matches.clear();
    this.offers.clear();
  }

  // Called after every change and about once a second.
  update() {
    if (this.over) return;
    const alive = this.alive();
    if (alive.length < 2) return this.finish(alive[0] || null);

    if (this.format === 'knockout') this.knockoutRound();
    else if (['roundrobin', 'swiss', 'team'].includes(this.format)) return this.nextRound();
    else if (this.format === 'arena' && this.now() < this.ends) {
      // Pair everyone who is free, closest scores first; avoid an immediate rematch.
      const p = id => this.players.get(id);
      const free = this.shuffle(alive.filter(id => !this.playing(id))).sort((i, j) => p(j).points - p(i).points);
      while (free.length > 1) {
        const x = free.shift();
        const i = free.findIndex(y => alive.length === 2 || p(x).last !== y);
        if (i < 0) continue;
        this.match(x, free.splice(i, 1)[0]);
      }
      // Two players who just met may be the only ones free; let them play again if nothing else is on.
      if (!this.matches.size) { const [x, y] = this.shuffle(alive); this.match(x, y); }
      return;
    }
    else if (this.ends && this.now() >= this.ends) {
      this.offers.clear();
      if (!this.matches.size && !this.finalStage) {
        this.finalStage = true;
        const score = id => this.players.get(id);
        const [x, y] = this.shuffle(alive).sort((p, q) => score(q).points - score(p).points || score(q).wins - score(p).wins);
        this.match(y, x, { final: true });
      }
      return;
    }

    for (const [picker, deadline] of [...this.offers]) {
      if (!this.offers.has(picker)) continue;
      const list = this.options(picker);
      if (!list.length) this.offers.set(picker, null);
      else if (list.length === 1) this.pick(picker, list[0]);
      else if (!deadline) this.offers.set(picker, this.now() + PICK_MS);
      else if (this.now() >= deadline) {
        const next = this.format === 'king' ? this.queue.find(id => list.includes(id)) : null;
        this.pick(picker, next ?? list[Math.floor(this.rng() * list.length)]);
      }
      if (this.over) return;
    }

    // Nobody playing and nobody able to pick: pair people at random so play continues.
    if (['king', 'lives', 'bounty'].includes(this.format) && !this.matches.size && ![...this.offers.values()].some(Boolean)) {
      const free = this.shuffle(this.alive());
      if (this.format === 'king') {
        const [x, y] = [...this.queue, ...free.filter(id => !this.queue.includes(id))];
        this.queue = this.queue.filter(id => id !== x && id !== y);
        this.match(x, y);
      } else this.match(free[0], free[1]);
    }
  }

  knockoutRound() {
    // Next round: winners pick in the order they finished; a player with a free pass goes last.
    if (!this.matches.size && !this.unpaired.length) {
      this.unpaired = [...this.winners, ...(this.sitting ? [this.sitting] : [])];
      this.winners = [];
      this.sitting = null;
    }
    if (this.unpaired.length === 1) {
      const id = this.unpaired.pop(), p = this.players.get(id);
      this.sitting = id;
      p.bye = true;
      this.offers.delete(id);
      if (!this.matches.size && !this.winners.length) return this.knockoutRound();
    }
    if (this.unpaired.length) {
      // Someone who already had a free pass picks first, so it is not handed to them again.
      const picker = this.unpaired[0];
      if (!this.offers.has(picker)) this.offers.set(picker, null);
    }
  }
}

module.exports = { Tournament, FORMATS, TIMED, PICK_MS };
