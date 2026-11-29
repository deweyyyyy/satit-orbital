// Regression tests for simulation and network edge cases.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultConfig, evaluate, createSim, stepDay, decide, encodeDesign } from '../public/js/engine.js';
import { parseReplay } from '../public/js/replay.js';
import { Room, issueSeed } from '../public/js/net.js';

test('debris dodge requires at least 10 m/s remaining delta-v', () => {
  const cfg = defaultConfig('fire', 'eng');
  cfg.design.sel.prop = 'cold';
  cfg.orbitId = 'sso';
  for (const fuel of [0, 9, 10, 11]) {
    const sim = createSim(cfg, 1);
    sim.dvLeft = fuel;
    sim.events = [{ day: 0, type: 'debris' }];
    stepDay(sim);
    assert.equal(sim.pending.options.find(o => o.id === 'dodge').disabled, fuel < 10);
    decide(sim, 'dodge');
    assert.equal(sim.dvLeft, fuel < 10 ? fuel : fuel - 10);
  }
});

test('fractional-year mission charges the evaluated operations cost', () => {
  const cfg = defaultConfig('cube');
  cfg.groundId = 'ccom';
  const ev = evaluate(cfg, 'ops');
  assert.equal(ev.days, 183);
  assert.equal(ev.opsCost, ev.opsCostYr * ev.days / 365);
  const sim = createSim(cfg, 1);
  sim.events = [];
  sim.budgetLeft = ev.opsCost;
  while (sim.status === 'running') stepDay(sim);
  assert.equal(sim.day, ev.days);
  assert.equal(sim.endReason, 'complete');
  assert.equal(sim.budgetLeft, 0);
});

test('replay accepts only unsigned 32-bit integer seeds', () => {
  const design = encodeDesign(defaultConfig('cube'));
  for (const seed of [undefined, null, '', '1', false, -1, 1.5, NaN, Infinity, 2 ** 32]) {
    assert.equal(parseReplay({ design, seed }).ok, false, String(seed));
  }
  for (const seed of [0, 1, 0xffffffff]) {
    assert.equal(parseReplay({ design, seed }).ok, true);
  }
});

test('seed request timeout remains armed while reading the body', async () => {
  const oldFetch = globalThis.fetch, oldSet = globalThis.setTimeout, oldClear = globalThis.clearTimeout;
  let callback, armed = false, armedAtBody = false;
  globalThis.setTimeout = fn => { callback = fn; armed = true; return 1; };
  globalThis.clearTimeout = () => { armed = false; };
  globalThis.fetch = async (_path, opts) => ({
    ok: true,
    json: async () => {
      armedAtBody = armed;
      if (armed) callback();
      if (opts.signal.aborted) throw new Error('aborted');
      return { seed: 1 };
    }
  });
  try {
    await assert.rejects(issueSeed('cube', 'cadet'), /Could not reach the server/);
    assert.equal(armedAtBody, true);
    assert.equal(armed, false);
  } finally {
    globalThis.fetch = oldFetch; globalThis.setTimeout = oldSet; globalThis.clearTimeout = oldClear;
  }
});

test('rapid websocket closes exhaust retries; heartbeat resets them', () => {
  const keys = ['WebSocket', 'location', 'setTimeout', 'setInterval', 'clearInterval'];
  const saved = keys.map(k => Object.getOwnPropertyDescriptor(globalThis, k));
  const sockets = [], timers = [];
  class Socket {
    static OPEN = 1;
    readyState = 1;
    constructor() { sockets.push(this); }
    send() {}
    close() { this.onclose?.({ code: 1000 }); }
  }
  Object.assign(globalThis, {
    WebSocket: Socket, location: { protocol: 'https:', host: 'example.test' },
    setTimeout: fn => { timers.push(fn); return timers.length; },
    setInterval: () => 1, clearInterval: () => {}
  });
  try {
    let closed = 0;
    const room = new Room('ABCDE', { close: () => closed++ });
    room.connect('cmd');
    for (let i = 0; i < 5; i++) {
      const ws = sockets.at(-1);
      ws.onopen();
      ws.onclose({ code: 1006 });
      if (timers.length) timers.shift()();
    }
    assert.equal(sockets.length, 5);
    assert.equal(closed, 1);
    assert.equal(room.retries, 4);
    const stable = new Room('ABCDE', {});
    stable.connect('cmd');
    stable.retries = 3;
    sockets.at(-1).onopen();
    assert.equal(stable.retries, 3);
    sockets.at(-1).onmessage({ data: 'pong' });
    assert.equal(stable.retries, 0);
    stable.leave();
  } finally {
    keys.forEach((k, i) => saved[i] ? Object.defineProperty(globalThis, k, saved[i]) : delete globalThis[k]);
  }
});
