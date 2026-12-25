// Tournament rules only: no networking or boards, so they can be tested on their own.
const FORMATS = { knockout: 'Knockout', king: 'King of the Table', lives: 'Two Lives', bounty: 'Bounty Race' };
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
    this.ends = format === 'bounty' ? now() + minutes * 60000 : null;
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
    const m = { id: this.nextId++, black, white, replay: false, final: false, ...extra };
    this.offers.delete(black);
    this.offers.delete(white);
    this.matches.set(m.id, m);
  }

  start() {
    const order = this.shuffle(this.alive());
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

    if (!winner && (this.format !== 'bounty' || m.final)) {
      this.match(m.white, m.black, { replay: true, final: m.final }); // colours swapped, faster clock
      return;
    }
    if (m.final) return this.finish(winner);

    if (!winner) { // bounty draw
      a.points++;
      b.points++;
      this.offers.set(this.rng() < 0.5 ? m.black : m.white, null);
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
    } else {
      w.points += 2 + bonus;
      this.offers.set(winner, null);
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

  finish(champion) {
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
    else if (this.format === 'bounty' && this.now() >= this.ends) {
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
    if (this.format !== 'knockout' && !this.matches.size && ![...this.offers.values()].some(Boolean)) {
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

module.exports = { Tournament, FORMATS, PICK_MS };
