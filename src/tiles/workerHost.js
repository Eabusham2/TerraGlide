import { WORKER_ALIVE, cancelJob, runJob } from './tileJobs.js';

/**
 * Gets you a tile worker, whatever the browser will allow.
 *
 * Normally that is a real Web Worker. But a page opened straight off the file
 * system cannot start one from a file, and some will not start one at all. So this
 * falls back to an object with the same postMessage/addEventListener surface that
 * runs the jobs in the page, yielding between them so the frame still gets drawn.
 */

/**
 * How many jobs the in-page host has in the air at once.
 *
 * It ran exactly one, described as "one at a time, yielding between them so the
 * frame still gets drawn". Yielding is what protects the frame, and that part
 * was right. Running one at a time was not: most of a tile job is `await
 * fetch`, which never touches the main thread, so serialising the whole job
 * serialised the network wait along with the decode.
 *
 * The streamer meanwhile believes it has a dozen requests in flight, because
 * it has posted a dozen messages. They were sitting in this queue. Measured on
 * the fallback path against a real worker over the same course:
 *
 *                       fallback   real worker
 *   ground stretched      41.8%        14.1%
 *   tiles fetched         1,280        1,906
 *   queue behind it         157           19
 *
 * Six overlaps the round trips without letting six decodes land in one frame,
 * and the yield between starts is kept.
 */
const INLINE_JOBS = 6;

/**
 * How many seconds a brand-new worker may be silent before it is given up on.
 *
 * A worker that cannot start says nothing. `new Worker` succeeds — the blob is
 * valid and same-origin — and then the import inside it fails, and the thread
 * dies without ever posting a message. Nothing was listening for that, so the
 * streamer went on handing jobs to a corpse: measured running the online
 * edition, twelve jobs accepted, none answered, none *failed*, four thousand
 * queued behind them, and every square of ground drawn bare while the minimap
 * beside it had full imagery. The ground never recovers, for the whole session.
 *
 * Once one message has come back the worker is proved alive and this is
 * disarmed for good, so a slow first tile costs nothing after that. And the first
 * message is no tile but WORKER_ALIVE, sent as soon as the worker runs, so a slow
 * line has nothing to do with it either.
 *
 * Only seconds the page was awake for count, a second at a time. One timer of eight
 * seconds did this, and on a slow laptop it took a living worker away: the page stood
 * still for more than five of them while it got ready, the worker's answer waited in
 * the queue behind that, and the timer came first. Everything the worker is for was
 * then done in the page for the rest of the session, and every hill that came in was
 * a stutter.
 */
const WORKER_SILENT_S = 8;

export function createTileWorker() {
  // Built into one script, the page has what the worker runs and does not send for it: see tools/bundle.mjs.
  const text = globalThis.__TERRAGLIDE_WORKER__;
  if ((text || !globalThis.__TERRAGLIDE_INLINE_WORKER__) && typeof Worker === 'function') {
    try {
      const url = new URL('./tileWorker.js', import.meta.url);
      if (text || url.protocol !== 'file:') {
        return new GuardedWorker(() => {
          const worker = text ? new Worker(ownUrl(text())) : new Worker(workerUrl(url), { type: 'module' });
          worker.inline = false;
          return worker;
        });
      }
    } catch {
      /* fall through to the in-page host */
    }
  }
  return new InlineWorker();
}

/** An address for a script that the page has written itself. */
function ownUrl(script) {
  return URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
}

/**
 * A real worker, with the in-page host behind it if it turns out to be dead.
 *
 * Same surface as either, so nothing upstream knows which one it is holding.
 * The swap re-posts whatever was outstanding, because those jobs are the ones
 * that proved the worker was not answering and dropping them would leave the
 * ground bare exactly where it already is.
 */
export class GuardedWorker {
  constructor(make) {
    this.listeners = new Set();
    this.pending = new Map();
    this.proven = false;
    this.inline = false;
    this.timer = null;
    try {
      this.delegate = make();
    } catch {
      this.delegate = new InlineWorker();
      this.inline = true;
      this.proven = true;
      return;
    }
    this.onMessage = (event) => {
      if (!this.proven) {
        this.proven = true;
        clearTimeout(this.timer);
        this.timer = null;
      }
      const data = event && event.data;
      if (data === WORKER_ALIVE) return;
      if (data && data.id !== undefined) this.pending.delete(`${data.channel}:${data.id}`);
      for (const fn of this.listeners) fn(event);
    };
    this.delegate.addEventListener('message', this.onMessage);
    // A worker that dies loudly is the easy case; the timer is for the quiet one.
    this.delegate.addEventListener('error', () => this.fallBack());
    this.delegate.addEventListener('messageerror', () => this.fallBack());
  }

