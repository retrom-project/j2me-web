import assert from "node:assert/strict";
import test from "node:test";
import { LcdPresenter, selectAutoCropPreset } from "../web/lcd-presenter.js";

function setup() {
  const calls = { source: 0, display: 0, readback: 0, scaled: 0, lastImage: null };
  const logical = {
    drawImage() { calls.source++; },
    getImageData() {
      calls.readback++;
      const data = new Uint8ClampedArray(16);
      new Uint32Array(data.buffer).set([0xff112233, 0xff445566, 0xff778899, 0xffaabbcc]);
      return { data };
    }
  };
  const output = {
    drawImage() { calls.display++; },
    createImageData(w, h) { return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }; },
    putImageData(image) { calls.scaled++; calls.lastImage = image; }
  };
  const surface = {
    source: {width: 960, height: 540}, staging: {getContext: () => logical},
    display: {width: 2, height: 2, getContext: () => output},
    logicalViewport: {width: 2, height: 2}, scalingMode: "SHARP_FIT"
  };
  return { calls, logical, surface, presenter: new LcdPresenter(surface) };
}

test("repeated browser refreshes copy each submitted core frame once", () => {
  const {presenter, calls} = setup();
  for (let frame = 1; frame <= 12; frame++) for (let refresh = 0; refresh < 4; refresh++) presenter.sync(frame);
  assert.deepEqual({source: calls.source, display: calls.display, readback: calls.readback, scaled: calls.scaled},
    {source: 12, display: 12, readback: 0, scaled: 0});
  for (let refresh = 0; refresh < 120; refresh++) assert.equal(presenter.sync(12), false);
  assert.equal(calls.source, 12);
});

test("paused scaling redraws retained logical pixels without reading the WebGL source again", () => {
  const {presenter, surface, calls} = setup();
  presenter.sync(7);
  surface.scalingMode = "SCALE2X";
  presenter.invalidate();
  assert.equal(presenter.sync(7), true);
  presenter.sync(7);
  assert.deepEqual({source: calls.source, display: calls.display, readback: calls.readback, scaled: calls.scaled},
    {source: 1, display: 1, readback: 1, scaled: 1});
  assert.equal(surface.scaledPixels, undefined);
  assert.equal(calls.lastImage, surface.scaledImage);
  assert.deepEqual(
    Array.from(new Uint32Array(calls.lastImage.data.buffer)),
    [
      0xff112233, 0xff112233, 0xff445566, 0xff445566,
      0xff112233, 0xff112233, 0xff445566, 0xff445566,
      0xff778899, 0xff778899, 0xffaabbcc, 0xffaabbcc,
      0xff778899, 0xff778899, 0xffaabbcc, 0xffaabbcc
    ]
  );
  surface.scalingMode = "INTEGER_NEAREST";
  presenter.invalidate(); presenter.sync(7);
  assert.equal(calls.source, 1); assert.equal(calls.display, 2);
});

test("emulator view retains the latest screenshot and paints LCD on return", () => {
  const {presenter, calls} = setup();
  presenter.sync(1, false); presenter.sync(2, false);
  assert.equal(calls.source, 2); assert.equal(calls.display, 0);
  presenter.sync(2, true);
  assert.equal(calls.source, 2); assert.equal(calls.display, 1);
});

test("resize and failed source copies retry without losing an update", () => {
  const {presenter, surface, logical, calls} = setup();
  surface.source.width = 0;
  assert.equal(presenter.sync(1), false);
  surface.source.width = 960;
  const draw = logical.drawImage;
  logical.drawImage = () => { throw Error("resizing"); };
  assert.equal(presenter.sync(1), false);
  logical.drawImage = draw;
  assert.equal(presenter.sync(1), true);
  presenter.invalidate(true);
  presenter.sync(1);
  assert.equal(calls.source, 2);
});

