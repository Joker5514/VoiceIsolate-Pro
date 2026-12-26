/**
 * VoiceIsolate Pro — ESLint Configuration (Flat Config)
 * https://eslint.org/docs/latest/use/configure/configuration-files
 */
import js from '@eslint/js';
import globals from 'globals';

export default [
  js.configs.recommended,

  // ESLint 10 added these two rules to `recommended` as errors; the codebase
  // predates them (55 pre-existing hits). Keep them visible as warnings so
  // the security-driven ESLint bump doesn't break lint; promote back to
  // error once the hits are cleaned up.
  {
    rules: {
      'no-useless-assignment': 'warn',
      'preserve-caught-error': 'warn',
    },
  },

  // ── Broad catch-all: ALL public/app browser scripts ───────────────────────────
  // IMPORTANT: this must come BEFORE the worker-specific overrides below.
  // In flat config the last matching rule wins for scalar options (sourceType).
  // Workers override sourceType back to 'script' in their entries further down.
  {
    files: ['public/app/**/*.js', 'public/sw.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',   // safe default for ESM files; workers override below
      globals: {
        ...globals.browser,
        ...globals.worker,
        importScripts:    'readonly',
        SharedRingBuffer: 'readonly',
        module:           'readonly',   // UMD export guards in legacy files
      },
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_|^e$', caughtErrorsIgnorePattern: '^_' }],
      'no-undef': 'error',
      'no-empty': ['error', { allowEmptyCatch: true }],
      // `/* global window, fetch */` headers (ml-worker-fetch-cache.js) are not redeclarations.
      'no-redeclare': ['error', { builtinGlobals: false }],
    },
  },
  {
    // Runtime globals from other scripts, each use guarded by `typeof`.
    files: ['public/app/vip-boot.js'],
    languageOptions: { globals: { VoiceIsolatePro: 'readonly', Auth: 'readonly' } },
  },
  {
    files: ['public/app/batch-orchestrator.js'],
    languageOptions: { globals: { createFFmpeg: 'readonly', DSPCore: 'readonly' } },
  },
  {
    // Browser scripts that also evaluate under Jest and Electron. The shared
    // WAV encoder is loaded with a CJS fallback (`typeof require` / `process.cwd`).
    // `require` is a CommonJS free variable, not a browser global and not
    // `globalThis.require`, so the guard has to name it. Declare those two
    // names only on these files. `no-undef` stays an error everywhere else.
    files: [
      'public/app/batch-orchestrator.js',
      'public/app/batch-processor.js',
      'public/app/dsp-core.js',
    ],
    languageOptions: {
      globals: {
        process: 'readonly',
        require: 'readonly',
      },
    },
  },

  // ── Specific file overrides (come after catch-all; later entries win) ─────────
  {
    files: ['public/app/app.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.browser,
        ort: 'readonly',
        THREE: 'readonly',
        module: 'readonly',
        PipelineState: 'readonly',
        PipelineOrchestrator: 'readonly',
        SpeakerRegistry: 'readonly',
        Auth: 'readonly',
      },
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_|^e$', varsIgnorePattern: '^SLIDER_REGISTRY$', caughtErrorsIgnorePattern: '^_' }],
      'no-undef': 'error',
      'no-empty': ['error', { allowEmptyCatch: true }],
      'semi': ['warn', 'always'],
      'quotes': ['warn', 'single', { avoidEscape: true }],
    },
  },
  {
    files: ['public/app/slider-map.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.browser },
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_|^e$', caughtErrorsIgnorePattern: '^_' }],
      'no-undef': 'error',
      'no-empty': ['error', { allowEmptyCatch: true }],
      'semi': ['warn', 'always'],
      'quotes': ['warn', 'single', { avoidEscape: true }],
    },
  },
  {
    files: ['public/app/vip-enhancements.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.browser },
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_|^e$', caughtErrorsIgnorePattern: '^_' }],
      'no-undef': 'error',
      'no-empty': ['error', { allowEmptyCatch: true }],
      'semi': ['warn', 'always'],
      'quotes': ['warn', 'single', { avoidEscape: true }],
    },
  },
  {
    // AudioWorklet processors — run in AudioWorkletGlobalScope (no import/export)
    files: ['public/app/dsp-processor.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script', // overrides catch-all's 'module'
      globals: {
        ...globals.browser,
        AudioWorkletProcessor: 'readonly',
        registerProcessor:     'readonly',
        currentFrame:          'readonly',
        currentTime:           'readonly',
        sampleRate:            'readonly',
      },
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_|^e$', caughtErrorsIgnorePattern: '^_' }],
      'no-undef': 'error',
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
  {
    // Offline DSP Web Worker — uses importScripts (no import/export)
    files: ['public/app/dsp-worker.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script', // overrides catch-all's 'module'
      globals: {
        ...globals.worker,
        importScripts: 'readonly',
      },
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }],
      'no-undef': 'error',
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
  {
    // ML inference Web Worker — uses importScripts to load ONNX Runtime
    files: ['public/app/ml-worker.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script', // overrides catch-all's 'module'
      globals: {
        ...globals.worker,
        importScripts: 'readonly',
      },
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_|^e$', caughtErrorsIgnorePattern: '^_' }],
      'no-undef': 'error',
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
  {
    // revenuecat.js — browser script with optional CommonJS export guard
    files: ['public/app/revenuecat.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script', // overrides catch-all's 'module'
      globals: {
        ...globals.browser,
        module: 'readonly',
      },
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_|^e$', caughtErrorsIgnorePattern: '^_' }],
      'no-undef': 'error',
      'no-empty': ['error', { allowEmptyCatch: true }],
      'semi': ['warn', 'always'],
      'quotes': ['warn', 'single', { avoidEscape: true }],
    },
  },
  {
    // session-persist.js — ES module (app.js imports it); configuring it as a
    // script made every lint run stop at a parse error on its first export.
    files: ['public/app/session-persist.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.browser },
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_|^e$', caughtErrorsIgnorePattern: '^_' }],
      'no-undef': 'error',
      'no-empty': ['error', { allowEmptyCatch: true }],
      'semi': ['warn', 'always'],
      'quotes': ['warn', 'single', { avoidEscape: true }],
    },
  },

  // ── Top-level public pages (landing.js etc.) — browser ES modules ────────────
  {
    files: ['public/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.browser },
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_|^e$', caughtErrorsIgnorePattern: '^_' }],
      'no-undef': 'error',
      'no-empty': ['error', { allowEmptyCatch: true }],
      'semi': ['warn', 'always'],
      'quotes': ['warn', 'single', { avoidEscape: true }],
    },
  },

  // ── Stem-Split & Live-Mix architecture (src/ — see CLAUDE.md §2) ─────────────
  {
    // Layers 1/3/4 — browser ES modules
    files: [
      'src/core/**/*.js',
      'src/diagnostics/**/*.js',
      'src/pipeline/**/*.js',
      'src/presentation/**/*.js',
      'src/platform/**/*.js',
      'src/state/**/*.js',
      'src/ui/**/*.js',
    ],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.browser },
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_|^e$', caughtErrorsIgnorePattern: '^_' }],
      'no-undef': 'error',
      'no-empty': ['error', { allowEmptyCatch: true }],
      'semi': ['warn', 'always'],
      'quotes': ['warn', 'single', { avoidEscape: true }],
    },
  },
  {
    // Layer 2 — classic Web Worker (importScripts, no import/export)
    files: ['src/workers/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script',
      globals: {
        ...globals.worker,
        importScripts: 'readonly',
        ort: 'readonly',
      },
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_|^e$', caughtErrorsIgnorePattern: '^_' }],
      'no-undef': 'error',
      'no-empty': ['error', { allowEmptyCatch: true }],
      'semi': ['warn', 'always'],
      'quotes': ['warn', 'single', { avoidEscape: true }],
    },
  },
  {
    // Layer 2 — AudioWorklet processors (*Processor.js files)
    // Run in AudioWorkletGlobalScope (no import/export, special globals)
    files: ['src/workers/*Processor.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script',
      globals: {
        ...globals.browser,
        AudioWorkletProcessor: 'readonly',
        registerProcessor: 'readonly',
        sampleRate: 'readonly',
        currentFrame: 'readonly',
        currentTime: 'readonly',
      },
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_|^e$', caughtErrorsIgnorePattern: '^_' }],
      'no-undef': 'error',
      'no-empty': ['error', { allowEmptyCatch: true }],
      'semi': ['warn', 'always'],
      'quotes': ['warn', 'single', { avoidEscape: true }],
    },
  },
  {
    // Layer 2 — module workers (spawned with { type: 'module' }); they import
    // src/core/ directly, so sourceType flips back to 'module'.
    files: [
      'src/workers/DiarizationWorker.js',
      'src/workers/SpectralCleanupWorker.js',
      'src/workers/FullAnalysisWorker.js',
      'src/workers/AudioEncoderWorker.js',
      'src/workers/AudioReviewWorker.js',
      'src/workers/USMWorker.js',
      'src/workers/SourceHashWorker.js',
      'src/sam3_integration/worker.js',
      'public/app/sam3-worker.js',
    ],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.worker },
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_|^e$', caughtErrorsIgnorePattern: '^_' }],
      'no-undef': 'error',
      'no-empty': ['error', { allowEmptyCatch: true }],
      'semi': ['warn', 'always'],
      'quotes': ['warn', 'single', { avoidEscape: true }],
    },
  },
  {
    // SAM 3 vision sidecar (main-thread modules; no AudioWorklet)
    files: ['src/sam3_integration/**/*.js'],
    ignores: ['src/sam3_integration/worker.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.browser, ...globals.node },
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_|^e$', caughtErrorsIgnorePattern: '^_' }],
      'no-undef': 'error',
      'no-empty': ['error', { allowEmptyCatch: true }],
      'semi': ['warn', 'always'],
      'quotes': ['warn', 'single', { avoidEscape: true }],
    },
  },

  // ── Backend / tooling ─────────────────────────────────────────────────────────
  {
    // API handlers (api/ and api-routes/) — Node.js ESM
    files: ['api/**/*.js', 'api-routes/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.node },
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_|^e$', caughtErrorsIgnorePattern: '^_' }],
      'no-undef': 'error',
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
  {
    // Electron main + preload — Node.js CommonJS (Blueprint v2.1 §VIII)
    files: ['electron/**/*.cjs', 'electron/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'commonjs',
      globals: { ...globals.node },
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }],
      'no-undef': 'error',
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
  {
    // Dev server + security middleware — Node.js ESM. Root middleware.js is
    // the Vercel Edge middleware (also ESM: export const config / default).
    files: ['server.js', 'server/**/*.js', 'middleware.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.node },
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_|^e$', caughtErrorsIgnorePattern: '^_' }],
      'no-undef': 'error',
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
  {
    // Build/validation scripts (.js/.cjs) and Jest test files — CommonJS
    files: ['scripts/**/*.js', 'scripts/**/*.cjs', 'tests/**/*.test.js', 'tests/**/*.js', 'tests/**/*.cjs'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'commonjs',
      globals: {
        ...globals.node,
        ...globals.jest,
      },
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }],
      'no-undef': 'error',
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-redeclare': ['error', { builtinGlobals: false }],
    },
  },
  {
    // Jest tests also drive a real browser (Playwright page.evaluate() /
    // addInitScript() callbacks) and stub DOM APIs, so browser globals
    // (window, document, HTMLElement, FileReader, ...) are real there.
    // Without them every such callback false-positives no-undef (63 hits,
    // Dec 26 2026). Scoped to tests/ only — src/ rules are unchanged.
    files: ['tests/**/*.test.js', 'tests/**/*.js', 'tests/**/*.cjs'],
    languageOptions: { globals: { ...globals.browser } },
  },
  {
    // Browser-driving tools: page.evaluate()/addInitScript() callbacks and the
    // a11y probes run inside the page, so browser globals are real there.
    // scripts/lib/a11y-probes.js used to say `/* eslint-env browser */`. Flat
    // config ignores that comment and warns. These globals replace it.
    files: [
      'scripts/*-smoke.cjs',
      'scripts/*-check.cjs',
      'scripts/bench-isolation-speed.cjs',
      'scripts/perf/perf-harness.cjs',
      'scripts/lib/a11y-probes.js',
    ],
    languageOptions: { globals: { ...globals.browser } },
  },
  {
    // ESM scripts (.mjs)
    files: ['scripts/**/*.mjs'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.node },
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }],
      'no-undef': 'error',
    },
  },

  {
    // Shared SAM runtime package (ships in the Electron bundle) — Node.js ESM
    files: ['packages/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.node },
    },
  },

  // ── Ignores ───────────────────────────────────────────────────────────────────
  {
    ignores: [
      'node_modules/**',
      'v19-demo/**',
      'public/lib/**',   // third-party minified vendor files (ort, three.js)
      'android/**',
      'ios/**',
      'build/**',
      'public/src/**',   // Vercel build copy of src/ (linted at the source)
      'fastlane/**',
    ],
  },
];
