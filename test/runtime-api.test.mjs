import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";

import {
  createRuntime,
  describeRuntime,
  detectManifestViewport,
  patchMemfsRename,
  rmsMetadataSignature,
  runtimeAdapter,
  sha256Hex,
  validateRuntimeConfig
} from "../web/runtime-api.js";

const digest = "12".repeat(32);
const config = {
  sessionId: "launch-1",
  contentDigest: digest,
  source: {
    kind: "J2ME_JAR_V1",
    name: "game.jar",
    sha256: digest,
    sizeBytes: 1234,
    url: "https://content.example/game.jar"
  },
  adapter: {
    adapterKind: "J2ME_MINIJVM_WEB",
    adapterId: "j2me-minijvm-web",
    runtimeBaseUrl: "https://runtime.example/j2me/",
    storage: "HOST",
    viewport: { width: 240, height: 320 }
  }
};

test("restore byte views may originate in the host's other JavaScript realm", () => {
  const restorePayload = runInNewContext("new Uint8Array([1, 2, 3])");
  assert.doesNotThrow(() => createRuntime(config, { restorePayload }));
  assert.throws(() => createRuntime(config, { restorePayload: new Uint16Array(1) }), /J2ME_RUNTIME_OPTIONS_INVALID/u);
});

test("public descriptor matches Retrom's engine-neutral capability shape", () => {
  validateRuntimeConfig(config);
  const runtime = createRuntime(config, { restorePayload: null });

  assert.equal(runtime.getState(), "CREATED");
  assert.deepEqual(runtime.getCapabilities(), runtimeAdapter.capabilities);
  assert.deepEqual(describeRuntime(config), {
    crossOriginFrame: false,
    requiresThreads: true,
    runtimeBaseUrl: "https://runtime.example/j2me/"
  });
  assert.equal(runtimeAdapter.checkpointFormat, "j2me-rms-bundle-v1");
});

test("config validation rejects a digest or adapter identity mismatch", () => {
  assert.throws(
    () => validateRuntimeConfig({ ...config, contentDigest: "34".repeat(32) }),
    /J2ME_RUNTIME_CONFIG_INVALID/u
  );
  assert.throws(
    () => validateRuntimeConfig({ ...config, adapter: { ...config.adapter, adapterId: "other" } }),
    /J2ME_RUNTIME_CONFIG_INVALID/u
  );
  assert.throws(
    () => validateRuntimeConfig({ ...config, adapter: { ...config.adapter, scalingMode: "BLURRY" } }),
    /J2ME_RUNTIME_CONFIG_INVALID/u
  );
  assert.doesNotThrow(
    () => validateRuntimeConfig({ ...config, adapter: { ...config.adapter, scalingMode: "SCALE2X" } })
  );
  assert.doesNotThrow(() => validateRuntimeConfig({
    ...config,
    adapter: {
      ...config.adapter,
      compatibilityProfile: {
        phone: "Nokia",
        input: { softKeySwap: true },
        audio: { gain: 0.8 }
      }
    }
  }));
  assert.throws(() => validateRuntimeConfig({
    ...config,
    adapter: { ...config.adapter, compatibilityProfile: { phone: "UnknownPhone" } }
  }), /J2ME_RUNTIME_CONFIG_INVALID/u);
  assert.doesNotThrow(() => validateRuntimeConfig({
    ...config,
    adapter: { ...config.adapter, viewport: { width: 320, height: 240 } }
  }));
  assert.doesNotThrow(() => validateRuntimeConfig({
    ...config,
    adapter: { ...config.adapter, viewport: { width: 360, height: 640 } }
  }));
  assert.throws(() => validateRuntimeConfig({
    ...config,
    adapter: { ...config.adapter, viewport: { width: 4097, height: 320 } }
  }), /J2ME_RUNTIME_CONFIG_INVALID/u);
});