  fallBack() {
    if (this.inline) return;
    this.inline = true;
    this.proven = true;
    clearTimeout(this.timer);
    this.timer = null;
    try { this.delegate.removeEventListener('message', this.onMessage); } catch { /* gone already */ }
    try { this.delegate.terminate?.(); } catch { /* nothing to terminate */ }
    const outstanding = [...this.pending.values()];
    this.pending.clear();
    this.delegate = new InlineWorker();
    this.delegate.addEventListener('message', this.onMessage);
    for (const job of outstanding) this.delegate.postMessage(job);
  }

  addEventListener(type, fn) {
    if (type === 'message') this.listeners.add(fn);
  }

  removeEventListener(type, fn) {
    if (type === 'message') this.listeners.delete(fn);
  }

  postMessage(msg) {
    if (msg && msg.kind === 'cancel') {
      this.pending.delete(`${msg.channel}:${msg.id}`);
    } else if (msg && msg.id !== undefined) {
      this.pending.set(`${msg.channel}:${msg.id}`, msg);
      if (!this.proven && this.timer === null) this.wait(WORKER_SILENT_S);
    }
    this.delegate.postMessage(msg);
  }

  /** So many more seconds of silence, and it is given up on. */
  wait(seconds) {
    this.timer = setTimeout(() => {
      // Re-checked when it fires as well as cleared when a reply lands: a
      // timer that has already been overtaken by an answer must not take a
      // working worker away.
      if (this.proven) return;
      if (seconds > 1) this.wait(seconds - 1);
      else this.fallBack();
    }, 1000);
  }

  terminate() {
    clearTimeout(this.timer);
    this.timer = null;
    try { this.delegate.terminate?.(); } catch { /* nothing to terminate */ }
  }
}

/**
 * A worker script has to be same-origin, which the online single-file page is
 * not: that page is one small file that could be sitting anywhere while the
 * modules come off the published site. Handing `new Worker` a cross-origin URL
 * is a SecurityError, and it would drop the whole tile pipeline onto the main
 * thread.
 *
 * The way round it is a same-origin blob whose only job is to import the real
 * thing. A module worker can do that, and the imported module's own relative
 * imports resolve against *its* address rather than the blob's, so the rest of
 * the worker loads normally. Needs the host to allow cross-origin reads, which
 * GitHub Pages does.
 */
function workerUrl(url) {
  if (url.origin === globalThis.location?.origin) return url;
  const shim = `import ${JSON.stringify(url.href)};`;
  return ownUrl(shim);
}

/** Same protocol as the worker, run in the page. */
class InlineWorker {
  constructor() {
    this.inline = true;
    this.listeners = new Set();
    this.queue = [];
    /** How many are in the air right now — a count, not a flag. */
    this.running = 0;
  }

  addEventListener(type, fn) {
    if (type === 'message') this.listeners.add(fn);
  }

  removeEventListener(type, fn) {
    if (type === 'message') this.listeners.delete(fn);
  }

  postMessage(msg) {
    if (!msg) return;
    if (msg.kind === 'cancel') {
      cancelJob(`${msg.channel}:${msg.id}`);
      this.queue = this.queue.filter((job) => !(job.channel === msg.channel && job.id === msg.id));
      return;
    }
    this.queue.push(msg);
    this.pump();
  }

  deliver(response) {
    const event = { data: response };
    for (const fn of this.listeners) fn(event);
  }

  async pump() {
    while (this.running < INLINE_JOBS && this.queue.length > 0) {
      const job = this.queue.shift();
      this.running++;
      // Not awaited: the point is to have several round trips open at once.
      this.run(job);
      // Hand the frame back before starting the next one. This is the part
      // that keeps the page responsive, and it is unchanged.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  async run(job) {
    try {
      await runJob(job, (response) => this.deliver(response));
    } catch (err) {
      this.deliver({
        ok: false,
        channel: job.channel,
        id: job.id,
        error: String(err && err.message ? err.message : err),
      });
    } finally {
      this.running--;
      // A slot just freed, so fill it — the same rule the imagery and
      // elevation queues follow, and for the same reason.
      this.pump();
    }
  }

  terminate() {
    this.queue.length = 0;
    this.listeners.clear();
  }
}
