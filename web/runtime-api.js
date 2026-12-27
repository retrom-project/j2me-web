import { LcdPresenter } from "./lcd-presenter.js";
import { loadModuleFactory } from "./runtime-module-loader.js";
import { loadCachedJar } from "./jar-cache.js";
import { CHECKPOINT_FORMAT, decodeCheckpoint, encodeCheckpoint, measureCheckpoint } from "./checkpoint-codec.js";
import { assertCompleteRmsTree } from "./rms-storage.js";
import { RmsSaveTracker } from "./rms-save-tracker.js";
import { installAudioActivation, resumeRuntimeAudio, suspendRuntimeAudio, closeRuntimeAudio } from "./audio-policy.js";
import { createAudioTranscoder } from "./media-transcoder.js";
import { GameRuntimeController } from "./runtime-controller.js";
import { INPUT_PROBE_KIND, consumeInputProbe } from "./input-probe.js";
import { KEY_STATE_PROBE_KIND, consumeKeyStateProbe } from "./key-state-probe.js";
import { GC_PROBE_KIND, consumeGcProbe } from "./gc-probe.js";
import { GRAPHICS_PROBE_KIND, consumeGraphicsProbe } from "./graphics-probe.js";
import {
  encodeCoreProfile,
  resolveCompatibilityProfile,
  validCompatibilityProfileOverride
} from "./compatibility-profiles.js";
import {
  VIDEO_SCALING_MODES,
  computePresentationSize,
  validScalingMode
} from "./video-scaling.js";
import { VIRTUAL_KEY_ACTIONS, keyDescriptor } from "./virtual-keypad.js";

export const J2ME_ADAPTER_KIND = "J2ME_MINIJVM_WEB";
export const J2ME_ADAPTER_ID = "j2me-minijvm-web";
export const J2ME_ADAPTER_ABI = "j2me-rms";
export const J2ME_CONTENT_SOURCE = "J2ME_JAR_V1";

const persistenceRoot = "/appdata/freej2meonminijvm.jar/rms/rms";
const maximumJarBytes = 128 * 1024 * 1024;
const MEDIA_PROBE_KIND = "J2ME_MEDIA_V1";
const capabilities = Object.freeze({
  checkpoint: true,
  compatibilityProfiles: true,
  contentSources: Object.freeze([J2ME_CONTENT_SOURCE]),
  frameCounter: true,
  pause: true,
  screenshot: true,
  standardGamepad: true,
  virtualKeyInput: true,
  virtualKeyActions: VIRTUAL_KEY_ACTIONS,
  validationProbes: Object.freeze([
    INPUT_PROBE_KIND, KEY_STATE_PROBE_KIND, GC_PROBE_KIND, MEDIA_PROBE_KIND, GRAPHICS_PROBE_KIND
  ]),
  videoScalingModes: VIDEO_SCALING_MODES,
  volume: true
});

export const runtimeAdapter = Object.freeze({
  automaticViewport: true,
  adapterAbi: J2ME_ADAPTER_ABI,
  adapterId: J2ME_ADAPTER_ID,
  adapterKind: J2ME_ADAPTER_KIND,
  capabilities,
  checkpointFormat: CHECKPOINT_FORMAT,
  gameCompatibilityLine: "j2me-jar-v1",
  readableSaveAbis: Object.freeze(["j2me-rms-v1"]),
  saveAbi: "j2me-rms-v1",
  pauseSemantics: "VM_SAFEPOINTS",
  screenshotSemantics: "LOGICAL_VIEWPORT",
  browserStorageNamespace: "JAR_SHA256",
  frameCounterSemantics: "CORE_PRESENTED_FRAMES"
});

export function createRuntime(config, options = {}) {
  validateRuntimeConfig(config);
  validateRuntimeOptions(options);
  return new GameRuntimeController(
    (target, reportProgress, reportExitRequested, reportFailure, signal, requestStartupInteraction) => mountJ2me(
      config, target, { ...options, signal, requestStartupInteraction }, reportProgress, reportExitRequested, reportFailure
    ),
    capabilities,
    options.signal ?? null
  );
}

export async function mountRuntime(config, target, options = {}) {
  const runtime = createRuntime(config, options);
  await runtime.mount(target);
  return runtime;
}

export function describeRuntime(config) {
  validateRuntimeConfig(config);
  return {
    crossOriginFrame: false,
    requiresThreads: true,
    runtimeBaseUrl: normalizedBase(config.adapter.runtimeBaseUrl)
  };
}

export function validateRuntimeConfig(config) {
  const adapter = config?.adapter;
  const source = config?.source;
  if (!config || typeof config !== "object" || !boundedText(config.sessionId, 200) ||
    !validDigest(config.contentDigest) || adapter?.adapterKind !== J2ME_ADAPTER_KIND ||
    adapter.adapterId !== J2ME_ADAPTER_ID || !validUrl(adapter.runtimeBaseUrl) ||
    !validStorage(adapter.storage) || adapter.viewport !== undefined && !validViewport(adapter.viewport) ||
    !validCompatibilityProfileOverride(adapter.compatibilityProfile) ||
    adapter.scalingMode !== undefined && !validScalingMode(adapter.scalingMode) ||
    source?.kind !== J2ME_CONTENT_SOURCE || !boundedText(source.name, 500) ||
    !validUrl(source.url, true) || !Number.isSafeInteger(source.sizeBytes) ||
    source.sizeBytes <= 0 || source.sizeBytes > maximumJarBytes || !validDigest(source.sha256) ||
    source.sha256.toLowerCase() !== config.contentDigest.toLowerCase()) {
    throw new Error("J2ME_RUNTIME_CONFIG_INVALID");
  }
}

