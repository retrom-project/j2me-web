import { assertCompleteRmsTree } from "./rms-storage.js";

const blocked = (blocker) => ({ available: false, blocker });
const copy = (files) => files.map(({ path, bytes }) => ({ path, bytes: bytes.slice() }));

function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function equal(a, b) {
  if (a === b) return a !== null;
  if (a === null || b === null || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].path !== b[i].path || !bytesEqual(a[i].bytes, b[i].bytes)) return false;
  }
  return true;
}

export class RmsSaveTracker {
  constructor(_digest, restored = []) {
    this.baseline = copy(this.records(restored));
    this.candidate = null;
    this.tree = null;
    this.lastFilesRef = null;
    this.lastRecords = null;
    this.lastMatchesBaseline = false;
    this.changedAt = 0;
    this.revision = 0;
  }

  observe(files, now) {
    if (this.lastFilesRef !== null && files === this.lastFilesRef && this.tree !== null) {
      if (this.lastMatchesBaseline) return blocked(this.lastRecords.length ? "UNCHANGED" : "NO_SAVE");
      if (now - this.changedAt < 1500) return blocked("BUSY");
      return { available: true, blocker: null, revision: String(this.revision) };
    }
    let records;
    try { records = this.records(files); }
    catch { return this.invalidate(); }
    if (!equal(this.tree, files)) {
      this.tree = copy(files);
      this.changedAt = now;
    }
    if (!equal(this.candidate, records)) {
      this.candidate = copy(records);
      this.revision++;
    }
    this.lastFilesRef = files;
    this.lastRecords = records;
    this.lastMatchesBaseline = equal(this.baseline, records);
    if (this.lastMatchesBaseline) return blocked(records.length ? "UNCHANGED" : "NO_SAVE");
    if (now - this.changedAt < 1500) return blocked("BUSY");
    return { available: true, blocker: null, revision: String(this.revision) };
  }

  invalidate() {
    this.tree = null;
    this.lastFilesRef = null;
    this.lastRecords = null;
    this.lastMatchesBaseline = false;
    return blocked("BUSY");
  }

  acknowledge(files) {
    this.baseline = copy(this.records(files));
    this.lastFilesRef = null;
    this.lastRecords = null;
    this.lastMatchesBaseline = false;
  }

  records(files) {
    assertCompleteRmsTree(files);
    return files.map(({ path, bytes }) => {
      if (!path.endsWith(".rms")) return { path, bytes };
      const metadata = JSON.parse(new TextDecoder().decode(bytes));
      // Synchronize all stores, including empty stores and deletions. Only these
      // bookkeeping fields are excluded from content equality, never from export.
      delete metadata.rmsDate;
      delete metadata.lastModified;
      delete metadata.modificationCount;
      const canonical = Object.fromEntries(Object.keys(metadata).sort().map((key) => [key, metadata[key]]));
      return { path, bytes: new TextEncoder().encode(JSON.stringify(canonical)) };
    }).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  }
}
