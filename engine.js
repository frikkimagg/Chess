// The computer opponent. Runs in a worker thread so thinking never freezes the site.
const { Worker, isMainThread, parentPort } = require('worker_threads');
const { Chess } = require('chess.js');

const LEVELS = { easy: { depth: 1, ms: 300, blunder: 0.4 }, medium: { depth: 2, ms: 1200, blunder: 0.08 }, hard: { depth: 4, ms: 3000, blunder: 0 } };
const VALUE = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };

function evaluate(chess) { // from the side to move
  let score = 0;
  chess.board().forEach((row, r) => row.forEach((p, f) => {
    if (!p) return;
    const centre = 3.5 - Math.max(Math.abs(3.5 - r), Math.abs(3.5 - f));
    let v = VALUE[p.type];
    if (p.type === 'n' || p.type === 'b') v += centre * 12;
    if (p.type === 'p') v += (p.color === 'w' ? 6 - r : r - 1) * 6 + centre * 4;
    score += p.color === chess.turn() ? v : -v;
  }));
  return score;
}

function search(chess, depth, alpha, beta, stop) {
  if (Date.now() > stop) throw new Error('time');
  const moves = chess.moves({ verbose: true });
  if (!moves.length) return chess.inCheck() ? -100000 - depth : 0;
  if (depth <= 0) { // only keep looking at captures, so it does not stop mid-exchange
    const stand = evaluate(chess);
    if (stand >= beta || depth <= -3) return stand;
    alpha = Math.max(alpha, stand);
  }
  const list = depth <= 0 ? moves.filter(m => m.captured) : moves;
  list.sort((a, b) => (VALUE[b.captured] || 0) - (VALUE[a.captured] || 0));
  for (const m of list) {
    chess.move(m);
    const score = -search(chess, depth - 1, -beta, -alpha, stop);
    chess.undo();
    if (score >= beta) return score;
    alpha = Math.max(alpha, score);
  }
  return alpha;
}

function choose(fen, level) {
  const cfg = LEVELS[level] || LEVELS.medium;
  const chess = new Chess(fen);
  const moves = chess.moves({ verbose: true }).sort(() => Math.random() - 0.5);
  let best = moves[0];
  if (Math.random() < cfg.blunder) return best;
  const stop = Date.now() + cfg.ms;
  for (let depth = 1; depth <= cfg.depth; depth++) {
    let top = -Infinity, pick = best;
    try {
      for (const m of moves) {
        const c = new Chess(fen);
        c.move(m);
        const score = -search(c, depth - 1, -Infinity, -top, stop);
        if (score > top) { top = score; pick = m; }
      }
    } catch (e) { if (e.message !== 'time') throw e; break; }
    best = pick;
  }
  return best;
}

if (!isMainThread) {
  parentPort.on('message', ({ job, fen, level }) => {
    const m = choose(fen, level);
    parentPort.postMessage({ job, move: m && { from: m.from, to: m.to, promotion: m.promotion } });
  });
} else {
  let worker, nextJob = 1;
  const jobs = new Map();
  const think = (fen, level) => new Promise(resolve => {
    if (!worker) {
      worker = new Worker(__filename);
      worker.unref();
      worker.on('message', ({ job, move }) => { jobs.get(job)?.(move); jobs.delete(job); });
      worker.on('error', e => { console.error('engine', e); worker = null; jobs.forEach(f => f(null)); jobs.clear(); });
    }
    jobs.set(nextJob, resolve);
    worker.postMessage({ job: nextJob++, fen, level });
  });
  // The computer accepts a draw when it is not clearly ahead.
  const acceptsDraw = (fen, botColor) => {
    const c = new Chess(fen), score = evaluate(c) * (c.turn() === botColor ? 1 : -1);
    return c.moveNumber() > 20 && score < 80;
  };
  module.exports = { think, acceptsDraw, LEVELS };
}
