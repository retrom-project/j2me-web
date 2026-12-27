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
});

test("rmsMetadataSignature distinguishes same-millisecond same-size inode replacements", () => {
  const first = rmsMetadataSignature([{ path: "a.1", ino: 10, sizeBytes: 64, mtimeMs: 1700000000000, ctimeMs: 1700000000000 }]);
  const replaced = rmsMetadataSignature([{ path: "a.1", ino: 11, sizeBytes: 64, mtimeMs: 1700000000000, ctimeMs: 1700000000000 }]);
  assert.notEqual(first, replaced);
});