export async function sha256Hex(value, cryptoObject = globalThis.crypto) {
  if (!cryptoObject?.subtle) throw new Error("J2ME_RUNTIME_UNAVAILABLE");
  const bytes = copyBytes(value);
  const digest = await cryptoObject.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function mountJ2me(config, target, options, reportProgress, reportExitRequested, reportFailure) {
  const frameWindow = options.frameWindow ?? target?.ownerDocument?.defaultView;
  const document = target?.ownerDocument;
  if (!document || !frameWindow || document !== frameWindow.document || !browserSupported(frameWindow)) {
    throw new Error("J2ME_RUNTIME_UNAVAILABLE");
  }

  const restored = options.restorePayload == null
    ? null
    : decodeCheckpoint(options.restorePayload, config.contentDigest);
  const saveTracker = new RmsSaveTracker(config.contentDigest, restored?.files);
  const signal = options.signal;
  signal.throwIfAborted();
  const jarBytes = await loadCachedJar(config.source, frameWindow, signal,
    () => fetchJar(config.source, frameWindow, reportProgress, signal));
  reportProgress({ phase: "PROJECT_CONTENT", loadedBytes: jarBytes.length, totalBytes: config.source.sizeBytes });
  signal.throwIfAborted();
  const hasExplicitViewport = Boolean(config.adapter.viewport || config.adapter.compatibilityProfile?.viewport);
  const manifestViewport = hasExplicitViewport ? null : await detectManifestViewport(jarBytes);
  const profile = resolveCompatibilityProfile(config.source, {
    ...config.adapter.compatibilityProfile,
    ...(manifestViewport ? { viewport: manifestViewport } : {}),
    ...(config.adapter.viewport ? { viewport: config.adapter.viewport } : {})
  });
  const initialScalingMode = config.adapter.scalingMode ?? "SHARP_FIT";
  const effectiveViewport = (profile.rotation === 90 || profile.rotation === 270)
    ? { width: profile.viewport.height, height: profile.viewport.width }
    : { ...profile.viewport };
  const surface = createSurface(document, frameWindow, effectiveViewport, initialScalingMode);
  const enableAutoCrop = !hasExplicitViewport && !manifestViewport &&
    effectiveViewport.width === 240 && effectiveViewport.height === 320;
  const presenter = new LcdPresenter(surface, {
    autoCrop: enableAutoCrop,
    onPresentViewportChange: (next) => {
      applyPresentViewport(surface, next, scalingMode);
      diagnostic(`presentation auto-crop ${next.width}x${next.height} (logical ${effectiveViewport.width}x${effectiveViewport.height})`);
    }
  });
  target.replaceChildren(surface.root);
  const runtimeBaseUrl = new URL(normalizedBase(config.adapter.runtimeBaseUrl), document.baseURI);
  const previousMediaTranscode = frameWindow.__j2meMediaTranscode;
  const previousAudioProfile = frameWindow.__j2meAudioProfile;
  const mediaTranscoder = profile.audio.transcodeFallback
    ? createAudioTranscoder(runtimeBaseUrl, frameWindow)
    : null;
  const mediaTranscode = mediaTranscoder
    ? (bytes) => mediaTranscoder.transcode(bytes)
    : null;
  frameWindow.__j2meMediaTranscode = mediaTranscode;
  frameWindow.__j2meAudioProfile = { gain: profile.audio.gain, masterGain: 1 };
  const moduleOptions = {};
  const initialized = deferred();
  let module = null;
  let exited = false;
  let loading = true;
  let paused = false;
  let mirrorFrame = 0;
  let mirrorCount = 0;
  let viewMode = "LCD";
  let viewport = { ...effectiveViewport };
  let scalingMode = initialScalingMode;
  let exitReported = false;
  let coreFailed = false;
  let coreError = null;
  const hostBridgeReady = deferred();
  let startupWaiting = false;
  let startupLastExecution = frameWindow.performance.now();
  let startupChoiceRequested = false;
  const browserStorageRoot = `/j2me-rms/${config.contentDigest.toLowerCase()}`;
  let lastRmsSignature = null;
  let lastRmsFiles = null;
  const pressedGamepadKeys = new Set();
  const pressedVirtualKeys = new Set();
  let inputProbe = null;
  let keyStateProbe = null;
  let gcProbe = null;
  let graphicsProbe = null;

  const diagnostic = (message) => {
    try { options.onDiagnostic?.({ runtime: "j2me", message: String(message) }); }
    catch { /* Host diagnostics must not interrupt core execution. */ }
  };
  const fatal = (reason) => {
    if (exited || coreFailed) return;
    coreFailed = true;
    const error = stableJ2meError(reason);
    coreError = error;
    initialized.reject(error);
    hostBridgeReady.reject(error);
    void reportFailure(error);
  };
  // Either deferred can reject before its corresponding await is reached.
  initialized.promise.catch(() => undefined);
  hostBridgeReady.promise.catch(() => undefined);
  const reportCoreOutput = (message, error = false) => {
    const nextInputProbe = consumeInputProbe(message, inputProbe);
    if (nextInputProbe !== inputProbe) {
      inputProbe = nextInputProbe;
      return;
    }
    const nextKeyStateProbe = consumeKeyStateProbe(message, keyStateProbe);
    if (nextKeyStateProbe !== keyStateProbe) {
      keyStateProbe = nextKeyStateProbe;
      return;
    }
    const nextGcProbe = consumeGcProbe(message, gcProbe);
    if (nextGcProbe !== gcProbe) {
      gcProbe = nextGcProbe;
      return;
    }
    const nextGraphicsProbe = consumeGraphicsProbe(message, graphicsProbe);
    if (nextGraphicsProbe !== graphicsProbe) {
      graphicsProbe = nextGraphicsProbe;
      return;
    }
    diagnostic(`${error ? "[error] " : ""}${message}`);
    const text = String(message).trim();
    if (!error && /^(?:\[j2me-web\] )?HOST_STARTUP_EXECUTING(?: [1-9][0-9]{0,3})?$/u.test(text)) {
      startupWaiting = false;
      startupLastExecution = frameWindow.performance.now();
    }
    const choicesMatch = !error && !startupChoiceRequested
      ? /^(?:\[j2me-web\] )?HOST_STARTUP_CHOICES (.+)$/u.exec(text)
      : null;
    if (choicesMatch) {
      startupChoiceRequested = true;
      const encoded = choicesMatch[1];
      try {
        const choices = encoded.split(",").map(entry => {
          const [id, hex] = entry.split("=");
          if (!/^[1-9][0-9]{0,3}$/u.test(id) || !/^(?:[a-f0-9]{2})*$/u.test(hex)) throw new Error("J2ME_STARTUP_CHOICES_INVALID");
          return {id, label: new TextDecoder().decode(Uint8Array.from(hex.match(/../gu) ?? [], byte => parseInt(byte, 16)))};
        });
        startupWaiting = true;
        Promise.resolve(options.requestStartupInteraction({id: "midlet-entry", title: "选择启动入口", choices})).then(id => {
          if (exited || signal.aborted) return;
          module.FS.writeFile("/appdata/freej2meonminijvm.jar/j2me-web-startup-choice", String(id));
          startupWaiting = false;
          startupLastExecution = frameWindow.performance.now();
        }).catch(error => { if (!signal.aborted && !exited) fatal(error); });
      } catch (error) { fatal(error); }
    }
    if (!error && /^(?:\[j2me-web\] )?HOST_BRIDGE_READY$/u.test(text)) hostBridgeReady.resolve();
    const failedMatch = !error ? /^(?:\[j2me-web\] )?HOST_BRIDGE_FAILED(?: (.*))?$/u.exec(text) : null;
    if (failedMatch) {
      const reason = (failedMatch[1] ?? "").trim();
      fatal(new Error("J2ME_STARTUP_FAILED", {cause: new Error(reason)}));
    }
    if (!exitReported && (/^(?:\[j2me-web\] )?MIDLET_EXIT_REQUESTED$/u.test(text) ||
      /MIDlet sent Destroyed Notification|APP TERMINATED!/u.test(text))) {
      exitReported = true;
      reportExitRequested();
    }
  };

  Object.assign(moduleOptions, {
    noInitialRun: true,
    arguments: [
      "-Xmx128M",
      "-bootclasspath", "/lib/minijvm_rt.jar",
      "-cp", "/lib/glfw_gui.jar:/lib/xgui.jar:/lib/webj2me.jar",
      "org.j2me.web.WebLauncher"
    ],
    canvas: surface.source,
    locateFile(path) { return new URL(path, runtimeBaseUrl).href; },
    preRun: [() => prepareFileSystem(
      moduleOptions,
      jarBytes,
      profile,
      config.adapter.storage,
      config.contentDigest.toLowerCase(),
      restored,
      reportProgress,
      diagnostic,
      fatal,
      signal
    )],
    print(message) { reportCoreOutput(message, false); },
    printErr(message) { reportCoreOutput(message, true); },
    setStatus(message) {
      if (!message) return;
      const progress = /Downloading data\.\.\. \((\d+)\/(\d+)\)/u.exec(message);
      if (progress) {
        reportProgress({
          phase: "RUNTIME_ASSET",
          loadedBytes: Number(progress[1]),
          totalBytes: Number(progress[2])
        });
      } else diagnostic(message);
    },
    onRuntimeInitialized() { initialized.resolve(); },
    onAbort: fatal
  });

  const inputGate = installInputGate(frameWindow, () => loading || startupWaiting || paused || exited);
  const releaseInput = () => {
    releaseKeys(frameWindow, surface.source, pressedGamepadKeys, profile);
    releaseKeys(frameWindow, surface.source, pressedVirtualKeys, profile);
  };
  const hidden = () => { if (document.hidden) frameWindow.dispatchEvent(new frameWindow.Event("blur")); };
  // Wasm callbacks and queued browser tasks can throw outside Emscripten's
  // onAbort boundary. The isolated runtime frame owns these uncaught failures.
  const exception = (reason) => fatal(typeof reason?.message === "string" ? reason : new Error(String(reason)));
  const uncaught = (event) => {
    // Browser notifications without an exception or source location (e.g.
    // deferred resize delivery) do not indicate a failed execution task.
    if (event.error == null && !(event.lineno > 0 || event.colno > 0)) return;
    exception(event.error ?? new Error(event.message || "J2ME_RUNTIME_UNCAUGHT"));
  };
  const rejected = (event) => exception(event.reason);
  frameWindow.addEventListener("error", uncaught);
  frameWindow.addEventListener("unhandledrejection", rejected);
  frameWindow.addEventListener("blur", releaseInput, true);
  document.addEventListener("visibilitychange", hidden);
  const pointerHandlers = installPointerForwarding(surface, frameWindow, () => {
    surface.source.focus({ preventScroll: true });
    resumeRuntimeAudio(frameWindow);
  }, () => !loading && !startupWaiting && !paused && !exited);
  const audioActivation = installAudioActivation({
    frameWindow,
    targets: [surface.source, surface.display],
    isActive: () => !paused && !exited
  });
  applyViewMode(surface, viewMode);

  function mirror() {
    mirrorFrame = 0;
    if (exited || paused) return;
    const frame = module?._j2me_get_frame_count?.() ?? 0;
    if (frame > 0) presenter.sync(frame, !loading && viewMode === "LCD");
    if (!loading && !startupWaiting) {
      if (document.hasFocus() && !document.hidden) updateGamepad(frameWindow, surface.source, pressedGamepadKeys, profile);
      else releaseKeys(frameWindow, surface.source, pressedGamepadKeys, profile);
      mirrorCount += 1;
      if (mirrorCount % 30 === 0) resumeRuntimeAudio(frameWindow);
    }
    mirrorFrame = frameWindow.requestAnimationFrame(mirror);
  }

  try {
    const createModule = options.moduleFactory ?? await loadModuleFactory(runtimeBaseUrl, frameWindow, signal);
    signal.throwIfAborted();
    if (!options.moduleFactory) {
      const [wasmBinary, data] = await Promise.all([
        fetchRuntimeAsset(new URL("runtime.wasm", runtimeBaseUrl), frameWindow, signal),
        fetchRuntimeAsset(new URL("runtime.data", runtimeBaseUrl), frameWindow, signal)
      ]);
      moduleOptions.wasmBinary = wasmBinary;
      moduleOptions.getPreloadedPackage = () => data;
    }
    signal.throwIfAborted();
    const creating = Promise.resolve(createModule(moduleOptions));
    creating.then((lateModule) => { if (exited) disposeModule(lateModule); }, () => undefined);
    module = await withTimeout(frameWindow, creating, 60000, "J2ME_RUNTIME_INIT_TIMEOUT", signal);
    await abortable(initialized.promise, signal);
    signal.throwIfAborted();
    if (typeof module.callMain !== "function") throw new Error("J2ME_RUNTIME_ASSET_INVALID");
    module.callMain(moduleOptions.arguments);
    // Start mirroring immediately after Emscripten registers its main loop so
    // the first frame rendered before HOST_BRIDGE_READY is captured on-tick
    // before compositing clears the preserveDrawingBuffer:false WebGL2 surface.
    mirrorFrame = frameWindow.requestAnimationFrame(mirror);
    // User think time has no execution deadline. Only a published, actionable
    // choice suspends this clock; parsing/loading/selected startup remain bounded.
    let ready = false;
    hostBridgeReady.promise.then(() => { ready = true; }, () => undefined);
    while (!ready) {
      signal.throwIfAborted();
      if (coreError) throw coreError;
      if (!startupWaiting && frameWindow.performance.now() - startupLastExecution > 60000)
        throw new Error("J2ME_HOST_BRIDGE_UNAVAILABLE");
      await new Promise(resolve => frameWindow.setTimeout(resolve, 20));
    }
    // Wait one browser animation frame so any pending GDesktop.flush queued
    // right before firstFramePresented/HOST_BRIDGE_READY is swapped by
    // Emscripten's main loop and captured by mirror() before mount() resolves.
    await waitForAnimationFrame();
    if (coreError) throw coreError;
    signal.throwIfAborted();
    loading = false;
    if (presenter.frame !== null) presenter.sync(presenter.frame, viewMode === "LCD");
    surface.source.focus({ preventScroll: true });
    resumeRuntimeAudio(frameWindow);
  } catch (error) {
    await cleanup();
    throw stableJ2meError(coreError ?? error);
  }

  async function flushStorage() {
    if (config.adapter.storage !== "BROWSER" || !module?.FS?.filesystems?.IDBFS) return;
    await syncFileSystem(module.FS, false);
  }

  function isOpenRmsWriteStream(stream) {
    if (!stream?.path || (stream.flags & 3) === 0) return false;
    return stream.path.startsWith(`${persistenceRoot}/`) ||
      (config.adapter.storage === "BROWSER" && stream.path.startsWith(`${browserStorageRoot}/`));
  }

  function checkpointAvailability() {
    if (exited || !module?.FS) return { available: false, blocker: "NOT_READY" };
    try {
      const meta = readRmsFiles(module.FS, false);
      measureCheckpoint(meta);
      if (module.FS.streams.some(isOpenRmsWriteStream)) {
        lastRmsSignature = null;
        lastRmsFiles = null;
        return saveTracker.invalidate();
      }
      const signature = rmsMetadataSignature(meta);
      if (signature !== lastRmsSignature || lastRmsFiles === null) {
        lastRmsFiles = readRmsFiles(module.FS, true);
        lastRmsSignature = signature;
      }
      return saveTracker.observe(lastRmsFiles, frameWindow.performance.now());
    } catch (error) {
      lastRmsSignature = null;
      lastRmsFiles = null;
      saveTracker.invalidate();
      return { available: false, blocker: /^J2ME_CHECKPOINT_/u.test(error?.message) ? "UNSUPPORTED" : "BUSY" };
    }
  }

  async function cleanup() {
    if (exited) return;
    exited = true;
    if (mirrorFrame) {
      frameWindow.cancelAnimationFrame(mirrorFrame);
      mirrorFrame = 0;
    }
    releaseKeys(frameWindow, surface.source, pressedGamepadKeys, profile);
    releaseKeys(frameWindow, surface.source, pressedVirtualKeys, profile);
    audioActivation.remove();
    mediaTranscoder?.close();
    if (frameWindow.__j2meMediaTranscode === mediaTranscode) {
      if (previousMediaTranscode === undefined) delete frameWindow.__j2meMediaTranscode;
      else frameWindow.__j2meMediaTranscode = previousMediaTranscode;
    }
    if (frameWindow.__j2meAudioProfile?.gain === profile.audio.gain) {
      if (previousAudioProfile === undefined) delete frameWindow.__j2meAudioProfile;
      else frameWindow.__j2meAudioProfile = previousAudioProfile;
    }
    pointerHandlers.remove();
    frameWindow.removeEventListener("error", uncaught);
    frameWindow.removeEventListener("unhandledrejection", rejected);
    frameWindow.removeEventListener("blur", releaseInput, true);
    document.removeEventListener("visibilitychange", hidden);
    surface.resizeObserver?.disconnect();
    disposeModule(module ?? moduleOptions);
    pauseAudio(frameWindow);
    inputGate.remove();
    target.replaceChildren();
    await closeRuntimeAudio(frameWindow);
  }

  return {
    checkpoint: async () => {
      if (exited) throw new Error("J2ME_RUNTIME_INVALID_STATE");
      const wasPaused = paused;
      if (!wasPaused) await pauseCore();
      try {
        if (!checkpointAvailability().available) throw new Error("J2ME_CHECKPOINT_UNAVAILABLE");
        await flushStorage();
        const files = readRmsFiles(module.FS);
        assertCompleteRmsTree(files);
        return { bytes: encodeCheckpoint(config.contentDigest, files), format: CHECKPOINT_FORMAT };
      } finally { if (!wasPaused && !exited && !signal.aborted) await resumeCore(); }
    },
    acknowledgeCheckpoint: async (payload) => {
      if (payload?.format !== CHECKPOINT_FORMAT) throw new Error("J2ME_CHECKPOINT_INVALID");
      saveTracker.acknowledge(decodeCheckpoint(payload.bytes, config.contentDigest).files);
    },
    exit: async () => {
      if (exited) return;
      try {
        if (!coreFailed) {
          if (!paused) await pauseCore(true);
          else await waitCoreState(1, true);
          await flushStorage();
        }
      } finally { await cleanup(); }
    },
    getCanvas: () => surface.display,
    getCheckpointAvailability: checkpointAvailability,
    getFrameCount: () => module?._j2me_get_frame_count?.() ?? 0,
    getScalingMode: () => scalingMode,
    getValidationProbe: (kind) => {
      if (kind === INPUT_PROBE_KIND) return inputProbe;
      if (kind === KEY_STATE_PROBE_KIND) return keyStateProbe;
      if (kind === GC_PROBE_KIND) return gcProbe;
      if (kind === MEDIA_PROBE_KIND) return mediaProbe(frameWindow, mediaTranscoder);
      if (kind === GRAPHICS_PROBE_KIND) return graphicsProbe;
      return null;
    },
    pause: pauseCore,
    resume: resumeCore,
    screenshot: async () => {
      if (!paused && presenter.frame === null) {
        await waitForPresentedFrame();
        signal.throwIfAborted();
      }
      if (presenter.frame === null) {
        throw new Error("PLAYER_SCREENSHOT_UNAVAILABLE");
      }
      const present = surface.presentViewport ?? surface.logicalViewport;
      if (present.width !== surface.logicalViewport.width || present.height !== surface.logicalViewport.height) {
        const cropped = surface.staging.ownerDocument.createElement("canvas");
        cropped.width = present.width;
        cropped.height = present.height;
        const ctx = cropped.getContext("2d", { alpha: false });
        if (ctx) {
          ctx.imageSmoothingEnabled = false;
          ctx.drawImage(surface.staging, 0, 0, present.width, present.height, 0, 0, present.width, present.height);
          return canvasBlob(cropped);
        }
      }
      return canvasBlob(surface.staging);
    },
    setVolume: (value) => {
      frameWindow.__j2meAudioProfile.masterGain = value;
      const audio = frameWindow.__j2meWebAudio;
      if (audio?.items) {
        for (const item of audio.items.values()) {
          item.masterGain = value;
          if (item.gain) item.gain.gain.value = item.volume * item.profileGain * value;
        }
      }
      for (const device of frameWindow.miniaudio?.devices || []) {
        if (device?.gainNode?.gain) device.gainNode.gain.value = value;
      }
    },
    setScalingMode: (mode) => {
      if (!validScalingMode(mode)) throw new Error("J2ME_SCALING_MODE_INVALID");
      scalingMode = mode;
      resizeDisplay(surface, viewport, scalingMode, surface.presentViewport ?? viewport);
      // Never read the preserveDrawingBuffer:false WebGL2 source off-tick;
      // re-present the retained logical frame from staging until mirror()
      // captures newer core frames inside requestAnimationFrame.
      presenter.invalidate(false);
      if (presenter.frame !== null) presenter.sync(presenter.frame, viewMode === "LCD");
      surface.source.focus({ preventScroll: true });
    },
    setInput: (action, pressed, options) => {
      if (!VIRTUAL_KEY_ACTIONS.includes(action) || typeof pressed !== "boolean") {
        throw new Error("J2ME_INPUT_INVALID");
      }
      if (loading || startupWaiting || paused || exited) return;
      const alreadyPressed = pressedVirtualKeys.has(action);
      if (pressed && alreadyPressed && options?.repeat === true) {
        dispatchAction(frameWindow, surface.source, action, true, profile, true);
        return;
      }
      if (pressed === alreadyPressed) return;
      dispatchAction(frameWindow, surface.source, action, pressed, profile, false);
      if (pressed) pressedVirtualKeys.add(action);
      else pressedVirtualKeys.delete(action);
    },
    setViewMode: (mode) => {
      viewMode = mode;
      applyViewMode(surface, viewMode);
      // Never read the preserveDrawingBuffer:false WebGL2 source off-tick;
      // re-present the retained logical frame from staging until mirror()
      // captures newer core frames inside requestAnimationFrame.
      presenter.invalidate(false);
      if (presenter.frame !== null) presenter.sync(presenter.frame, viewMode === "LCD");
      surface.source.focus({ preventScroll: true });
    },
    setViewport: (value) => {
      if (!validViewport(value)) throw new Error("J2ME_VIEWPORT_INVALID");
      viewport = { width: value.width, height: value.height };
      presenter.disableAutoCrop();
      resizeDisplay(surface, viewport, scalingMode, viewport);
      // Never read the preserveDrawingBuffer:false WebGL2 source off-tick;
      // resizeDisplay retains the previous logical frame in staging until
      // the next core presentation updates it inside requestAnimationFrame.
      presenter.invalidate(false);
      if (presenter.frame !== null) presenter.sync(presenter.frame, viewMode === "LCD");
    },
    unlockAudio: () => resumeRuntimeAudio(frameWindow)
  };

  function waitForAnimationFrame(timeoutMs = 250) {
    if (exited || paused || signal.aborted || document.hidden) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      let rafId = 0;
      const finish = () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", finish);
        document.removeEventListener("visibilitychange", onVisibility);
        frameWindow.clearTimeout(timer);
        if (rafId) frameWindow.cancelAnimationFrame?.(rafId);
        resolve();
      };
      const onVisibility = () => {
        if (document.hidden) finish();
      };
      signal.addEventListener("abort", finish, { once: true });
      document.addEventListener("visibilitychange", onVisibility);
      const timer = frameWindow.setTimeout(finish, timeoutMs);
      rafId = frameWindow.requestAnimationFrame(finish);
    });
  }

  async function waitForPresentedFrame(maxFrames = 3) {
    for (let attempt = 0; attempt < maxFrames && presenter.frame === null && !paused && !exited && !document.hidden && !signal.aborted; attempt += 1) {
      await waitForAnimationFrame();
    }
  }

  async function pauseCore(allowAborted = false) {
    if (exited || paused) throw new Error("J2ME_RUNTIME_INVALID_STATE");
    try {
      if (!allowAborted && presenter.frame === null) {
        await waitForPresentedFrame();
        if (exited || paused) throw new Error("J2ME_RUNTIME_INVALID_STATE");
        signal.throwIfAborted();
      }
      releaseKeys(frameWindow, surface.source, pressedGamepadKeys, profile);
      releaseKeys(frameWindow, surface.source, pressedVirtualKeys, profile);
      frameWindow.dispatchEvent(new frameWindow.Event("blur"));
      paused = true;
      if (mirrorFrame) {
        frameWindow.cancelAnimationFrame(mirrorFrame);
        mirrorFrame = 0;
      }
      module.pauseMainLoop?.();
      pauseAudio(frameWindow);
      if (typeof module._j2me_request_pause !== "function") throw new Error("J2ME_RUNTIME_ASSET_INVALID");
      module._j2me_request_pause(1);
      await waitCoreState(1, allowAborted);
      pauseAudio(frameWindow);
    } catch (error) {
      if (!signal.aborted) fatal(error);
      throw error;
    }
  }

  async function resumeCore() {
    if (exited || !paused) throw new Error("J2ME_RUNTIME_INVALID_STATE");
    try {
      module._j2me_request_pause(0);
      await waitCoreState(0);
      paused = false;
      module.resumeMainLoop?.();
      // Reschedule mirror strictly after module.resumeMainLoop() so Emscripten's
      // main loop stays ahead of mirror in the rAF queue and never leaves
      // preserveDrawingBuffer:false WebGL2 reads one frame behind compositing.
      if (mirrorFrame) frameWindow.cancelAnimationFrame(mirrorFrame);
      mirrorFrame = frameWindow.requestAnimationFrame(mirror);
      resumeRuntimeAudio(frameWindow);
      surface.source.focus({ preventScroll: true });
    } catch (error) {
      if (!signal.aborted) fatal(error);
      throw error;
    }
  }

  async function waitCoreState(expected, allowAborted = false) {
    const deadline = Date.now() + 10000;
    while (module._j2me_get_pause_state() !== expected) {
      if (!allowAborted) signal.throwIfAborted();
      if (module._j2me_get_pause_state() < 0 || Date.now() >= deadline) throw new Error("J2ME_PAUSE_FAILED");
      await new Promise((resolve) => frameWindow.setTimeout(resolve, 10));
    }
  }
}