test("SCALE2X reallocates scaledImage when logicalViewport dimensions change", () => {
  const {presenter, surface, logical, calls} = setup();
  surface.scalingMode = "SCALE2X";
  presenter.sync(1);
  assert.equal(calls.lastImage.data.byteLength, 2 * 2 * 4 * 4);
  surface.logicalViewport = { width: 3, height: 2 };
  logical.getImageData = () => ({ data: new Uint8ClampedArray(3 * 2 * 4).fill(0xaa) });
  presenter.invalidate(false);
  assert.equal(presenter.sync(1), true);
  assert.equal(calls.lastImage.width, 6);
  assert.equal(calls.lastImage.height, 4);
  assert.equal(calls.lastImage.data.byteLength, 6 * 4 * 4);

  // Swapping width and height preserves byteLength but changes row stride.
  const previousImage = calls.lastImage;
  surface.logicalViewport = { width: 2, height: 3 };
  logical.getImageData = () => ({ data: new Uint8ClampedArray(2 * 3 * 4).fill(0xbb) });
  presenter.invalidate(false);
  assert.equal(presenter.sync(1), true);
  assert.notEqual(calls.lastImage, previousImage);
  assert.equal(calls.lastImage.width, 4);
  assert.equal(calls.lastImage.height, 6);
});

function makeRaster(width, height, rect, color = 0xff102030) {
  const data = new Uint8ClampedArray(width * height * 4);
  const view = new Uint32Array(data.buffer);
  view.fill(0xffffffff);
  if (rect) {
    for (let y = rect.y; y < rect.y + rect.h; y += 1) {
      for (let x = rect.x; x < rect.x + rect.w; x += 1) {
        view[y * width + x] = color;
      }
    }
  }
  return { data };
}

test("selectAutoCropPreset matches top-left small J2ME sizes and ignores centered or tiny splashes", () => {
  const full = { width: 240, height: 320 };
  assert.deepEqual(selectAutoCropPreset({ minX: 0, minY: 0, maxX: 127, maxY: 127 }, full), { width: 128, height: 128 });
  assert.deepEqual(selectAutoCropPreset({ minX: 0, minY: 0, maxX: 127, maxY: 159 }, full), { width: 128, height: 160 });
  assert.deepEqual(selectAutoCropPreset({ minX: 0, minY: 0, maxX: 175, maxY: 207 }, full), { width: 176, height: 208 });
  assert.deepEqual(selectAutoCropPreset({ minX: 0, minY: 0, maxX: 175, maxY: 219 }, full), { width: 176, height: 220 });
  assert.deepEqual(selectAutoCropPreset({ minX: 0, minY: 0, maxX: 239, maxY: 239 }, full), { width: 240, height: 240 });
  // Centered splash on white background (e.g. KONAMI logo) must not be cropped.
  assert.equal(selectAutoCropPreset({ minX: 50, minY: 130, maxX: 190, maxY: 170 }, full), null);
  // Tiny top-left loading indicator must not prematurely crop to 128x128.
  assert.equal(selectAutoCropPreset({ minX: 0, minY: 0, maxX: 60, maxY: 20 }, full), null);
  // Content extending past 240px vertically stays full 240x320.
  assert.equal(selectAutoCropPreset({ minX: 0, minY: 0, maxX: 239, maxY: 315 }, full), null);
});

