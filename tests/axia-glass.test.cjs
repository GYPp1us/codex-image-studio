const test = require('node:test');
const assert = require('node:assert/strict');
const motion = require('../static/axia-motion.js');
const lens = require('../static/axia-lens.js');
const vector = require('../static/axia-vector.js');

test('a cancelled sheet gesture never dismisses, even after the release threshold', () => {
  for (const [dy, elapsed, expected] of [[111, 1000, true], [45, 50, true], [45, 500, false], [-120, 80, false]]) {
    assert.equal(motion.releaseSheet({ dy, elapsed }), expected);
    assert.equal(motion.releaseSheet({ dy, elapsed, cancelled: true }), false);
  }
});

test('the rail leaves a cross-axis scroll to its host before it claims the drag', () => {
  assert.equal(motion.axisGesture(2, 3), 'pending');
  assert.equal(motion.axisGesture(-10, -10), 'pending');
  assert.equal(motion.axisGesture(3, -12), 'yield');
  assert.equal(motion.axisGesture(-12, 3), 'track');
  assert.equal(motion.axisGesture(2, -12, true), 'track');
});

test('the vector fallback draws the same moving pose, then settles on the requested tab', () => {
  const from = [24, 32, 36, 20, 8];
  for (const to of [[144, 32, 52, 24, 10], [24, 132, 32, 26, 8]]) {
    assert.deepEqual(motion.travel(from, to, 0).main, from);
    assert.deepEqual(motion.travel(from, to, 1).main, to);
    let splitSeen = false;
    for (const t of [0, .12, .25, .4, .65, .92, 1]) {
      const pose = motion.travel(from, to, t);
      splitSeen ||= pose.boxes.length === 3;
      const path = vector.geometry(pose, lens.contour);
      assert.match(path, /^M.+Z$/);
      assert.doesNotMatch(path, /NaN|Infinity|undefined/);
    }
    assert.ok(splitSeen);
  }
});

test('the lens caps its pixel allocation while keeping CSS-space dimensions stable', () => {
  for (const [w, h, dpr] of [[390, 64, 3], [176, 1200, 4], [8192, 80, 4]]) {
    const size = lens.resolution(w, h, dpr);
    assert.ok(size.width * size.height <= 256000);
    assert.ok(size.width <= 4096 && size.height <= 4096);
    assert.ok(Math.abs(size.width * size.unitX - w) < 1e-6);
    assert.ok(Math.abs(size.height * size.unitY - h) < 1e-6);
  }
});
