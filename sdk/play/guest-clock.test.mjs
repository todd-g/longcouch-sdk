import assert from 'node:assert/strict';
import test from 'node:test';
import { guestClock } from './guest-clock.mjs';

function fixture(fallback = false) {
  const timers = new Map(),
    jobs = [];
  let n = 0,
    closed = 0,
    ticks = 0;
  class Channel {
    port1 = {
      close() {
        closed++;
      },
    };
    port2 = {
      postMessage: () => jobs.push(this.port1.onmessage),
      close() {
        closed++;
      },
    };
  }
  const scheduler = guestClock(() => ticks++, {
    MessageChannel: fallback ? null : Channel,
    setTimeout(fn, ms) {
      timers.set(++n, { fn, ms });
      return n;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  });
  return {
    scheduler,
    timers,
    jobs,
    get ticks() {
      return ticks;
    },
    get closed() {
      return closed;
    },
  };
}

test('frame arrival cancels the idle poll and coalesces wakeups', () => {
  const x = fixture();
  x.scheduler.schedule(false, false);
  assert.equal([...x.timers.values()][0].ms, 8);
  x.scheduler.wake();
  x.scheduler.wake();
  x.scheduler.schedule(true, false);
  assert.equal(x.timers.size, 0);
  assert.equal(x.ticks, 0);
  assert.equal(x.jobs.length, 1);
  x.jobs.shift()();
  assert.equal(x.ticks, 1);
  x.scheduler.schedule(true, false);
  assert.equal(x.jobs.length, 1);
  x.scheduler.close();
  x.scheduler.close();
  assert.equal(x.closed, 2);
  x.jobs.shift()();
  x.scheduler.wake();
  x.scheduler.schedule(false, false);
  assert.equal(x.ticks, 1);
  assert.equal(x.jobs.length + x.timers.size, 0);
});
test('pause and idle retain a timer, a missing channel uses the old yield', () => {
  const x = fixture(true);
  x.scheduler.schedule(true, true);
  assert.equal([...x.timers.values()][0].ms, 40);
  x.scheduler.schedule(true, false);
  x.scheduler.wake();
  assert.equal(x.timers.size, 1);
  assert.equal([...x.timers.values()][0].ms, 0);
  x.scheduler.close();
  assert.equal(x.timers.size, 0);
});

test('wake and close skip redundant clearTimeout calls when no timer is active', () => {
  let clearCalls = 0;
  const jobs = [];
  class Channel {
    port1 = { close() {} };
    port2 = { postMessage: () => jobs.push(this.port1.onmessage), close() {} };
  }
  const scheduler = guestClock(() => {}, {
    MessageChannel: Channel,
    setTimeout: () => 42,
    clearTimeout() {
      clearCalls++;
    },
  });
  scheduler.wake();
  assert.equal(clearCalls, 0);
  jobs.shift()();
  scheduler.schedule(false, false);
  scheduler.wake();
  assert.equal(clearCalls, 1);
  scheduler.close();
  assert.equal(clearCalls, 1);
});
