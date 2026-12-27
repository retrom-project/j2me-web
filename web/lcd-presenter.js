import { scale2xPixels } from "./video-scaling.js";

export const AUTO_CROP_PRESETS = Object.freeze([
  Object.freeze({ width: 128, height: 128 }),
  Object.freeze({ width: 128, height: 160 }),
  Object.freeze({ width: 176, height: 208 }),
  Object.freeze({ width: 176, height: 220 }),
  Object.freeze({ width: 240, height: 240 }),
]);

const AUTO_CROP_MIN_FRAMES = 3;
const AUTO_CROP_ORIGIN_MARGIN = 16;
const AUTO_CROP_FILL_RATIO = 0.75;
const AUTO_CROP_STEADY_STRIDE = 4;
const AUTO_CROP_STATIC_SETTLE_MS = 250;

export function selectAutoCropPreset(bounds, fullViewport) {
  if (!bounds || !fullViewport) return null;
  const { minX, minY, maxX, maxY } = bounds;
  if (maxX < 0 || maxY < 0) return null;
  if (minX > AUTO_CROP_ORIGIN_MARGIN || minY > AUTO_CROP_ORIGIN_MARGIN) return null;
  for (const preset of AUTO_CROP_PRESETS) {
    if (preset.width > fullViewport.width || preset.height > fullViewport.height) continue;
    if (preset.width === fullViewport.width && preset.height === fullViewport.height) continue;
    if (maxX < preset.width && maxY < preset.height) {
      if (maxX >= Math.floor(preset.width * AUTO_CROP_FILL_RATIO) &&
        maxY >= Math.floor(preset.height * AUTO_CROP_FILL_RATIO)) {
        return preset;
      }
      return null;
    }
  }
  return null;
}

function scanNonWhiteBounds(pixels, width, height) {
  if (!pixels.length) return null;
  const first = pixels[0];
  let uniform = true;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      const px = pixels[row + x];
      if (uniform && px !== first) uniform = false;
      // Untouched FreeJ2ME PlatformImage pixels are pure opaque white (0xffffffff).
      if (px !== 0xffffffff) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  // Ignore uniform single-color clear/loading/fade frames (all-white, all-black, etc.).
  if (uniform || maxX < 0) return null;
  return { minX, minY, maxX, maxY };
}

// Retain one logical frame for screenshots and paused display-mode changes.
// Input polling is deliberately independent of this presentation gate.
export class LcdPresenter {
  constructor(surface, options = {}) {
    this.surface = surface;
    this.frame = null;
    this.displayDirty = true;
    this.autoCrop = options.autoCrop === true;
    this.onPresentViewportChange = typeof options.onPresentViewportChange === "function"
      ? options.onPresentViewportChange
      : null;
    this.now = typeof options.now === "function"
      ? options.now
      : () => (globalThis.performance?.now ? globalThis.performance.now() : Date.now());
    this.autoCropLockedFull = !this.autoCrop;
    this.autoCropBounds = null;
    this.autoCropFrames = 0;
    this.autoCropScanCounter = 0;
    this.autoCropLastScannedFrame = null;
    this.autoCropPendingTarget = null;
    this.autoCropPendingSince = null;
  }

  disableAutoCrop() {
    this.autoCrop = false;
    this.autoCropLockedFull = true;
    this.autoCropBounds = null;
    this.autoCropFrames = 0;
    this.autoCropScanCounter = 0;
    this.autoCropLastScannedFrame = null;
    this.autoCropPendingTarget = null;
    this.autoCropPendingSince = null;
  }

  invalidate(sourceChanged = false) {
    this.displayDirty = true;
    if (sourceChanged) this.frame = null;
  }