async function fetchJar(source, frameWindow, reportProgress, signal) {
  reportProgress({ phase: "PROJECT_CONTENT", loadedBytes: 0, totalBytes: source.sizeBytes });
  let response;
  try { response = await abortable(frameWindow.fetch(source.url, { signal }), signal); }
  catch (error) { signal.throwIfAborted(); throw new Error("J2ME_CONTENT_FETCH_FAILED", { cause: error }); }
  if (!response.ok) throw new Error("J2ME_CONTENT_FETCH_FAILED");
  const contentEncoding = response.headers.get("content-encoding");
  const declaredLength = Number(response.headers.get("content-length"));
  if (!contentEncoding && Number.isSafeInteger(declaredLength) && declaredLength > 0 && declaredLength !== source.sizeBytes) {
    throw new Error("J2ME_CONTENT_SIZE_MISMATCH");
  }

  const chunks = [];
  let loaded = 0;
  if (response.body?.getReader) {
    const reader = response.body.getReader();
    try { while (true) {
      const { done, value } = await abortable(reader.read(), signal);
      if (done) break;
      loaded += value.byteLength;
      if (loaded > source.sizeBytes || loaded > maximumJarBytes) throw new Error("J2ME_CONTENT_SIZE_MISMATCH");
      chunks.push(value);
      reportProgress({ phase: "PROJECT_CONTENT", loadedBytes: loaded, totalBytes: source.sizeBytes });
    } } finally { void reader.cancel().catch(() => undefined); reader.releaseLock(); }
  } else {
    const value = new Uint8Array(await response.arrayBuffer());
    chunks.push(value);
    loaded = value.byteLength;
    reportProgress({ phase: "PROJECT_CONTENT", loadedBytes: loaded, totalBytes: source.sizeBytes });
  }
  if (loaded !== source.sizeBytes) throw new Error("J2ME_CONTENT_SIZE_MISMATCH");

  const bytes = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (!validJar(bytes)) throw new Error("J2ME_CONTENT_INVALID");
  if (await sha256Hex(bytes, frameWindow.crypto) !== source.sha256.toLowerCase()) {
    throw new Error("J2ME_CONTENT_DIGEST_MISMATCH");
  }
  return bytes;
}

