/**
 * Parse and validate an electron-updater latest.yml channel file.
 * Does not download installers and does not use signing keys.
 */
'use strict';

const REQUIRED_FILE_FIELDS = ['url', 'sha512', 'size'];

function fail(message) {
  throw new Error(message);
}

function unquote(value) {
  const text = String(value ?? '').trim();
  if ((text.startsWith("'") && text.endsWith("'")) || (text.startsWith('"') && text.endsWith('"'))) {
    return text.slice(1, -1);
  }
  return text;
}

/**
 * Minimal latest.yml reader for the electron-builder channel file shape.
 * Supports top-level scalars and a `files:` list of maps.
 * @param {string} text
 */
export function parseLatestYml(text) {
  if (typeof text !== 'string' || !text.trim()) fail('latest.yml is empty');
  const doc = { files: [] };
  let current = null;
  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine.trim() || rawLine.trim().startsWith('#')) continue;
    const fileItem = rawLine.match(/^\s*-\s+([A-Za-z0-9_]+):\s*(.*)$/);
    if (fileItem) {
      current = { [fileItem[1]]: coerce(fileItem[2]) };
      doc.files.push(current);
      continue;
    }
    const nested = rawLine.match(/^\s+([A-Za-z0-9_]+):\s*(.*)$/);
    if (nested && current) {
      current[nested[1]] = coerce(nested[2]);
      continue;
    }
    const top = rawLine.match(/^([A-Za-z0-9_]+):\s*(.*)$/);
    if (!top) fail(`latest.yml has an unreadable line: ${rawLine}`);
    current = null;
    if (top[1] === 'files') continue;
    doc[top[1]] = coerce(top[2]);
  }
  return doc;
}

function coerce(value) {
  const text = unquote(value);
  if (/^[0-9]+$/.test(text)) return Number(text);
  return text;
}

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
// Canonical base64 for exactly 64 bytes: 88 chars, one '=' pad, and the
// final quantum's unused bits zero (re-encode must round-trip).
const SHA512_B64_RE = /^[A-Za-z0-9+/]{86}==$|^[A-Za-z0-9+/]{87}=$/;

/** True only for canonical base64 decoding to exactly 64 bytes (SHA-512). */
export function isSha512Base64(value) {
  if (typeof value !== 'string' || value.length !== 88 || !SHA512_B64_RE.test(value)) return false;
  try {
    const bytes = typeof Buffer !== 'undefined'
      ? Buffer.from(value, 'base64')
      : Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
    if (bytes.length !== 64) return false;
    const roundTrip = typeof Buffer !== 'undefined'
      ? bytes.toString('base64')
      : btoa(String.fromCharCode(...bytes));
    return roundTrip === value;
  } catch {
    return false;
  }
}

/** Next patch version, e.g. 25.0.2 -> 25.0.3. Throws on non-semver input. */
export function nextPatchVersion(version) {
  if (typeof version !== 'string' || !SEMVER_RE.test(version)) {
    fail(`cannot derive next patch from non-semver version: ${version}`);
  }
  const [major, minor, patch] = version.split(/[+-]/)[0].split('.').map(Number);
  return `${major}.${minor}.${patch + 1}`;
}

function versionCore(version) {
  if (typeof version !== 'string' || !SEMVER_RE.test(version)) {
    fail(`cannot compare non-semver version: ${version}`);
  }
  return version.split(/[+-]/)[0].split('.').map(Number);
}

/** True only when `candidate` is a strictly newer major.minor.patch than `baseline`. */
export function isNewerVersion(candidate, baseline) {
  const left = versionCore(candidate);
  const right = versionCore(baseline);
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] > right[i];
  }
  return false;
}

/**
 * Published updater readiness. Asset HTTP 200 is not enough: the feed must
 * advertise a version newer than the installed package, match the recorded
 * Windows provenance version, and the downloaded installer must match that
 * provenance digest and size. The same bytes must also match the SHA-512 and
 * size advertised in latest.yml, which is what electron-updater checks.
 * A stale 25.0.2 EXE under tag v25.0.3 cannot become ready by uploading
 * latest.yml alone.
 *
 * @param {{
 *   packageVersion: string,
 *   provenanceVersion?: string,
 *   provenanceSha256?: string,
 *   provenanceSizeBytes?: number,
 *   latestYmlOk: boolean,
 *   manifestOk?: boolean,
 *   manifestError?: string,
 *   latestYmlDoc?: object,
 *   artifactName: string,
 *   blockmapOk: boolean,
 *   exeOk: boolean,
 *   downloadedSha256?: string,
 *   downloadedSha512?: string,
 *   downloadedSizeBytes?: number,
 * }} input
 */