  #clearPendingAutoCrop() {
    this.autoCropPendingTarget = null;
    this.autoCropPendingSince = null;
  }

  #applyAutoCropViewport(next) {
    this.#clearPendingAutoCrop();
    this.onPresentViewportChange?.({ width: next.width, height: next.height });
    this.displayDirty = true;
  }

  #updateAutoCrop(logical, viewport) {
    if (!this.autoCrop || this.autoCropLockedFull) return;
    if (typeof logical.getImageData !== "function") {
      this.autoCropLockedFull = true;
      this.#clearPendingAutoCrop();
      return;
    }
    const currentPresent = this.surface.presentViewport ?? viewport;
    const isCropped = currentPresent.width < viewport.width || currentPresent.height < viewport.height;
    this.autoCropScanCounter += 1;
    if (isCropped && this.autoCropFrames > 30 && (this.autoCropScanCounter % AUTO_CROP_STEADY_STRIDE) !== 0) {
      return;
    }
    const image = logical.getImageData(0, 0, viewport.width, viewport.height);
    const data = image?.data;
    if (!data || data.byteLength < viewport.width * viewport.height * 4) return;
    const pixels = new Uint32Array(data.buffer, data.byteOffset, viewport.width * viewport.height);
    const frameBounds = scanNonWhiteBounds(pixels, viewport.width, viewport.height);
    if (!frameBounds) return;

    this.autoCropFrames += 1;
    if (!this.autoCropBounds) {
      this.autoCropBounds = { ...frameBounds };
    } else {
      if (frameBounds.minX < this.autoCropBounds.minX) this.autoCropBounds.minX = frameBounds.minX;
      if (frameBounds.minY < this.autoCropBounds.minY) this.autoCropBounds.minY = frameBounds.minY;
      if (frameBounds.maxX > this.autoCropBounds.maxX) this.autoCropBounds.maxX = frameBounds.maxX;
      if (frameBounds.maxY > this.autoCropBounds.maxY) this.autoCropBounds.maxY = frameBounds.maxY;
    }

    // Lock permanently to full viewport as soon as pixels exceed every sub-preset.
    const maxPresetW = AUTO_CROP_PRESETS[AUTO_CROP_PRESETS.length - 1].width;
    const maxPresetH = AUTO_CROP_PRESETS[AUTO_CROP_PRESETS.length - 1].height;
    if (this.autoCropBounds.maxX >= maxPresetW || this.autoCropBounds.maxY >= maxPresetH) {
      this.autoCropLockedFull = true;
      this.#clearPendingAutoCrop();
      if (isCropped) this.#applyAutoCropViewport(viewport);
      return;
    }

    const target = selectAutoCropPreset(this.autoCropBounds, viewport);
    if (!target) {
      this.#clearPendingAutoCrop();
      // Expand back to full immediately if an existing crop no longer encloses seen content,
      // and lock full to keep viewport transitions strictly monotonic.
      if (isCropped && (this.autoCropBounds.maxX >= currentPresent.width ||
        this.autoCropBounds.maxY >= currentPresent.height)) {
        this.autoCropLockedFull = true;
        this.#applyAutoCropViewport(viewport);
      }
      return;
    }

    // Wait a few settled non-white frames (or static settle window) before shrinking from full
    // viewport, but expand immediately whenever new content exceeds the active crop.
    const expanding = target.width > currentPresent.width || target.height > currentPresent.height;
    const shrinking = target.width < currentPresent.width || target.height < currentPresent.height;
    if (expanding) {
      this.#applyAutoCropViewport(target);
    } else if (shrinking && !isCropped) {
      if (this.autoCropFrames >= AUTO_CROP_MIN_FRAMES) {
        this.#applyAutoCropViewport(target);
      } else {
        if (!this.autoCropPendingTarget ||
          this.autoCropPendingTarget.width !== target.width ||
          this.autoCropPendingTarget.height !== target.height) {
          this.autoCropPendingTarget = target;
          this.autoCropPendingSince = this.now();
        }
      }
    }
  }

  sync(frame, visible = true) {
    const s = this.surface, viewport = s.logicalViewport;
    if (!s.source.width || !s.source.height) return false;
    try {
      if (frame !== this.frame) {
        const logical = s.staging.getContext("2d", { alpha: false, willReadFrequently: true });
        if (!logical) return false;
        logical.drawImage(s.source, 2, 32, viewport.width, viewport.height,
          0, 0, viewport.width, viewport.height);
        this.frame = frame;
        this.displayDirty = true;
      }
      // Only inspect auto-crop bounds once MIDlet presentation is visible (never pre-launch GForm chrome).
      if (visible && this.frame !== null && this.autoCrop && !this.autoCropLockedFull) {
        if (this.frame !== this.autoCropLastScannedFrame) {
          const logical = s.staging.getContext("2d", { alpha: false, willReadFrequently: true });
          if (logical) {
            this.autoCropLastScannedFrame = this.frame;
            this.#updateAutoCrop(logical, viewport);
          }
        } else if (this.autoCropPendingTarget && this.autoCropPendingSince !== null &&
          this.now() - this.autoCropPendingSince >= AUTO_CROP_STATIC_SETTLE_MS) {
          this.#applyAutoCropViewport(this.autoCropPendingTarget);
        }
      }
      if (!visible || !this.displayDirty) return false;
      const present = s.presentViewport ?? viewport;
      const output = s.display.getContext("2d", { alpha: false });
      if (!output) return false;
      if (s.scalingMode === "SCALE2X") {
        const logical = s.staging.getContext("2d", { alpha: false, willReadFrequently: true });
        if (!logical) return false;
        const input = logical.getImageData(0, 0, present.width, present.height);
        const scaledWidth = present.width * 2;
        const scaledHeight = present.height * 2;
        if (!s.scaledImage ||
          (s.scaledImage.width !== undefined && s.scaledImage.width !== scaledWidth) ||
          (s.scaledImage.height !== undefined && s.scaledImage.height !== scaledHeight) ||
          s.scaledImage.data.byteLength !== scaledWidth * scaledHeight * 4) {
          s.scaledImage = output.createImageData(scaledWidth, scaledHeight);
        }
        scale2xPixels(
          new Uint32Array(input.data.buffer, input.data.byteOffset, input.data.byteLength >>> 2),
          present.width,
          present.height,
          new Uint32Array(s.scaledImage.data.buffer, s.scaledImage.data.byteOffset, s.scaledImage.data.byteLength >>> 2)
        );
        output.putImageData(s.scaledImage, 0, 0);
      } else {
        output.drawImage(s.staging, 0, 0, present.width, present.height,
          0, 0, s.display.width, s.display.height);
      }
      this.displayDirty = false;
      return true;
    } catch {
      // A resize/context transition can temporarily make the source unavailable.
      // Keep the request pending so the next refresh retries it.
      return false;
    }
  }
}
