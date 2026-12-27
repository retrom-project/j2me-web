const cacheName = "j2me-content-v1";
const maxCacheEntries = 64;

export async function loadCachedJar(source, frameWindow, signal, download) {
  let cache, key;
  const expectedDigest = String(source.sha256 ?? "").toLowerCase();
  try {
    const sourceUrl = new URL(source.url ?? frameWindow.location.href,
      frameWindow.document?.baseURI ?? frameWindow.location.href);
    if (sourceUrl.origin && sourceUrl.origin !== "null") {
      key = new URL(`/__j2me_content_v1__/${expectedDigest}`, sourceUrl.origin).href;
      cache = await frameWindow.caches?.open(cacheName);
      const response = await cache?.match(key);
      if (response) {
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (await matches(bytes, source.sizeBytes, expectedDigest, frameWindow.crypto)) {
          signal.throwIfAborted();
          return bytes;
        }
        await cache.delete(key);
      }
    }
  } catch { /* Storage may be unavailable; network remains authoritative. */ }
  signal.throwIfAborted();
  const bytes = await download();
  signal.throwIfAborted();
  if (cache && key) {
    try {
      await cache.put(key, new frameWindow.Response(bytes, {headers: {"content-length": String(bytes.length)}}));
      if (typeof cache.keys === "function") {
        const keys = await cache.keys();
        while (keys.length > maxCacheEntries) {
          const oldest = keys.shift();
          if (oldest && oldest.url !== key) await cache.delete(oldest);
        }
      }
    }
    catch { /* Quota or storage failures must not prevent play. */ }
  }
  return bytes;
}

async function matches(bytes, expectedSize, expectedDigest, cryptoObject) {
  if (bytes.length !== expectedSize) return false;
  const digest = new Uint8Array(await cryptoObject.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (value) => value.toString(16).padStart(2, "0")).join("") === expectedDigest;
}
