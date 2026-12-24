/**
 * Storage deadlines run on the thread that also reads the answers. When that
 * thread is busy, an answer can wait unread for seconds, and a plain timer then
 * blames storage. So time in which the event loop did not turn is not counted.
 */

/** The loop is sampled this often while a deadline runs. A gap up to this long is not "busy". */
const TICK_MS = 50;
/** Busy time a deadline forgives at most, so that a storage hang still ends on a busy server. */
const MAX_BUSY_MS = 30_000;

let busyMs = 0;
let lastTick = 0;
let running = 0;
let ticker: ReturnType<typeof setInterval> | undefined;

/** How long the event loop has been stuck so far, the current turn included. Counted only while a deadline runs. */
const busy = () => busyMs + Math.max(0, performance.now() - lastTick - TICK_MS);

// Only the ticker moves `lastTick`: calls that start inside one long turn must not cut it into short ones.
function tick() {
  busyMs = busy();
  lastTick = performance.now();
}

/**
 * Call `expire` when storage had `ms` to answer: `ms` after now, plus the time
 * in which the event loop was stuck (`forgiven`). `rearm` starts a new wait. All waits of
 * one deadline share `maxBusyMs`.
 */
export function startDeadline(ms: number, expire: (ms: number) => void, maxBusyMs = MAX_BUSY_MS) {
  if (running++ === 0) {
    lastTick = performance.now();
    ticker = setInterval(tick, TICK_MS);
  }
  const busyBefore = busy();
  const forgiven = () => Math.min(busy() - busyBefore, maxBusyMs);
  let end = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let done = false;

  const cancel = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    if (--running === 0) clearInterval(ticker);
  };
  const check = () => {
    const left = end + forgiven() - performance.now();
    if (left > 0) {
      timer = setTimeout(check, left);
    } else {
      cancel();
      expire(ms);
    }
  };
  const rearm = (nextMs: number) => {
    if (done) return;
    clearTimeout(timer);
    ms = nextMs;
    end = performance.now() + ms - forgiven();
    timer = setTimeout(check, ms);
  };
  rearm(ms);
  return { rearm, cancel, forgiven };
}