test("auto-crop shrinks after settled frames and monotonically expands back to full 240x320", () => {
  const full = { width: 240, height: 320 };
  let activeImage = makeRaster(240, 320, { x: 0, y: 0, w: 176, h: 208 });
  let readbacks = 0;
  const changes = [];
  const logical = {
    drawImage() {},
    getImageData() {
      readbacks += 1;
      return activeImage;
    }
  };
  const output = {
    lastDraw: null,
    drawImage(_src, sx, sy, sw, sh, dx, dy, dw, dh) {
      this.lastDraw = { sx, sy, sw, sh, dx, dy, dw, dh };
    }
  };
  const surface = {
    source: { width: 960, height: 540 },
    staging: { getContext: () => logical },
    display: { width: 240, height: 320, getContext: () => output },
    logicalViewport: { ...full },
    presentViewport: { ...full },
    scalingMode: "SHARP_FIT"
  };
  const presenter = new LcdPresenter(surface, {
    autoCrop: true,
    onPresentViewportChange: (next) => {
      surface.presentViewport = { ...next };
      surface.display.width = next.width;
      surface.display.height = next.height;
      changes.push(next);
    }
  });

  // Pre-launch hidden frames (e.g. miniJVM GForm startup chrome) and uniform
  // solid-color fade/clear frames must never lock or pollute auto-crop.
  activeImage = makeRaster(240, 320, { x: 0, y: 0, w: 240, h: 320 });
  activeImage.data[0] = 0xec; // make non-uniform pre-launch GForm frame
  presenter.sync(1, false);
  assert.deepEqual(changes, []);
  assert.equal(readbacks, 0);

  // Solid-black full-screen fade frame (uniform color) is skipped.
  activeImage = makeRaster(240, 320, { x: 0, y: 0, w: 240, h: 320 });
  presenter.sync(2, true);
  assert.deepEqual(changes, []);

  // Frames 3..4 wait for stabilization; frame 5 crops to 176x208.
  activeImage = makeRaster(240, 320, { x: 0, y: 0, w: 176, h: 208 });
  presenter.sync(3, true);
  presenter.sync(4, true);
  assert.deepEqual(changes, []);
  presenter.sync(5, true);
  assert.deepEqual(changes, [{ width: 176, height: 208 }]);
  assert.deepEqual(output.lastDraw, { sx: 0, sy: 0, sw: 176, sh: 208, dx: 0, dy: 0, dw: 176, dh: 208 });

  // Pure white transition frame must not change or shrink active crop.
  activeImage = makeRaster(240, 320, null);
  presenter.sync(6, true);
  assert.equal(changes.length, 1);

  // Full-screen multi-color frame (e.g. FIFA 12 transitioning from 176x208 splash to 240x320 menu)
  // immediately expands back to 240x320 and locks permanently with zero future readbacks.
  activeImage = makeRaster(240, 320, { x: 0, y: 0, w: 240, h: 320 });
  activeImage.data[0] = 0x80;
  presenter.sync(7, true);
  assert.deepEqual(changes, [{ width: 176, height: 208 }, { width: 240, height: 320 }]);
  assert.deepEqual(output.lastDraw, { sx: 0, sy: 0, sw: 240, sh: 320, dx: 0, dy: 0, dw: 240, dh: 320 });

  const readbacksAtLock = readbacks;
  presenter.sync(8, true);
  presenter.sync(9, true);
  assert.equal(readbacks, readbacksAtLock);
});

test("auto-crop settles on a static single-frame small-screen title after 250ms", () => {
  const full = { width: 240, height: 320 };
  const activeImage = makeRaster(240, 320, { x: 0, y: 0, w: 176, h: 220 });
  let clock = 1000;
  const changes = [];
  const logical = { drawImage() {}, getImageData: () => activeImage };
  const output = { lastDraw: null, drawImage(_src, sx, sy, sw, sh, dx, dy, dw, dh) { this.lastDraw = { sx, sy, sw, sh, dx, dy, dw, dh }; } };
  const surface = {
    source: { width: 960, height: 540 },
    staging: { getContext: () => logical },
    display: { width: 240, height: 320, getContext: () => output },
    logicalViewport: { ...full },
    presentViewport: { ...full },
    scalingMode: "SHARP_FIT"
  };
  const presenter = new LcdPresenter(surface, {
    autoCrop: true,
    now: () => clock,
    onPresentViewportChange: (next) => {
      surface.presentViewport = { ...next };
      surface.display.width = next.width;
      surface.display.height = next.height;
      changes.push(next);
    }
  });

  presenter.sync(1, true);
  assert.deepEqual(changes, []);
  clock = 1150;
  presenter.sync(1, true);
  assert.deepEqual(changes, []);
  clock = 1260;
  presenter.sync(1, true);
  assert.deepEqual(changes, [{ width: 176, height: 220 }]);
  assert.deepEqual(output.lastDraw, { sx: 0, sy: 0, sw: 176, sh: 220, dx: 0, dy: 0, dw: 176, dh: 220 });
});
