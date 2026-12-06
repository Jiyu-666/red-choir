const test = require('node:test');
const assert = require('node:assert/strict');
const { createGestureArbitrator, MIN_ZOOM, MAX_ZOOM, TAP_SLOP_PX } =
  require('../../miniprogram/subpackages/score/utils/scorebrowse.js');

const touch = (...points) => ({ touches: points.map(([x, y]) => ({ x, y })) });
const release = (x, y) => ({ touches: [], changedTouches: [{ x, y }] });

function harness(initial) {
  const view = { viewportWidth: 300, viewportHeight: 200, contentHeight: 600, zoomScale: 1, panX: 0, panY: 0, ...initial };
  const taps = [];
  const gesture = createGestureArbitrator({ getView: () => ({ ...view }), onChange: (patch) => Object.assign(view, patch),
    onTap: (event) => taps.push(event) });
  return { view, gesture, taps };
}

test('one-finger pan clamps both axes at zoomed content bounds', () => {
  const { view, gesture } = harness({ zoomScale: 2 });
  gesture.start(touch([300, 500]));
  gesture.move(touch([-500, -700]));
  assert.deepEqual([view.panX, view.panY], [300, 1000]);
  gesture.move(touch([900, 900]));
  assert.deepEqual([view.panX, view.panY], [0, 0]);
  gesture.cancel();
});

test('pinch anchors the midpoint, clamps zoom, and rebases when fingers are added or lifted', () => {
  const { view, gesture, taps } = harness({ panY: 80 });
  gesture.start(touch([100, 75]));
  gesture.move(touch([100, 70]));
  gesture.start(touch([100, 70], [200, 70]));
  assert.deepEqual([view.panX, view.panY], [0, 85]);
  gesture.move(touch([40, 90], [240, 90]));
  assert.deepEqual([view.zoomScale, view.panX, view.panY], [2, 160, 220]);
  gesture.move(touch([0, 90], [300, 90]));
  assert.equal(view.zoomScale, MAX_ZOOM);
  gesture.end(touch([0, 90]));
  const top = view.panY;
  gesture.move(touch([0, 85]));
  assert.equal(view.panY, top + 5);
  gesture.end(release(0, 85));
  gesture.cancel();
  assert.deepEqual(taps, []);
  gesture.start(touch([0, 90], [300, 90]));
  gesture.move(touch([147, 90], [153, 90]));
  assert.equal(view.zoomScale, MIN_ZOOM);
  gesture.cancel();
});

test('tap slop includes the release point, inertia arrest suppresses a tap, and cancel clears all states', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { view, gesture, taps } = harness();
  gesture.start(touch([50, 50]));
  gesture.move(touch([50, 47]));
  assert.equal(gesture.end(release(50, 47)), false);
  assert.equal(taps.length, 1);
  gesture.start(touch([50, 50]));
  assert.equal(gesture.end(release(50, 50 - TAP_SLOP_PX)), true);
  assert.equal(taps.length, 1);
  gesture.cancel();
  gesture.start(touch([50, 150]));
  gesture.move(touch([50, 70]));
  gesture.end(release(50, 70));
  const top = view.panY;
  t.mock.timers.tick(16);
  assert.ok(view.panY > top);
  gesture.start(touch([50, 70]));
  assert.equal(gesture.end(release(50, 70)), true);
  assert.equal(taps.length, 1);
  gesture.start(touch([20, 50], [100, 50]));
  gesture.cancel();
  t.mock.timers.tick(250);
  assert.equal(gesture.active, false);
  gesture.start(touch([50, 70]));
  assert.equal(gesture.end(release(50, 70)), false);
  assert.equal(taps.length, 2);
});
