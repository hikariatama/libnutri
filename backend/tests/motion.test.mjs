import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

test('motion preference immediately cancels frames and SMIL, then resumes once', async () => {
  const frames = new Map();
  let next = 0,
    paused = false,
    time,
    onChange;
  const node = () => ({
    textContent: '',
    classList: { toggle() {} },
    dataset: {},
    firstElementChild: { textContent: '' },
  });
  const nodes = new Map();
  const select = (key) => {
    if (!nodes.has(key)) nodes.set(key, node());
    return nodes.get(key);
  };
  const phone = { ...node(), querySelector: select, closest: () => ({}) };
  const send = select('.send');
  send.querySelector = select;
  const reduced = {
    matches: false,
    addEventListener: (_, handler) => {
      onChange = handler;
    },
  };
  const svg = {
    pauseAnimations() {
      paused = true;
    },
    unpauseAnimations() {
      paused = false;
    },
    setCurrentTime(value) {
      time = value;
    },
  };
  runInNewContext(readFileSync(new URL('../../landing/main.js', import.meta.url), 'utf8'), {
    document: {
      hidden: false,
      querySelector: (key) => (key.includes('phone') ? phone : { querySelectorAll: () => [] }),
      querySelectorAll: (key) => (key === 'svg' ? [svg] : []),
    },
    matchMedia: () => reduced,
    AbortController,
    performance: { now: () => 0 },
    requestAnimationFrame: (cb) => {
      frames.set(++next, cb);
      return next;
    },
    cancelAnimationFrame: (id) => frames.delete(id),
    IntersectionObserver: class {
      observe() {}
    },
  });
  assert.equal(frames.size, 1);
  reduced.matches = true;
  onChange();
  await Promise.resolve();
  assert.equal(frames.size, 0);
  assert.equal(paused, true);
  assert.equal(time, 0);
  assert.equal(select('[data-key="calories"]').textContent, '1,610');
  reduced.matches = false;
  onChange();
  assert.equal(paused, false);
  assert.equal(frames.size, 1);
  reduced.matches = true;
  onChange();
});
