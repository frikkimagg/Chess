// Plays thousands of random tournaments and checks that every one reaches a winner.
const { Tournament, FORMATS } = require('./tournament');
let runs = 0;
for (const format of Object.keys(FORMATS)) for (let n = 4; n <= 10; n++) for (let k = 0; k < 300; k++) {
  let time = 0;
  const t = new Tournament(format, Array.from({ length: n }, (_, i) => 'p' + i), { minutes: 30, now: () => time });
  let steps = 0;
  while (!t.over) {
    if (++steps > 20000) throw new Error(`stuck: ${format} ${n}`);
    time += 5000;
    const busy = [...t.matches.values()].flatMap(m => [m.black, m.white]);
    if (new Set(busy).size !== busy.length) throw new Error(`double booked: ${format} ${n}`);
    const r = Math.random(), all = [...t.matches.values()];
    if (all.length && r < 0.5) {
      const m = all[Math.floor(Math.random() * all.length)];
      t.report(m.id, [m.black, m.white, null][Math.floor(Math.random() * 3)]);
    } else if (t.offers.size && r < 0.7) {
      const picker = [...t.offers.keys()][0], list = t.options(picker);
      if (list.length) t.pick(picker, list[0]);
    } else if (k % 4 === 0 && r > 0.995) {
      t.withdraw(t.alive()[0]);
    }
    t.update();
  }
  if (!t.champion) throw new Error(`no champion: ${format} ${n}`);
  runs++;
}
console.log(`${runs} tournaments finished with a winner`);