function prepareFileSystem(moduleOptions, jarBytes, profile, storage, contentDigest, restored, reportProgress, diagnostic, reportFailure, signal) {
  signal.throwIfAborted();
  const fs = moduleOptions.FS;
  if (!fs) throw new Error("J2ME_RUNTIME_FILESYSTEM_UNAVAILABLE");
  patchMemfsRename(fs);
  if (!fs.analyzePath(persistenceRoot).exists) fs.mkdirTree(persistenceRoot);
  const finish = () => {
    fs.writeFile("/game.jar", jarBytes);
    fs.writeFile("/appdata/freej2meonminijvm.jar/j2me-web-profile.properties",
      new TextEncoder().encode(encodeCoreProfile(profile)));
    diagnostic(`compatibility profile ${profile.id} (${profile.viewport.width}x${profile.viewport.height}, ${profile.phone})`);
    diagnostic(`game mounted at /game.jar (${jarBytes.byteLength} bytes)`);
  };
  const applyRestore = () => {
    if (!restored) return;
    reportProgress({ phase: "RESTORE", loadedBytes: 0, totalBytes: restored.files.length });
    clearDirectory(fs, persistenceRoot);
    restored.files.forEach((file, index) => {
      const path = `${persistenceRoot}/${file.path}`;
      fs.mkdirTree(path.slice(0, path.lastIndexOf("/")));
      fs.writeFile(path, file.bytes);
      reportProgress({ phase: "RESTORE", loadedBytes: index + 1, totalBytes: restored.files.length });
    });
  };

  const idbfs = fs.filesystems?.IDBFS;
  if (storage !== "BROWSER" || !idbfs) {
    if (storage === "BROWSER") diagnostic("IDBFS unavailable; using session-only RMS storage");
    applyRestore();
    finish();
    return;
  }

  const browserRoot = `/j2me-rms/${contentDigest}`;
  fs.mkdirTree(browserRoot);
  fs.mount(idbfs, { autoPersist: true }, browserRoot);
  fs.rmdir(persistenceRoot);
  fs.symlink(browserRoot, persistenceRoot);
  moduleOptions.addRunDependency("j2me-rms-idbfs");
  fs.syncfs(true, (loadError) => {
    try {
      signal.throwIfAborted();
      if (loadError) throw new Error("J2ME_STORAGE_FAILED", { cause: loadError });
      applyRestore();
    }
    catch (error) {
      reportFailure(error);
      moduleOptions.removeRunDependency("j2me-rms-idbfs");
      return;
    }
    const complete = (saveError) => {
      try {
        signal.throwIfAborted();
        if (saveError) throw new Error("J2ME_STORAGE_FAILED", { cause: saveError });
        finish();
      } catch (error) { reportFailure(error); }
      moduleOptions.removeRunDependency("j2me-rms-idbfs");
    };
    if (restored) fs.syncfs(false, complete);
    else complete(null);
  });
}

