'use strict';

let resolveModelCdnBase;
let modelCdnProvider;
let DEFAULT_BLOB_MODEL_BASE;

beforeAll(async () => {
  ({ resolveModelCdnBase, modelCdnProvider, DEFAULT_BLOB_MODEL_BASE } =
    await import('../server/modelCdn.js'));
});

describe('model CDN base resolution (Blob -> R2)', () => {
  it('defaults to the built-in Blob origin', () => {
    expect(resolveModelCdnBase({})).toBe(DEFAULT_BLOB_MODEL_BASE);
    expect(modelCdnProvider({})).toBe('vercel-blob');
  });

  it('prefers MODEL_CDN_BASE_URL (R2) over Blob', () => {
    const env = {
      MODEL_CDN_BASE_URL: 'https://models.example.com/',
      BLOB_BASE_URL: 'https://x.public.blob.vercel-storage.com',
    };
    expect(resolveModelCdnBase(env)).toBe('https://models.example.com');
    expect(modelCdnProvider(env)).toBe('r2');
  });

  it('falls back to BLOB_BASE_URL when R2 is unset or invalid', () => {
    expect(resolveModelCdnBase({ BLOB_BASE_URL: 'https://x.public.blob.vercel-storage.com/' }))
      .toBe('https://x.public.blob.vercel-storage.com');
    expect(resolveModelCdnBase({
      MODEL_CDN_BASE_URL: 'http://insecure.example.com',
      BLOB_BASE_URL: 'https://x.public.blob.vercel-storage.com',
    })).toBe('https://x.public.blob.vercel-storage.com');
    expect(resolveModelCdnBase({ MODEL_CDN_BASE_URL: 'not a url' })).toBe(DEFAULT_BLOB_MODEL_BASE);
  });
});