export function evaluatePublishedReadiness(input) {
  if (!input?.latestYmlOk) {
    return { ready: false, error: 'published latest.yml is missing' };
  }
  if (input.manifestOk === false) {
    return { ready: false, error: input.manifestError || 'published latest.yml failed validation' };
  }
  if (!input.blockmapOk || !input.exeOk) {
    return { ready: false, error: 'published installer or .blockmap is missing' };
  }
  let doc;
  try {
    doc = validateLatestYml(input.latestYmlDoc, { artifactName: input.artifactName });
  } catch (error) {
    return { ready: false, error: error?.message || String(error) };
  }
  if (!isNewerVersion(doc.version, input.packageVersion)) {
    return {
      ready: false,
      error: `published latest.yml version ${doc.version} is not newer than package ${input.packageVersion}`,
    };
  }
  if (!input.provenanceVersion || doc.version !== input.provenanceVersion) {
    return {
      ready: false,
      error: `published latest.yml version ${doc.version} does not match Windows provenance version ${input.provenanceVersion || 'missing'}`,
    };
  }
  if (!input.provenanceSha256 || !input.downloadedSha256
    || input.downloadedSha256 !== input.provenanceSha256) {
    return { ready: false, error: 'published installer sha256 does not match Windows provenance' };
  }
  if (!Number.isInteger(input.provenanceSizeBytes) || input.downloadedSizeBytes !== input.provenanceSizeBytes) {
    return { ready: false, error: 'published installer size does not match Windows provenance' };
  }
  const feedFile = doc.files.find((file) => file.url === input.artifactName) || doc.files[0];
  if (!input.downloadedSha512 || feedFile.sha512 !== input.downloadedSha512) {
    return { ready: false, error: 'published installer sha512 does not match latest.yml' };
  }
  if (feedFile.size !== input.downloadedSizeBytes) {
    return { ready: false, error: 'published installer size does not match latest.yml' };
  }
  return { ready: true, error: null, version: doc.version };
}

/**
 * @param {object} doc
 * @param {{ version?: string, artifactName?: string }} [expect]
 */
export function validateLatestYml(doc, expect = {}) {
  if (!doc || typeof doc !== 'object') fail('latest.yml did not parse to an object');
  if (typeof doc.version !== 'string' || !SEMVER_RE.test(doc.version)) {
    fail('latest.yml version must be a semver string');
  }
  if (expect.version && doc.version !== expect.version) {
    fail(`latest.yml version ${doc.version} does not match expected ${expect.version}`);
  }
  if (!Array.isArray(doc.files) || doc.files.length === 0) {
    fail('latest.yml files[] is required; electron-updater 6 reads files[], not only legacy path/sha512');
  }
  for (const [index, file] of doc.files.entries()) {
    for (const field of REQUIRED_FILE_FIELDS) {
      if (file[field] == null || file[field] === '') {
        fail(`latest.yml files[${index}] is missing ${field}`);
      }
    }
    if (!Number.isInteger(file.size) || file.size <= 0) {
      fail(`latest.yml files[${index}].size must be a positive integer`);
    }
    if (!isSha512Base64(file.sha512)) {
      fail(`latest.yml files[${index}].sha512 must be canonical base64 of exactly 64 bytes`);
    }
    if (typeof file.url !== 'string' || file.url !== file.url.split(/[\\/]/).pop()
      || file.url === '.' || file.url === '..' || /^[a-z][a-z0-9+.-]*:/i.test(file.url)) {
      fail(`latest.yml files[${index}].url must be a plain artifact filename`);
    }
    if (expect.artifactName && file.url !== expect.artifactName) {
      fail(`latest.yml files[${index}].url ${file.url} does not match expected artifact ${expect.artifactName}`);
    }
  }
  // Legacy top-level path/sha512, when present, must agree with files[] —
  // a matching legacy pair must not mask a different files[] artifact.
  if (doc.sha512 != null && !isSha512Base64(doc.sha512)) {
    fail('latest.yml sha512 must be canonical base64 of exactly 64 bytes');
  }
  if (doc.path != null) {
    const legacy = doc.files.find((file) => file.url === doc.path);
    if (!legacy) fail(`latest.yml path ${doc.path} does not match any files[].url`);
    if (doc.sha512 != null && legacy.sha512 !== doc.sha512) {
      fail('latest.yml sha512 does not match the files[] entry for path');
    }
  }
  return doc;
}

export function githubLatestYmlUrl(owner, repo, tag) {
  return `https://github.com/${owner}/${repo}/releases/download/${tag}/latest.yml`;
}

export function githubBlockmapUrl(owner, repo, tag, exeName) {
  return `https://github.com/${owner}/${repo}/releases/download/${tag}/${exeName}.blockmap`;
}