function createSurface(document, frameWindow, viewport, scalingMode) {
  const root = document.createElement("div");
  const source = document.createElement("canvas");
  const display = document.createElement("canvas");
  const staging = document.createElement("canvas");
  root.dataset.j2meRuntimeSurface = "";
  source.className = "j2me-runtime-source";
  display.className = "j2me-runtime-display";
  source.tabIndex = 0;
  display.tabIndex = -1;
  display.setAttribute("aria-label", "J2ME game");
  Object.assign(root.style, {
    alignItems: "center", display: "flex", height: "100%", justifyContent: "center",
    minHeight: "0", minWidth: "0", overflow: "hidden", position: "relative", width: "100%"
  });
  Object.assign(source.style, {
    background: "#000", display: "block", height: "auto", maxHeight: "100%", maxWidth: "100%",
    outline: "none", width: "100%"
  });
  Object.assign(display.style, {
    background: "#000", display: "block", imageRendering: "pixelated",
    maxHeight: "100%", maxWidth: "100%", outline: "none", touchAction: "none"
  });
  const surface = { root, source, display, staging, resizeObserver: null, logicalViewport: null, presentViewport: null };
  resizeDisplay(surface, viewport, scalingMode, viewport);
  root.append(source, display);
  if (typeof frameWindow.ResizeObserver === "function") {
    surface.resizeObserver = new frameWindow.ResizeObserver(() =>
      updatePresentation(surface, surface.presentViewport ?? surface.logicalViewport, surface.scalingMode));
    surface.resizeObserver.observe(root);
  }
  return surface;
}

