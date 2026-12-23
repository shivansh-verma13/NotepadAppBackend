export class QueueBusy extends Error {
  constructor() { super("Too much heavy work is waiting"); }
}

/**
 * Runs heavy jobs a few at a time in this process. Past its limits a job is refused
 * at once, so work can never pile up and slow down everyone else.
 */
export function createWorkQueue({ active = 1, waiting, perKey = Infinity, maxWaitMs }) {
  const line = [];
  const held = new Map(); // Jobs running or waiting, per key.
  let running = 0;

  const hasRoom = key => (held.get(key) ?? 0) < perKey && (running < active || line.length < waiting);

  const turn = urgent => new Promise((resolve, reject) => {
    const entry = { start: resolve };
    // Whoever asked has given up by now, so doing the work would only delay the rest.
    entry.timer = setTimeout(() => {
      line.splice(line.indexOf(entry), 1);
      reject(new QueueBusy());
    }, maxWaitMs);
    if (urgent) line.unshift(entry);
    else line.push(entry);
  });

  function finished() {
    const following = line.shift();
    if (!following) return void running--;
    // The place passes straight on, so nobody new can slip in between.
    clearTimeout(following.timer);
    following.start();
  }

  /** `urgent` is for the second half of work already let in: it goes first and is not refused for room. */
  async function run(key, job, { urgent = false } = {}) {
    if (!urgent && !hasRoom(key)) throw new QueueBusy();
    held.set(key, (held.get(key) ?? 0) + 1);
    try {
      if (running < active) running++;
      else await turn(urgent);
      try { return await job(); }
      finally { finished(); }
    } finally {
      if (held.get(key) > 1) held.set(key, held.get(key) - 1);
      else held.delete(key);
    }
  }

  return { run, hasRoom };
}
