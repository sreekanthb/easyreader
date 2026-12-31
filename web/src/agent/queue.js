/**
 * Runs at most `concurrency` tasks at once. Priority 1 (the reader is waiting) goes before
 * priority 0 (background); within a priority, first come, first served.
 */
export function createQueue(concurrency = 3) {
  const waiting = [[], []];
  const byKey = new Map();
  let running = 0;

  const forget = job => { if (job.key !== undefined) byKey.delete(job.key); };

  function startNext() {
    while (running < concurrency) {
      const job = waiting[1].shift() ?? waiting[0].shift();
      if (!job) return;
      running++;
      // The key is free again before anyone waiting for the result continues.
      const settle = report => value => {
        running--;
        forget(job);
        report(value);
        startNext();
      };
      new Promise(resolve => { resolve(job.task(job.controller.signal)); })
        .then(settle(job.resolve), settle(job.reject));
    }
  }

  return {
    has: key => byKey.has(key),

    /** Adds `task(signal)`; a key that is waiting or running returns the existing handle. */
    add(task, { priority = 0, key } = {}) {
      const existing = byKey.get(key);
      if (existing) return existing.handle;
      const job = { task, key, controller: new AbortController(), ...Promise.withResolvers() };
      job.handle = {
        promise: job.promise,
        cancel() {
          job.controller.abort();
          const index = waiting[priority].indexOf(job);
          if (index < 0) return;
          waiting[priority].splice(index, 1);
          forget(job);
          job.reject(job.controller.signal.reason);
        },
      };
      if (key !== undefined) byKey.set(key, job);
      waiting[priority].push(job);
      startNext();
      return job.handle;
    },
  };
}