function applyPresentViewport(surface, presentViewport, scalingMode) {
  const factor = scalingMode === "SCALE2X" ? 2 : 1;
  surface.presentViewport = { ...presentViewport };
  surface.scalingMode = scalingMode;
  surface.display.width = presentViewport.width * factor;
  surface.display.height = presentViewport.height * factor;
  surface.scaledImage = null;
  surface.display.style.aspectRatio = `${presentViewport.width} / ${presentViewport.height}`;
  const context = surface.display.getContext("2d", { alpha: false });
  if (context) context.imageSmoothingEnabled = false;
  updatePresentation(surface, presentViewport, scalingMode);
}

function resizeDisplay(surface, viewport, scalingMode, presentViewport = viewport) {
  surface.logicalViewport = { ...viewport };
  const stagingChanged = surface.staging.width !== viewport.width || surface.staging.height !== viewport.height;
  let snapshot = null;
  if (stagingChanged && surface.staging.width > 0 && surface.staging.height > 0 &&
    surface.staging.ownerDocument?.createElement) {
    snapshot = surface.staging.ownerDocument.createElement("canvas");
    snapshot.width = surface.staging.width;
    snapshot.height = surface.staging.height;
    const snapCtx = snapshot.getContext("2d", { alpha: false });
    if (snapCtx) snapCtx.drawImage(surface.staging, 0, 0);
  }
  if (surface.staging.width !== viewport.width) surface.staging.width = viewport.width;
  if (surface.staging.height !== viewport.height) surface.staging.height = viewport.height;
  if (snapshot) {
    const stagingCtx = surface.staging.getContext("2d", { alpha: false, willReadFrequently: true });
    if (stagingCtx) {
      stagingCtx.imageSmoothingEnabled = false;
      stagingCtx.drawImage(snapshot, 0, 0, snapshot.width, snapshot.height,
        0, 0, viewport.width, viewport.height);
    }
  }
  const boundedPresent = {
    width: Math.min(presentViewport.width, viewport.width),
    height: Math.min(presentViewport.height, viewport.height)
  };
  applyPresentViewport(surface, boundedPresent, scalingMode);
}

function updatePresentation(surface, viewport, scalingMode) {
  const availableWidth = surface.root.clientWidth;
  const availableHeight = surface.root.clientHeight;
  if (!availableWidth || !availableHeight) {
    surface.display.style.width = "100%";
    surface.display.style.height = "100%";
    return;
  }
  const size = computePresentationSize(viewport, availableWidth, availableHeight, scalingMode);
  surface.display.style.width = `${size.width}px`;
  surface.display.style.height = `${size.height}px`;
  surface.display.style.imageRendering = scalingMode === "SCALE2X" ? "auto" : "pixelated";
}

function applyViewMode(surface, mode) {
  const lcd = mode === "LCD";
  surface.display.style.display = lcd ? "block" : "none";
  surface.source.style.display = lcd ? "block" : "block";
  surface.source.style.position = lcd ? "absolute" : "relative";
  surface.source.style.opacity = lcd ? "0" : "1";
  surface.source.style.pointerEvents = lcd ? "none" : "auto";
}

function installPointerForwarding(surface, frameWindow, activate, isActive) {
  const forward = (event) => {
    if (!isActive() || surface.display.style.display === "none") return;
    event.preventDefault();
    if (event.type === "pointerdown") {
      try { surface.display.setPointerCapture?.(event.pointerId); } catch { /* Synthetic pointers cannot be captured. */ }
    }
    const output = surface.display.getBoundingClientRect();
    const source = surface.source.getBoundingClientRect();
    const active = surface.presentViewport ?? surface.logicalViewport;
    const rawX = (event.clientX - output.left) / Math.max(1, output.width) * active.width;
    const rawY = (event.clientY - output.top) / Math.max(1, output.height) * active.height;
    const clampedX = Math.max(0, Math.min(Math.max(0, active.width - 1), rawX));
    const clampedY = Math.max(0, Math.min(Math.max(0, active.height - 1), rawY));
    const x = 2 + clampedX;
    const y = 32 + clampedY;
    const type = event.type === "pointerdown" ? "mousedown" :
      event.type === "pointerup" || event.type === "pointercancel" ? "mouseup" : "mousemove";
    surface.source.dispatchEvent(new frameWindow.MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX: source.left + x / Math.max(1, surface.source.width) * source.width,
      clientY: source.top + y / Math.max(1, surface.source.height) * source.height,
      button: event.button,
      buttons: event.buttons
    }));
    if (event.type === "pointerdown") activate();
  };
  const types = ["pointerdown", "pointermove", "pointerup", "pointercancel"];
  for (const type of types) surface.display.addEventListener(type, forward);
  return { remove: () => { for (const type of types) surface.display.removeEventListener(type, forward); } };
}

