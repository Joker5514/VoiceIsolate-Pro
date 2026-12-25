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

/**
 * @param {object} doc
 * @param {{ version?: string, artifactName?: string }} [expect]
 */
export function validateLatestYml(doc, expect = {}) {
  if (!doc || typeof doc !== 'object') fail('latest.yml did not parse to an object');
  if (typeof doc.version !== 'string' || !/^\d+\.\d+\.\d+/.test(doc.version)) {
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
    if (typeof file.sha512 !== 'string' || file.sha512.length < 16) {
      fail(`latest.yml files[${index}].sha512 is missing or too short`);
    }
    if (expect.artifactName && file.url !== expect.artifactName && doc.path !== expect.artifactName) {
      fail(`latest.yml does not name expected artifact ${expect.artifactName}`);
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