test("content hashing uses the same lower-case SHA-256 contract as the host", async () => {
  assert.equal(await sha256Hex(new TextEncoder().encode("abc")),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

test("patchMemfsRename evicts displaced target nodes so later unlink does not resurrect stale files", () => {
  const nameTable = new Map();
  const dir = new Map();
  const nodeA = { id: 1, name: "a.rms", size: 0 };
  const nodeB = { id: 2, name: "a.rms.tmp", size: 42 };
  dir.set("a.rms", nodeA);
  dir.set("a.rms.tmp", nodeB);
  nameTable.set("a.rms", [nodeA]);
  nameTable.set("a.rms.tmp", [nodeB]);
  const fs = {
    lookupPath(p) {
      const name = p.replace(/^.*\//u, "");
      const bucket = nameTable.get(name);
      if (!bucket?.length) throw new Error("ENOENT");
      return { node: bucket[0] };
    },
    hashRemoveNode(node) {
      for (const [key, bucket] of nameTable) {
        const idx = bucket.indexOf(node);
        if (idx >= 0) bucket.splice(idx, 1);
      }
    },
    rename(oldPath, newPath) {
      // Simulate Emscripten's MEMFS rename: overwrites dir entry and prepends
      // oldNode to nameTable WITHOUT removing the displaced target node.
      const oldName = oldPath.replace(/^.*\//u, "");
      const newName = newPath.replace(/^.*\//u, "");
      const oldNode = dir.get(oldName);
      this.hashRemoveNode(oldNode);
      dir.delete(oldName);
      oldNode.name = newName;
      dir.set(newName, oldNode);
      const bucket = nameTable.get(newName) ?? [];
      bucket.unshift(oldNode);
      nameTable.set(newName, bucket);
    }
  };
  patchMemfsRename(fs);
  fs.rename("/rms/a.rms.tmp", "/rms/a.rms");
  assert.deepEqual(nameTable.get("a.rms"), [nodeB]);
  // Unlinking a.rms must now leave zero entries instead of exposing nodeA.
  fs.hashRemoveNode(nodeB);
  dir.delete("a.rms");
  assert.throws(() => fs.lookupPath("/rms/a.rms"), /ENOENT/u);
});

test("detectManifestViewport parses standard Nokia/J2ME display and orientation headers", async () => {
  const buildStoredJar = (manifestText) => {
    const name = new TextEncoder().encode("META-INF/MANIFEST.MF");
    const data = new TextEncoder().encode(manifestText);
    const localLen = 30 + name.length + data.length;
    const cdLen = 46 + name.length;
    const out = new Uint8Array(localLen + cdLen + 22);
    const v = new DataView(out.buffer);
    v.setUint32(0, 0x04034b50, true);
    v.setUint16(26, name.length, true);
    v.setUint32(18, data.length, true);
    v.setUint32(22, data.length, true);
    out.set(name, 30);
    out.set(data, 30 + name.length);
    const cd = localLen;
    v.setUint32(cd, 0x02014b50, true);
    v.setUint32(cd + 20, data.length, true);
    v.setUint32(cd + 24, data.length, true);
    v.setUint16(cd + 28, name.length, true);
    out.set(name, cd + 46);
    const eocd = localLen + cdLen;
    v.setUint32(eocd, 0x06054b50, true);
    v.setUint16(eocd + 8, 1, true);
    v.setUint16(eocd + 10, 1, true);
    v.setUint32(eocd + 12, cdLen, true);
    v.setUint32(eocd + 16, cd, true);
    return out;
  };

  assert.deepEqual(
    await detectManifestViewport(buildStoredJar("Manifest-Version: 1.0\r\nMIDlet-Name: Plain\r\n")),
    null
  );
  assert.deepEqual(
    await detectManifestViewport(buildStoredJar(
      "Manifest-Version: 1.0\r\nNokia-MIDlet-App-Orientation: landscape\r\nNokia-MIDlet-On-Screen-Keypad: no\r\n"
    )),
    { width: 640, height: 360 }
  );
  assert.deepEqual(
    await detectManifestViewport(buildStoredJar(
      "Manifest-Version: 1.0\r\nNokia-MIDlet-App-Orientation: landscape\r\n"
    )),
    { width: 320, height: 240 }
  );
  assert.deepEqual(
    await detectManifestViewport(buildStoredJar(
      "Manifest-Version: 1.0\r\nNokia-MIDlet-Original-Display-Size: 176,208\r\n"
    )),
    { width: 176, height: 208 }
  );
  assert.deepEqual(
    await detectManifestViewport(buildStoredJar(
      "Manifest-Version: 1.0\r\nNokia-MIDlet-Original-Display-Size: 240,320\r\nNokia-MIDlet-Target-Display-Size: 360,640\r\n"
    )),
    { width: 240, height: 320 }
  );
  assert.deepEqual(
    await detectManifestViewport(buildStoredJar(
      "Manifest-Version: 1.0\r\nGlu-Screen-Mode: landscape\r\nLGE-MIDlet-TargetLCD-Width: 240\r\nLGE-MIDlet-TargetLCD-Height: 320\r\n"
    )),
    { width: 320, height: 240 }
  );
  assert.deepEqual(
    await detectManifestViewport(buildStoredJar(
      "Manifest-Version: 1.0\r\nLGE-MIDlet-TargetLCD-Width: 320\r\nLGE-MIDlet-TargetLCD-Height: 240\r\n"
    )),
    { width: 320, height: 240 }
  );
  assert.deepEqual(
    await detectManifestViewport(buildStoredJar(
      "Manifest-Version: 1.0\r\nGlu-Screen-Mode: landscape\r\n"
    )),
    { width: 320, height: 240 }
  );
  assert.deepEqual(
    await detectManifestViewport(buildStoredJar(
      "Manifest-Version: 1.0\r\nNokia-MIDlet-On-Screen-Keypad: no\r\nLGE-MIDlet-TargetLCD-Width: 240\r\nLGE-MIDlet-TargetLCD-Height: 320\r\n"
    )),
    { width: 360, height: 640 }
  );
});

test("rmsMetadataSignature distinguishes same-millisecond same-size inode replacements", () => {
  const first = rmsMetadataSignature([{ path: "a.1", ino: 10, sizeBytes: 64, mtimeMs: 1700000000000, ctimeMs: 1700000000000 }]);
  const replaced = rmsMetadataSignature([{ path: "a.1", ino: 11, sizeBytes: 64, mtimeMs: 1700000000000, ctimeMs: 1700000000000 }]);
  assert.notEqual(first, replaced);
});

async function createMountFixture({ jarBytes = Uint8Array.of(0x50, 0x4b, 0x03, 0x04), viewport = { width: 2, height: 2 }, maxTimeoutMs = 5 } = {}) {
  const jarDigest = await sha256Hex(jarBytes);
  let nowMs = 1000;
  let nextRafId = 1;
  const rafQueue = new Map();
  const canvases = [];
  const sourceReads = [];
  const displayPaints = [];
  let sourceTag = "blank";

  const makeElement = (tag) => {
    const element = {
      tagName: tag.toUpperCase(),
      className: "",
      dataset: {},
      style: {},
      width: 0,
      height: 0,
      clientWidth: viewport.width,
      clientHeight: viewport.height,
      children: [],
      ownerDocument: null,
      setAttribute() {},
      focus() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return true; },
      append(...nodes) { this.children.push(...nodes); },
      replaceChildren(...nodes) { this.children = [...nodes]; }
    };
    if (tag === "canvas") {
      element._pixelTag = "blank";
      const ctx = {
        canvas: element,
        imageSmoothingEnabled: false,
        drawImage(src) {
          if (src.className === "j2me-runtime-source") {
            sourceReads.push(sourceTag);
            element._pixelTag = sourceTag;
          } else {
            if (element.className === "j2me-runtime-display") {
              displayPaints.push({ mode: "drawImage", tag: src._pixelTag });
            }
            element._pixelTag = src._pixelTag;
          }
        },
        getImageData(x, y, w, h) {
          const data = new Uint8ClampedArray(w * h * 4);
          const value = element._pixelTag === "blank" ? 0 : 0x5a;
          data.fill(value);
          return { data, width: w, height: h };
        },
        createImageData(w, h) {
          return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
        },
        putImageData(image) {
          displayPaints.push({ mode: "putImageData", tag: element._pixelTag, byteLength: image.data.byteLength });
        }
      };
      element.getContext = () => ctx;
      element.toBlob = (cb, type = "image/png") => cb(new Blob([element._pixelTag], { type }));
      canvases.push(element);
    }
    return element;
  };

  const docListeners = new Map();
  const document = {
    baseURI: "https://runtime.example/",
    defaultView: null,
    hidden: false,
    hasFocus: () => true,
    addEventListener(type, fn) {
      let set = docListeners.get(type);
      if (!set) { set = new Set(); docListeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      for (const fn of [...(docListeners.get(event.type) ?? [])]) fn(event);
      return true;
    },
    createElement(tag) {
      const el = makeElement(tag);
      el.ownerDocument = document;
      return el;
    }
  };
  const frameWindow = {
    document,
    crossOriginIsolated: true,
    SharedArrayBuffer: globalThis.SharedArrayBuffer,
    WebAssembly: globalThis.WebAssembly,
    crypto: globalThis.crypto,
    Event: globalThis.Event,
    KeyboardEvent: class extends Event { constructor(type, init = {}) { super(type, init); Object.assign(this, init); } },
    MouseEvent: class extends Event { constructor(type, init = {}) { super(type, init); Object.assign(this, init); } },
    navigator: { getGamepads: () => [] },
    performance: { now: () => nowMs },
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, Math.min(ms, maxTimeoutMs)),
    clearTimeout: (id) => globalThis.clearTimeout(id),
    requestAnimationFrame(cb) {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      rafQueue.delete(id);
    },
    fetch: async () => new Response(jarBytes),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; }
  };
  document.defaultView = frameWindow;
  const target = document.createElement("div");

  const mountConfig = {
    sessionId: "unit-mount",
    contentDigest: jarDigest,
    source: {
      kind: "J2ME_JAR_V1",
      name: "game.jar",
      sha256: jarDigest,
      sizeBytes: jarBytes.length,
      url: "https://content.example/game.jar"
    },
    adapter: {
      adapterKind: "J2ME_MINIJVM_WEB",
      adapterId: "j2me-minijvm-web",
      runtimeBaseUrl: "https://runtime.example/j2me/",
      storage: "HOST",
      viewport
    }
  };

  return {
    config: mountConfig,
    frameWindow,
    target,
    canvases,
    sourceReads,
    displayPaints,
    setNow(ms) { nowMs = ms; },
    setSourceTag(tag) { sourceTag = tag; },
    flushRaf() {
      const pending = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of pending) cb(nowMs);
    },
    pendingRafCount() { return rafQueue.size; }
  };
}

test("HOST_STARTUP_EXECUTING with numeric MIDlet index resumes the startup execution timeout", async () => {
  const fixture = await createMountFixture();
  let printFn = null;
  let startupInteractionResolve = null;
  const startupInteractionSeen = new Promise((resolve) => { startupInteractionResolve = resolve; });
  const runtime = createRuntime(fixture.config, {
    frameWindow: fixture.frameWindow,
    moduleFactory: async (options) => {
      printFn = options.print;
      options.onRuntimeInitialized();
      return {
        FS: { analyzePath: () => ({ exists: false }), writeFile() {}, streams: [] },
        _j2me_get_frame_count: () => 0,
        _j2me_request_pause() {},
        _j2me_get_pause_state: () => 1,
        callMain: () => {
          options.print("[j2me-web] HOST_STARTUP_CHOICES 1=41,2=42");
        }
      };
    }
  });
  runtime.subscribe((event) => {
    if (event.type === "STARTUP_INTERACTION" && event.interaction) {
      startupInteractionResolve(event.interaction);
    }
  });
  const mounting = runtime.mount(fixture.target);
  await startupInteractionSeen;
  // User think time while awaiting a startup choice must not trigger timeout.
  fixture.setNow(120000);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(runtime.getState(), "LOADING");

  // Invalid HOST_STARTUP_EXECUTING payloads must NOT resume the execution deadline.
  printFn("[j2me-web] HOST_STARTUP_EXECUTING 0");
  printFn("[j2me-web] HOST_STARTUP_EXECUTING 1 extra");
  fixture.setNow(200000);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(runtime.getState(), "LOADING");

  // MIDletLoader.selectMidlet(int) emits "[j2me-web] HOST_STARTUP_EXECUTING <number>".
  printFn("[j2me-web] HOST_STARTUP_EXECUTING 2");
  // Advancing 61s after execution resumed must fail with J2ME_HOST_BRIDGE_UNAVAILABLE.
  fixture.setNow(261000);
  const outcome = await Promise.race([
    mounting.then(() => "RESOLVED", (error) => error),
    new Promise((resolve) => setTimeout(() => resolve("TIMED_OUT"), 250))
  ]);
  assert.ok(outcome instanceof Error, `expected J2ME_HOST_BRIDGE_UNAVAILABLE, got ${String(outcome)}`);
  assert.match(outcome.message, /J2ME_HOST_BRIDGE_UNAVAILABLE/u);
  await runtime.exit().catch(() => undefined);
  await mounting.catch(() => undefined);
});

test("setScalingMode and setViewMode never read WebGL source off-tick when core frame count advanced", async () => {
  const fixture = await createMountFixture();
  let coreFrame = 1;
  let pauseState = 0;
  const runtime = createRuntime(fixture.config, {
    frameWindow: fixture.frameWindow,
    moduleFactory: async (options) => {
      options.canvas.width = 960;
      options.canvas.height = 540;
      options.onRuntimeInitialized();
      return {
        FS: { analyzePath: () => ({ exists: false }), streams: [] },
        _j2me_get_frame_count: () => coreFrame,
        _j2me_request_pause: (value) => { pauseState = value; },
        _j2me_get_pause_state: () => pauseState,
        callMain: () => {
          fixture.setSourceTag("frame-1-valid");
          options.print("HOST_BRIDGE_READY");
        }
      };
    }
  });

  try {
    await runtime.mount(fixture.target);
    fixture.flushRaf();
    assert.deepEqual(fixture.sourceReads, ["frame-1-valid"]);

    // Simulate core advancing to frame 2 and compositing clearing preserveDrawingBuffer:false.
    coreFrame = 2;
    fixture.setSourceTag("cleared-black-off-tick");
    fixture.displayPaints.length = 0;

    runtime.setScalingMode("SCALE2X");
    runtime.setViewMode("EMULATOR");
    runtime.setViewMode("LCD");
    runtime.setScalingMode("SHARP_FIT");

    // Off-tick mode switches must only re-present staging, never read the cleared WebGL source.
    assert.deepEqual(fixture.sourceReads, ["frame-1-valid"]);
    assert.ok(fixture.displayPaints.length >= 2);
    const shotWhileRunning = await (await runtime.screenshot()).text();
    assert.equal(shotWhileRunning, "frame-1-valid");

    // On the next animation frame tick, mirror() captures the freshly rendered frame 2.
    fixture.setSourceTag("frame-2-valid");
    fixture.flushRaf();
    assert.deepEqual(fixture.sourceReads, ["frame-1-valid", "frame-2-valid"]);
    const shotAfterRaf = await (await runtime.screenshot()).text();
    assert.equal(shotAfterRaf, "frame-2-valid");
  } finally {
    await runtime.exit().catch(() => undefined);
  }
});

test("pause and screenshot immediately after mount wait for first presented frame instead of capturing blank staging", async () => {
  const fixture = await createMountFixture();
  let coreFrame = 0;
  let pauseState = 0;
  let mainLoopPaused = false;
  const runtime = createRuntime(fixture.config, {
    frameWindow: fixture.frameWindow,
    moduleFactory: async (options) => {
      options.canvas.width = 960;
      options.canvas.height = 540;
      options.onRuntimeInitialized();
      return {
        FS: { analyzePath: () => ({ exists: false }), streams: [] },
        _j2me_get_frame_count: () => coreFrame,
        pauseMainLoop: () => { mainLoopPaused = true; },
        resumeMainLoop: () => { mainLoopPaused = false; },
        _j2me_request_pause: (value) => { pauseState = value; },
        _j2me_get_pause_state: () => pauseState,
        callMain: () => {
          options.print("HOST_BRIDGE_READY");
        }
      };
    }
  });

  try {
    await runtime.mount(fixture.target);
    // Immediately pause before mirror()'s first rAF has captured a frame.
    const pausing = runtime.pause();
    // Yield microtasks so GameRuntimeController.enqueue enters adapter.pause().
    await Promise.resolve();
    await Promise.resolve();
    // Core main loop must still be running until the initial frame is mirrored.
    assert.equal(mainLoopPaused, false);
    coreFrame = 1;
    fixture.setSourceTag("first-real-frame");
    fixture.flushRaf();
    await pausing;
    assert.equal(mainLoopPaused, true);

    const shot = await (await runtime.screenshot()).text();
    assert.equal(shot, "first-real-frame");
  } finally {
    await runtime.exit().catch(() => undefined);
  }
});

test("screenshot fails closed when no core frame has ever been captured", async () => {
  const fixture = await createMountFixture();
  let pauseState = 0;
  const runtime = createRuntime(fixture.config, {
    frameWindow: fixture.frameWindow,
    moduleFactory: async (options) => {
      options.canvas.width = 960;
      options.canvas.height = 540;
      options.onRuntimeInitialized();
      return {
        FS: { analyzePath: () => ({ exists: false }), streams: [] },
        _j2me_get_frame_count: () => 0,
        _j2me_request_pause: (value) => { pauseState = value; },
        _j2me_get_pause_state: () => pauseState,
        callMain: () => {
          options.print("HOST_BRIDGE_READY");
        }
      };
    }
  });

  try {
    await runtime.mount(fixture.target);
    const shotPromise = runtime.screenshot();
    for (let i = 0; i < 4; i += 1) {
      await Promise.resolve();
      fixture.flushRaf();
    }
    await assert.rejects(shotPromise, /PLAYER_SCREENSHOT_UNAVAILABLE/u);
  } finally {
    await runtime.exit().catch(() => undefined);
  }
});

test("mirror captures frames rendered before HOST_BRIDGE_READY so staging is populated when mount resolves", async () => {
  const fixture = await createMountFixture();
  let coreFrame = 0;
  let pauseState = 0;
  let emitReady = null;
  const runtime = createRuntime(fixture.config, {
    frameWindow: fixture.frameWindow,
    moduleFactory: async (options) => {
      options.canvas.width = 960;
      options.canvas.height = 540;
      options.onRuntimeInitialized();
      return {
        FS: { analyzePath: () => ({ exists: false }), streams: [] },
        _j2me_get_frame_count: () => coreFrame,
        _j2me_request_pause: (value) => { pauseState = value; },
        _j2me_get_pause_state: () => pauseState,
        callMain: () => {
          emitReady = () => options.print("HOST_BRIDGE_READY");
        }
      };
    }
  });

  try {
    const mounting = runtime.mount(fixture.target);
    while (!emitReady) await new Promise((resolve) => setTimeout(resolve, 2));
    // Core draws frame 1 on-tick during startup, then WebGL2 clears to black before HOST_BRIDGE_READY.
    coreFrame = 1;
    fixture.setSourceTag("startup-frame-1");
    fixture.flushRaf();
    fixture.setSourceTag("cleared-black-after-composite");
    emitReady();
    await mounting;

    // Immediate pause + screenshot without another core repaint must retain startup-frame-1.
    await runtime.pause();
    const shot = await (await runtime.screenshot()).text();
    assert.equal(shot, "startup-frame-1");
  } finally {
    await runtime.exit().catch(() => undefined);
  }
});

test("pause cancels mirror rAF and resume reschedules mirror strictly after module.resumeMainLoop", async () => {
  const fixture = await createMountFixture();
  let coreFrame = 1;
  let pauseState = 0;
  let emLoopRafId = 0;
  let emLoopPendingTag = "initial-frame";
  const emLoop = () => {
    emLoopRafId = 0;
    if (emLoopPendingTag) {
      fixture.setSourceTag(emLoopPendingTag);
      emLoopPendingTag = null;
      coreFrame += 1;
    }
    emLoopRafId = fixture.frameWindow.requestAnimationFrame(emLoop);
  };
  const runtime = createRuntime(fixture.config, {
    frameWindow: fixture.frameWindow,
    moduleFactory: async (options) => {
      options.canvas.width = 960;
      options.canvas.height = 540;
      options.onRuntimeInitialized();
      return {
        FS: { analyzePath: () => ({ exists: false }), streams: [] },
        _j2me_get_frame_count: () => coreFrame,
        pauseMainLoop: () => {
          if (emLoopRafId) {
            fixture.frameWindow.cancelAnimationFrame(emLoopRafId);
            emLoopRafId = 0;
          }
        },
        resumeMainLoop: () => {
          emLoopRafId = fixture.frameWindow.requestAnimationFrame(emLoop);
        },
        _j2me_request_pause: (value) => { pauseState = value; },
        _j2me_get_pause_state: () => pauseState,
        callMain: () => {
          emLoopRafId = fixture.frameWindow.requestAnimationFrame(emLoop);
          options.print("HOST_BRIDGE_READY");
        }
      };
    }
  });

  try {
    await runtime.mount(fixture.target);
    fixture.flushRaf();
    assert.equal(await (await runtime.screenshot()).text(), "initial-frame");

    await runtime.pause();
    // Paused runtime must not keep an idle mirror rAF spinning.
    assert.equal(fixture.pendingRafCount(), 0);

    await runtime.resume();
    // Simulate WebGL2 preserveDrawingBuffer:false clearing between composite ticks.
    fixture.setSourceTag("cleared-after-composite");
    emLoopPendingTag = "post-resume-frame";
    fixture.flushRaf();
    // Emscripten's main loop must run before mirror so mirror captures post-resume-frame
    // in the same animation frame instead of reading cleared pixels on the next tick.
    assert.equal(await (await runtime.screenshot()).text(), "post-resume-frame");
  } finally {
    if (emLoopRafId) fixture.frameWindow.cancelAnimationFrame(emLoopRafId);
    await runtime.exit().catch(() => undefined);
  }
});

test("mount waits one animation frame after HOST_BRIDGE_READY so a queued MIDlet first frame replaces any startup-menu frame", async () => {
  const fixture = await createMountFixture({ maxTimeoutMs: 250 });
  let coreFrame = 1;
  let pauseState = 0;
  let emitReady = null;
  let queuedMidletRender = false;
  let emLoopRafId = 0;
  const emLoop = () => {
    emLoopRafId = 0;
    if (queuedMidletRender) {
      queuedMidletRender = false;
      coreFrame = 2;
      fixture.setSourceTag("midlet-first-frame");
    }
    emLoopRafId = fixture.frameWindow.requestAnimationFrame(emLoop);
  };
  const runtime = createRuntime(fixture.config, {
    frameWindow: fixture.frameWindow,
    moduleFactory: async (options) => {
      options.canvas.width = 960;
      options.canvas.height = 540;
      options.onRuntimeInitialized();
      return {
        FS: { analyzePath: () => ({ exists: false }), streams: [] },
        _j2me_get_frame_count: () => coreFrame,
        pauseMainLoop: () => {
          if (emLoopRafId) {
            fixture.frameWindow.cancelAnimationFrame(emLoopRafId);
            emLoopRafId = 0;
          }
        },
        _j2me_request_pause: (value) => { pauseState = value; },
        _j2me_get_pause_state: () => pauseState,
        callMain: () => {
          emLoopRafId = fixture.frameWindow.requestAnimationFrame(emLoop);
          emitReady = () => options.print("HOST_BRIDGE_READY");
        }
      };
    }
  });

  try {
    let mounted = false;
    const mounting = runtime.mount(fixture.target).then(() => { mounted = true; });
    while (!emitReady) await new Promise((resolve) => setTimeout(resolve, 2));

    // Frame 1 is the startup/MIDlet-selector menu captured while loading === true.
    fixture.setSourceTag("startup-selector-menu");
    fixture.flushRaf();

    // Now the chosen MIDlet queues GDesktop.flush for the next rAF and emits HOST_BRIDGE_READY.
    queuedMidletRender = true;
    emitReady();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(mounted, false, "mount must wait for the queued animation frame before resolving");

    // Next browser animation frame runs emLoop (renders midlet-first-frame), mirror, then resolves mount.
    fixture.flushRaf();
    await mounting;
    assert.equal(mounted, true);

    await runtime.pause();
    assert.equal(await (await runtime.screenshot()).text(), "midlet-first-frame");
  } finally {
    if (emLoopRafId) fixture.frameWindow.cancelAnimationFrame(emLoopRafId);
    await runtime.exit().catch(() => undefined);
  }
});

test("screenshot aborts with AbortError when exit races with waitForPresentedFrame", async () => {
  const fixture = await createMountFixture({ maxTimeoutMs: 250 });
  let pauseState = 0;
  const runtime = createRuntime(fixture.config, {
    frameWindow: fixture.frameWindow,
    moduleFactory: async (options) => {
      options.canvas.width = 960;
      options.canvas.height = 540;
      options.onRuntimeInitialized();
      return {
        FS: { analyzePath: () => ({ exists: false }), streams: [] },
        _j2me_get_frame_count: () => 0,
        _j2me_request_pause: (value) => { pauseState = value; },
        _j2me_get_pause_state: () => pauseState,
        callMain: () => { options.print("HOST_BRIDGE_READY"); }
      };
    }
  });

  try {
    const mounting = runtime.mount(fixture.target);
    await new Promise((resolve) => setTimeout(resolve, 30));
    fixture.flushRaf();
    await mounting;

    const shotPromise = runtime.screenshot();
    await Promise.resolve();
    await Promise.resolve();
    const exiting = runtime.exit();
    const err = await shotPromise.then(() => null, (error) => error);
    await exiting;
    assert.equal(err?.name, "AbortError");
  } finally {
    await runtime.exit().catch(() => undefined);
  }
});

test("waitForPresentedFrame settles promptly on visibilitychange when tab becomes hidden", async () => {
  const fixture = await createMountFixture({ maxTimeoutMs: 250 });
  let pauseState = 0;
  const runtime = createRuntime(fixture.config, {
    frameWindow: fixture.frameWindow,
    moduleFactory: async (options) => {
      options.canvas.width = 960;
      options.canvas.height = 540;
      options.onRuntimeInitialized();
      return {
        FS: { analyzePath: () => ({ exists: false }), streams: [] },
        _j2me_get_frame_count: () => 0,
        _j2me_request_pause: (value) => { pauseState = value; },
        _j2me_get_pause_state: () => pauseState,
        callMain: () => { options.print("HOST_BRIDGE_READY"); }
      };
    }
  });

  try {
    const mounting = runtime.mount(fixture.target);
    await new Promise((resolve) => setTimeout(resolve, 30));
    fixture.flushRaf();
    await mounting;

    const start = Date.now();
    const shotPromise = runtime.screenshot();
    await Promise.resolve();
    await Promise.resolve();
    fixture.frameWindow.document.hidden = true;
    fixture.frameWindow.document.dispatchEvent(new Event("visibilitychange"));
    await assert.rejects(shotPromise, /PLAYER_SCREENSHOT_UNAVAILABLE/u);
    assert.ok(Date.now() - start < 30, "hidden tab must abort frame wait promptly instead of waiting out timers");
  } finally {
    await runtime.exit().catch(() => undefined);
  }
});