function updateGamepad(frameWindow, canvas, pressed, profile = null) {
  if (typeof frameWindow.navigator.getGamepads !== "function") return;
  const pad = Array.from(frameWindow.navigator.getGamepads()).find((value) => value?.connected && value.mapping === "standard");
  const desired = new Set();
  if (pad) {
    const button = (index) => Number(pad.buttons[index]?.value ?? 0) >= 0.5;
    const axisX = Number(pad.axes[0] ?? 0);
    const axisY = Number(pad.axes[1] ?? 0);
    if (button(12) || axisY <= -0.55) desired.add("UP");
    if (button(13) || axisY >= 0.55) desired.add("DOWN");
    if (button(14) || axisX <= -0.55) desired.add("LEFT");
    if (button(15) || axisX >= 0.55) desired.add("RIGHT");
    if (button(0)) desired.add("FIRE");
    if (button(1) || button(8)) desired.add("SOFT_RIGHT");
    if (button(2) || button(9)) desired.add("SOFT_LEFT");
  }
  for (const code of pressed) {
    if (!desired.has(code)) {
      dispatchAction(frameWindow, canvas, code, false, profile);
      pressed.delete(code);
    }
  }
  for (const code of desired) {
    if (!pressed.has(code)) {
      dispatchAction(frameWindow, canvas, code, true, profile);
      pressed.add(code);
    }
  }
}

function releaseKeys(frameWindow, canvas, pressed, profile = null) {
  for (const action of pressed) dispatchAction(frameWindow, canvas, action, false, profile);
  pressed.clear();
}

function dispatchAction(frameWindow, canvas, action, down, profile, repeat = false) {
  const key = keyDescriptor(action, profile);
  if (!key) return;
  const event = new frameWindow.KeyboardEvent(down ? "keydown" : "keyup", {
    bubbles: true, cancelable: true, code: key.code, key: key.key, repeat
  });
  Object.defineProperties(event, {
    keyCode: { value: key.keyCode },
    which: { value: key.keyCode }
  });
  canvas.dispatchEvent(event);
}

function readRmsFiles(fs, readContents = true) {
  if (!fs.analyzePath(persistenceRoot).exists) return [];
  const files = [];
  const visit = (absolute, relative) => {
    const names = fs.readdir(absolute).filter((name) => name !== "." && name !== "..").sort();
    for (const name of names) {
      const child = `${absolute}/${name}`;
      const path = relative ? `${relative}/${name}` : name;
      const stats = fs.stat(child);
      if (fs.isDir(stats.mode)) visit(child, path);
      else files.push(readContents
        ? { path, bytes: fs.readFile(child) }
        : {
          path,
          ino: Number(stats.ino ?? 0),
          sizeBytes: stats.size,
          mtimeMs: Number(stats.mtimeMs ?? stats.mtime ?? 0),
          ctimeMs: Number(stats.ctimeMs ?? stats.ctime ?? 0)
        });
    }
  };
  visit(persistenceRoot, "");
  return files;
}

export function rmsMetadataSignature(meta) {
  if (!meta.length) return "";
  let out = "";
  for (let i = 0; i < meta.length; i += 1) {
    const item = meta[i];
    out += `${item.path}:${item.ino ?? 0}:${item.sizeBytes}:${item.mtimeMs}:${item.ctimeMs ?? 0}\n`;
  }
  return out;
}

function clearDirectory(fs, root) {
  if (!fs.analyzePath(root).exists) return;
  for (const name of fs.readdir(root)) {
    if (name === "." || name === "..") continue;
    const path = `${root}/${name}`;
    const stats = fs.stat(path);
    if (fs.isDir(stats.mode)) {
      clearDirectory(fs, path);
      fs.rmdir(path);
    } else fs.unlink(path);
  }
}

function syncFileSystem(fs, populate) {
  return new Promise((resolve, reject) => fs.syncfs(populate, (error) => error ? reject(error) : resolve()));
}

async function withTimeout(frameWindow, promise, milliseconds, code, signal) {
  let timer;
  try {
    return await abortable(Promise.race([promise, new Promise((_resolve, reject) => {
      timer = frameWindow.setTimeout(() => reject(new Error(code)), milliseconds);
    })]), signal);
  } finally { frameWindow.clearTimeout(timer); }
}

function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}

async function fetchRuntimeAsset(url, frameWindow, signal) {
  const response = await frameWindow.fetch(url, { signal });
  if (!response.ok) throw new Error("J2ME_RUNTIME_ASSET_INVALID");
  return response.arrayBuffer();
}

function disposeModule(module) {
  try { module?.pauseMainLoop?.(); } catch { /* Aborted module. */ }
  try { module?.GLFW?.terminate?.(); } catch { /* Partially initialized GLFW. */ }
  try { module?.PThread?.terminateAllThreads?.(); } catch { /* Partially initialized workers. */ }
}

function installInputGate(frameWindow, blocked) {
  const types = ["keydown", "keyup", "keypress", "mousedown", "mouseup", "mousemove", "wheel",
    "touchstart", "touchend", "touchmove", "blur", "focus", "resize", "gamepadconnected", "gamepaddisconnected"];
  const gate = (event) => { if (blocked()) event.stopImmediatePropagation(); };
  for (const type of types) frameWindow.addEventListener(type, gate, true);
  return { remove: () => { for (const type of types) frameWindow.removeEventListener(type, gate, true); } };
}

function pauseAudio(frameWindow) {
  suspendRuntimeAudio(frameWindow);
}

function mediaProbe(frameWindow, mediaTranscoder) {
  const backendStats = frameWindow.__j2meWebAudio?.stats ?? {};
  const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0;
  return {
    kind: MEDIA_PROBE_KIND,
    schemaVersion: 1,
    backend: {
      creates: count(backendStats.creates),
      decodeFailures: count(backendStats.decodeFailures),
      transcodeBegins: count(backendStats.transcodeBegins),
      transcodeFailures: count(backendStats.transcodeFailures),
      transcodeSuccesses: count(backendStats.transcodeSuccesses)
    },
    transcoder: mediaTranscoder?.getStats() ?? { failures: 0, requests: 0, successes: 0 }
  };
}

function canvasBlob(canvas) {
  return new Promise((resolve, reject) => canvas.toBlob(
    (blob) => blob?.size ? resolve(blob) : reject(new Error("PLAYER_SCREENSHOT_UNAVAILABLE")),
    "image/png"
  ));
}

export function patchMemfsRename(fs) {
  if (!fs || typeof fs.rename !== "function" || typeof fs.lookupPath !== "function" ||
    typeof fs.hashRemoveNode !== "function" || fs.__j2meRenamePatched) return;
  // Emscripten's FS.rename overwrites dir.contents[newName] without removing
  // the displaced target inode from FS.nameTable; a later unlink() then exposes
  // that stale node on stat()/open(). Evict any displaced target node after a
  // successful rename so atomic temp-file replacements stay POSIX-consistent.
  const originalRename = fs.rename.bind(fs);
  fs.rename = (oldPath, newPath) => {
    let oldNode = null;
    let overwritten = null;
    try { oldNode = fs.lookupPath(oldPath, { follow: false }).node; } catch { /* Let originalRename report ENOENT. */ }
    try { overwritten = fs.lookupPath(newPath, { follow: false }).node; } catch { /* Target does not exist yet. */ }
    originalRename(oldPath, newPath);
    if (overwritten && overwritten !== oldNode) {
      fs.hashRemoveNode(overwritten);
    }
  };
  fs.__j2meRenamePatched = true;
}

