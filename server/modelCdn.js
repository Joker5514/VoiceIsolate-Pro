'use strict';
/**
 * Model CDN origin resolution (Blob -> R2 migration).
 *
 * Priority: MODEL_CDN_BASE_URL (Cloudflare R2 public origin, e.g.
 * https://models.voiceisolatepro.com or https://<bucket>.r2.dev)
 * > BLOB_BASE_URL (legacy Vercel Blob) > built-in Blob default.
 * Blob stays as fallback during transition; setting MODEL_CDN_BASE_URL
 * in the hosting env is the only switch once the model is uploaded to R2.
 */
export const DEFAULT_BLOB_MODEL_BASE =
  'https://3jq9akm8vl1tub82.public.blob.vercel-storage.com';

function cleanBase(value) {
  const v = (value || '').trim().replace(/\/+$/, '');
  if (!v) return null;
  try {
    const url = new URL(v);
    if (url.protocol !== 'https:' && url.hostname !== 'localhost') return null;
    return url.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function resolveModelCdnBase(env = process.env) {
  return (
    cleanBase(env.MODEL_CDN_BASE_URL) ||
    cleanBase(env.BLOB_BASE_URL) ||
    DEFAULT_BLOB_MODEL_BASE
  );
}

export function modelCdnProvider(env = process.env) {
  if (cleanBase(env.MODEL_CDN_BASE_URL)) return 'r2';
  return 'vercel-blob';
}
