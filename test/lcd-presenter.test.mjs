import assert from "node:assert/strict";
import test from "node:test";
import { LcdPresenter } from "../web/lcd-presenter.js";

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