export async function detectManifestViewport(jarBytes) {
  try {
    const manifestText = await extractJarManifest(jarBytes);
    if (!manifestText) return null;
    const headers = parseManifestHeaders(manifestText);
    const nokiaExplicit = parseDisplaySize(headers.get("nokia-midlet-original-display-size")) ??
      parseDisplaySize(headers.get("nokia-midlet-target-display-size"));
    const isS60Touch = headers.has("nokia-midlet-on-screen-keypad");
    const lgeExplicit = parseDimensionPair(
      headers.get("lge-midlet-targetlcd-width") ?? headers.get("lge-midlet-width"),
      headers.get("lge-midlet-targetlcd-height") ?? headers.get("lge-midlet-height")
    );
    const genericExplicit = parseDisplaySize(
      headers.get("midlet-screen-size") ?? headers.get("midlet-screensize") ?? headers.get("semc-screen-size")
    );
    const explicit = nokiaExplicit ?? (isS60Touch ? null : (lgeExplicit ?? genericExplicit));
    const orientation = (
      headers.get("nokia-midlet-app-orientation") ??
      headers.get("glu-screen-mode") ??
      headers.get("midlet-screenmode") ??
      headers.get("midlet-screen-orientation") ??
      headers.get("midlet-orientation") ??
      ""
    ).trim().toLowerCase();
    let width = explicit?.width ?? (isS60Touch ? 360 : null);
    let height = explicit?.height ?? (isS60Touch ? 640 : null);
    if (orientation === "landscape") {
      if (width === null || height === null) {
        width = 320;
        height = 240;
      } else if (width < height) {
        [width, height] = [height, width];
      }
    } else if (orientation === "portrait" && width !== null && height !== null && width > height) {
      [width, height] = [height, width];
    }
    return width !== null && height !== null && validViewport({ width, height })
      ? { width, height }
      : null;
  } catch {
    return null;
  }
}

async function extractJarManifest(bytes) {
  if (!validJar(bytes) || bytes.byteLength < 22) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const minEocd = Math.max(0, bytes.byteLength - 65557);
  let eocd = -1;
  for (let pos = bytes.byteLength - 22; pos >= minEocd; pos -= 1) {
    if (view.getUint32(pos, true) === 0x06054b50 &&
      pos + 22 + view.getUint16(pos + 20, true) === bytes.byteLength) {
      eocd = pos;
      break;
    }
  }
  if (eocd < 0) return null;
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (cdOffset + cdSize > bytes.byteLength) return null;
  const decoder = new TextDecoder("utf-8");
  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;
  while (cursor + 46 <= cdEnd) {
    if (view.getUint32(cursor, true) !== 0x02014b50) break;
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const nameEnd = cursor + 46 + nameLen;
    if (nameEnd > cdEnd) break;
    const entryName = decoder.decode(bytes.subarray(cursor + 46, nameEnd));
    if (entryName.toUpperCase() === "META-INF/MANIFEST.MF") {
      if (compressedSize > 256 * 1024 || uncompressedSize > 256 * 1024) return null;
      if (localOffset + 30 > bytes.byteLength || view.getUint32(localOffset, true) !== 0x04034b50) return null;
      const lfNameLen = view.getUint16(localOffset + 26, true);
      const lfExtraLen = view.getUint16(localOffset + 28, true);
      const dataStart = localOffset + 30 + lfNameLen + lfExtraLen;
      const dataEnd = dataStart + compressedSize;
      if (dataEnd > bytes.byteLength) return null;
      const raw = bytes.subarray(dataStart, dataEnd);
      if (method === 0) return decoder.decode(raw);
      if (method === 8 && typeof DecompressionStream === "function") {
        const inflated = await new Response(
          new Blob([raw]).stream().pipeThrough(new DecompressionStream("deflate-raw"))
        ).arrayBuffer();
        return decoder.decode(new Uint8Array(inflated));
      }
      return null;
    }
    cursor = nameEnd + extraLen + commentLen;
  }
  return null;
}

function parseManifestHeaders(text) {
  const unfolded = text.replace(/\r\n/gu, "\n").replace(/\n /gu, "");
  const headers = new Map();
  for (const line of unfolded.split("\n")) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key && !headers.has(key)) headers.set(key, value);
  }
  return headers;
}

function parseDisplaySize(raw) {
  if (!raw) return null;
  const match = /^\s*(\d+)\s*[,xX]\s*(\d+)\s*$/u.exec(raw);
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  return validViewport({ width, height }) ? { width, height } : null;
}

function parseDimensionPair(rawWidth, rawHeight) {
  if (!rawWidth || !rawHeight) return null;
  if (!/^\s*\d+\s*$/u.test(rawWidth) || !/^\s*\d+\s*$/u.test(rawHeight)) return null;
  const width = Number(rawWidth);
  const height = Number(rawHeight);
  return validViewport({ width, height }) ? { width, height } : null;
}

function validJar(bytes) {
  return bytes.byteLength >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b &&
    (bytes[2] === 0x03 && bytes[3] === 0x04 || bytes[2] === 0x05 && bytes[3] === 0x06 ||
      bytes[2] === 0x07 && bytes[3] === 0x08);
}

function validateRuntimeOptions(options) {
  if (!options || typeof options !== "object" ||
    options.restorePayload != null && !(ArrayBuffer.isView(options.restorePayload) &&
      Object.prototype.toString.call(options.restorePayload) === "[object Uint8Array]") ||
    options.signal != null && !isAbortSignal(options.signal) ||
    options.onDiagnostic != null && typeof options.onDiagnostic !== "function" ||
    options.moduleFactory != null && typeof options.moduleFactory !== "function") {
    throw new Error("J2ME_RUNTIME_OPTIONS_INVALID");
  }
}

function isAbortSignal(value) {
  try { return typeof Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted").get.call(value) === "boolean"; }
  catch { return false; }
}

function browserSupported(frameWindow) {
  return frameWindow.crossOriginIsolated === true && typeof frameWindow.SharedArrayBuffer === "function" &&
    typeof frameWindow.WebAssembly === "object" && typeof frameWindow.requestAnimationFrame === "function" &&
    typeof frameWindow.fetch === "function";
}

function validStorage(value) { return value === "BROWSER" || value === "HOST"; }
function validViewport(value) {
  return value && Number.isSafeInteger(value.width) && Number.isSafeInteger(value.height) &&
    value.width > 0 && value.width <= 4096 && value.height > 0 && value.height <= 4096;
}
function validDigest(value) { return typeof value === "string" && /^[a-f0-9]{64}$/iu.test(value); }
function boundedText(value, maximum) { return typeof value === "string" && value.length > 0 && value.length <= maximum; }
function validUrl(value, allowBlob = false) {
  try {
    const protocols = allowBlob ? ["http:", "https:", "blob:"] : ["http:", "https:"];
    return protocols.includes(new URL(value, globalThis.location?.origin ?? "https://runtime.invalid").protocol);
  } catch { return false; }
}
function normalizedBase(value) { return value.endsWith("/") ? value : `${value}/`; }
function copyBytes(value) {
  if (value instanceof Uint8Array) return value.slice();
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  throw new Error("J2ME_RUNTIME_CONFIG_INVALID");
}
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((accept, decline) => { resolve = accept; reject = decline; });
  return { promise, resolve, reject };
}
function stableJ2meError(error) {
  if (error?.name === "AbortError") return new DOMException("Aborted", "AbortError");
  if (error instanceof Error && /^(?:J2ME|RUNTIME|CHECKPOINT|PLAYER)_[A-Z0-9_]+$/u.test(error.message)) return error;
  return new Error("J2ME_RUNTIME_FAILED", {cause: error});
}
