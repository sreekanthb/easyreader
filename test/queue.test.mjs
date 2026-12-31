import test from 'node:test';
import assert from 'node:assert/strict';
import { createQueue } from '../web/src/agent/queue.js';

/** Tasks that record when they start and finish only when told to. */
function setup(concurrency) {
  const queue = createQueue(concurrency);
  const started = [];
  const finish = {};
  const signals = {};
  const task = name => signal => {
    started.push(name);
    signals[name] = signal;
    return new Promise((resolve, reject) => {
      finish[name] = resolve;
      signal.addEventListener('abort', () => reject(signal.reason));
    });
  };
  return { queue, started, finish, signals, task };
}
const settle = () => new Promise(resolve => { setImmediate(resolve); });

test('waiting readers go before background work, within the concurrency limit', async () => {
  const { queue, started, finish, task } = setup(2);
  for (const name of ['a', 'b', 'c', 'd']) queue.add(task(name), { priority: 0 });
  queue.add(task('urgent1'), { priority: 1 });
  queue.add(task('urgent2'), { priority: 1 });
  assert.deepEqual(started, ['a', 'b']);
  for (const name of ['a', 'b', 'urgent1', 'urgent2', 'c']) {
    finish[name]();
    await settle();
  }
  assert.deepEqual(started, ['a', 'b', 'urgent1', 'urgent2', 'c', 'd']);
});

test('a key runs once at a time and is free again afterwards', async () => {
  const { queue, started, finish, task } = setup(1);
  const first = queue.add(task('a'), { key: 'k' });
  assert.equal(queue.add(task('a again'), { key: 'k' }), first);
  assert.ok(queue.has('k'));
  finish.a('result');
  assert.equal(await first.promise, 'result');
  assert.equal(queue.has('k'), false);
  assert.notEqual(queue.add(task('b'), { key: 'k' }), first);
  assert.deepEqual(started, ['a', 'b']);
});

test('cancelling aborts a running task and drops a waiting one', async () => {
  const { queue, started, signals, task } = setup(1);
  const running = queue.add(task('running'), { key: 'r' });
  const waiting = queue.add(task('waiting'), { key: 'w' });
  waiting.cancel();
  await assert.rejects(waiting.promise, { name: 'AbortError' });
  assert.equal(queue.has('w'), false);
  running.cancel();
  await assert.rejects(running.promise, { name: 'AbortError' });
  assert.ok(signals.running.aborted);
  queue.add(task('next'));
  assert.deepEqual(started, ['running', 'next']);
});

test('a task that throws at once rejects and frees its slot', async () => {
  const { queue, started, task } = setup(1);
  const failed = queue.add(() => { throw new Error('boom'); });
  queue.add(task('next'));
  await assert.rejects(failed.promise, /boom/);
  await settle();
  assert.deepEqual(started, ['next']);
});
