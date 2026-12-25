'use strict';

/**
 * VoiceIsolate Pro — Electron Main Process
 * Master Blueprint v2.1 §VIII — hardened BrowserWindow + 100% offline packaged mode.
 *
 * Packaged apps serve the static build via the vip:// protocol (not file://) so
 * absolute paths like /app/models/*.onnx and /src/workers/*.js resolve locally
 * with COOP/COEP for SharedArrayBuffer — no network required for isolation.
 */
const {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  shell,
  protocol,
  net,
  session,
} = require('electron');
const path = require('path');
const fs = require('fs/promises');
const fsSync = require('fs');
const { pathToFileURL } = require('url');
const { spawn } = require('child_process');
const http = require('http');
const { autoUpdater } = require('electron-updater');
const { IPC } = require('./ipc-channels.cjs');
const { createSamProxy, isValidWorkerPort } = require('./sam-proxy.cjs');
const {
  authDomain, isAppUrl, isAllowedAppPermissionRequest, isSafeExternalUrl, isAllowedAuthPopup, isAllowedAuthNavigation, resolveInsideReal,
} = require('./navigation-policy.cjs');

const ROOT = path.join(__dirname, '..');
// A packaged build must never be flipped into dev mode by the environment:
// VIP_ELECTRON_DEV/VIP_DEV_URL would point the preload bridge and the trusted
// IPC origin at an arbitrary local server. Dev mode is unpackaged-only.
const isDev = !app.isPackaged;
const DEV_URL = process.env.VIP_DEV_URL || 'http://localhost:3000';

/** @type {import('child_process').ChildProcess|null} */
let samWorkerProc = null;
const envSamPort = Number(process.env.SAM_AUDIO_PORT);
let samWorkerPort = isValidWorkerPort(envSamPort) ? envSamPort : 8765;
const samProxy = createSamProxy({ port: () => samWorkerPort });

/** Essential offline assets projected from the generated canonical inventory.
 * Read lazily: a dev checkout may not have run the static build yet. */
function offlineModels() {
  const inventory = JSON.parse(fsSync.readFileSync(path.join(getStaticRoot(), 'app', 'models', 'models-manifest.json'), 'utf8'));
  return inventory.models.filter((m) => m.shipped && !m.optional).map((m) => ({
    file: m.filename, cacheKey: `${m.modelId || m.id}:${m.sha256}`, sha256: m.sha256, sizeBytes: m.sizeBytes,
  }));
}

/** @type {BrowserWindow | null} */
let mainWindow = null;

// Must run before app is ready — privileges for fetch/Worker/wasm under vip://
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'vip',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
      bypassCSP: false,
    },
  },
]);

// Download AND install are user-initiated only (banner buttons -> IPC).
// autoInstallOnAppQuit must stay false: true would install a downloaded
// update on quit without the user choosing Restart to install.
autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = false;

/** @type {object|null} */
let lastUpdateStatus = null;

function sendUpdateStatus(payload) {
  lastUpdateStatus = payload && typeof payload === 'object' ? { ...payload } : null;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(IPC.UPDATE_STATUS, payload);
  }
}

function setupAutoUpdater() {
  autoUpdater.on('checking-for-update', () => {
    sendUpdateStatus({ state: 'checking' });
  });
  autoUpdater.on('update-available', (info) => {
    sendUpdateStatus({ state: 'available', version: info.version, releaseNotes: info.releaseNotes });
  });
  autoUpdater.on('update-not-available', (info) => {
    sendUpdateStatus({ state: 'not-available', version: info.version });
  });
  autoUpdater.on('error', (err) => {
    sendUpdateStatus({ state: 'error', message: err?.message || String(err) });
  });
  autoUpdater.on('download-progress', (progress) => {
    sendUpdateStatus({
      state: 'downloading',
      percent: progress.percent,
      transferred: progress.transferred,
      total: progress.total,
    });
  });
  autoUpdater.on('update-downloaded', (info) => {
    sendUpdateStatus({ state: 'downloaded', version: info.version });
  });
}

/** Root of the static web build (public/ + src/ copy). */
function getStaticRoot() {
  if (app.isPackaged) {
    return path.join(app.getAppPath(), 'build');
  }
  return path.join(ROOT, 'build');
}

function modelCacheDir() {
  return path.join(app.getPath('userData'), 'models');
}

async function ensureModelCacheDir() {
  const dir = modelCacheDir();
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

/**
 * Copy bundled ONNX weights into {userData}/models so MLWorker desktop cache
 * hits disk without any network fetch (even if vip:// path resolution differs).
 */
async function seedBundledModels() {
  const modelsSrc = path.join(getStaticRoot(), 'app', 'models');
  if (!fsSync.existsSync(modelsSrc)) {
    console.warn('[electron] Bundled models folder missing:', modelsSrc);
    return { seeded: 0, skipped: 0 };
  }
  const cacheDir = await ensureModelCacheDir();
  let seeded = 0;
  let skipped = 0;
  for (const entry of offlineModels()) {
    const src = path.join(modelsSrc, entry.file);
    if (!fsSync.existsSync(src)) {
      console.warn('[electron] Offline model not bundled:', entry.file);
      continue;
    }
    const safe = entry.cacheKey.replace(/[^a-zA-Z0-9._-]/g, '_');
    const dest = path.join(cacheDir, `${safe}.onnx`);
    try {
      if (fsSync.existsSync(dest) && fsSync.statSync(dest).size === entry.sizeBytes
        && require('crypto').createHash('sha256').update(fsSync.readFileSync(dest)).digest('hex') === entry.sha256) {
        skipped += 1;
        continue;
      }
      await fs.copyFile(src, dest);
      seeded += 1;
    } catch (err) {
      console.warn('[electron] Failed to seed model', entry.file, err?.message || err);
    }
  }
  console.info(`[electron] Offline models: seeded=${seeded} skipped=${skipped}`);
  return { seeded, skipped };
}

/**
 * Resolve a vip:// URL to a path under the static root.
 * vip://app/index.html → build/index.html
 * vip://app/app/models/x.onnx → build/app/models/x.onnx
 */
function resolveVipPath(requestUrl) {
  let u;
  try {
    u = new URL(requestUrl);
  } catch {
    return null;
  }
  if (u.protocol !== 'vip:') return null;
  // Only the app's own host serves files: vip://anything-else must not become
  // a second origin holding the same build (and, via navigation, the preload).
  if (u.hostname !== 'app') return null;
  let pathname = decodeURIComponent(u.pathname || '/');
  // hostname is "app" for vip://app/...
  if (pathname.startsWith('/')) pathname = pathname.slice(1);
  if (!pathname || pathname.endsWith('/')) pathname = `${pathname}index.html`;
  const root = path.resolve(getStaticRoot());
  const full = path.resolve(path.join(root, pathname));
  if (!full.startsWith(root + path.sep) && full !== root) {
    return null;
  }
  return full;
}

function contentTypeFor(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const map = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json',
    '.wasm': 'application/wasm',
    '.onnx': 'application/octet-stream',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.woff2': 'font/woff2',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.mp4': 'video/mp4',
  };
  return map[ext] || 'application/octet-stream';
}

function registerVipProtocol() {
  const { vipSecurityHeaders } = require('./vip-csp.cjs');
  protocol.handle('vip', async (request) => {
    // Static build only: no state-changing methods against the file tree.
    // Error responses carry the same CSP/hardening headers as successes —
    // a 404 document must not be a policy-free document.
    const notFound = () => new Response('Not found', {
      status: 404,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', ...vipSecurityHeaders() },
    });
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method not allowed', {
        status: 405,
        headers: { Allow: 'GET, HEAD', ...vipSecurityHeaders() },
      });
    }
    const filePath = resolveVipPath(request.url);
    if (!filePath) return notFound();
    try {
      await fs.access(filePath);
    } catch {
      return notFound();
    }
    // Use net.fetch(file://) for range/stream support on large ONNX files.
    const fileUrl = pathToFileURL(filePath).href;
    const res = await net.fetch(fileUrl, { method: request.method });
    const headers = new Headers(res.headers);
    headers.set('Content-Type', contentTypeFor(filePath));
    // VIP-025: one strict CSP for the custom protocol (no inline-script
    // exception on any path), plus COOP/COEP (SharedArrayBuffer for
    // worklets / OLA) and hardening headers.
    for (const [name, value] of Object.entries(vipSecurityHeaders())) {
      headers.set(name, value);
    }
    // Cache models/wasm aggressively offline; keep HTML/JS fresher for updates.
    if (/\.(onnx|wasm)$/i.test(filePath)) {
      headers.set('Cache-Control', 'public, max-age=31536000, immutable');
    } else {
      headers.set('Cache-Control', 'no-cache');
    }
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.cjs'),
      // The preload exposes this as vipDesktop.firebaseAuthDomain so renderer
      // sign-in and the popup policy use one value.
      additionalArguments: [`--vip-firebase-auth-domain=${authDomain()}`],
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());

  // No <webview> guests, ever (webviewTag is already off by default; this
  // keeps it that way if a future change flips it).
  mainWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    // Allow Google / Firebase OAuth + Drive Picker popups inside Electron.
    // Everything else opens in the system browser (offline-capable default),
    // and only for web/mail schemes: the OS can launch programs from others.
    if (isAllowedAuthPopup(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 520,
          height: 740,
          autoHideMenuBar: true,
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
      };
    }
    if (isSafeExternalUrl(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  // The preload bridge is attached to whatever document this window holds, so
  // the window must never leave the app's own origin — including through a
  // server-side redirect, which fires will-redirect rather than will-navigate.
  const keepOnAppOrigin = (event, url) => {
    if (isAppUrl(url, { isDev, devUrl: DEV_URL })) return;
    event.preventDefault();
    if (isSafeExternalUrl(url)) shell.openExternal(url);
  };
  mainWindow.webContents.on('will-navigate', keepOnAppOrigin);
  mainWindow.webContents.on('will-redirect', keepOnAppOrigin);

  // Sign-in popups stay inside the Firebase/Google OAuth flow and may not open
  // further windows.
  mainWindow.webContents.on('did-create-window', (popup) => {
    const keepOnAuthFlow = (event, url) => {
      if (isAllowedAuthNavigation(url)) return;
      event.preventDefault();
      if (isSafeExternalUrl(url)) shell.openExternal(url);
    };
    popup.webContents.on('will-navigate', keepOnAuthFlow);
    popup.webContents.on('will-redirect', keepOnAuthFlow);
    popup.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  });

  if (isDev) {
    mainWindow.loadURL(DEV_URL);
    if (process.env.VIP_ELECTRON_DEVTOOLS === '1') {
      mainWindow.webContents.openDevTools({ mode: 'detach' });
    }
  } else {
    // vip:// — not file:// — so absolute app paths and fetch() work offline.
    mainWindow.loadURL('vip://app/index.html');
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

/**
 * Register an IPC handler that answers only the app's own document; a popup
 * or any other origin that somehow holds the preload is refused.
 */
function handleTrusted(channel, fn) {
  ipcMain.handle(channel, (evt, ...args) => {
    // Bound to the main window's top frame: a popup or subframe that reaches
    // the app origin is still a different sender.
    const fromMainFrame = Boolean(mainWindow)
      && evt.sender === mainWindow.webContents
      && evt.senderFrame === evt.sender.mainFrame;
    const senderUrl = evt.senderFrame?.url || '';
    if (!fromMainFrame || !isAppUrl(senderUrl, { isDev, devUrl: DEV_URL })) {
      throw new Error(`[VIP] IPC ${channel} refused for untrusted sender`);
    }
    return fn(evt, ...args);
  });
}

function registerIpc() {
  handleTrusted(IPC.PLATFORM, () => process.platform);
  handleTrusted(IPC.APP_VERSION, () => app.getVersion());

  handleTrusted(IPC.OPEN_FILE, async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: 'Import Audio or Video',
      properties: ['openFile'],
      filters: [
        {
          name: 'Audio & Video',
          extensions: [
            'wav', 'wave', 'mp3', 'flac', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'webm', 'weba',
            'aiff', 'aif', 'caf', 'wma', 'mka', 'm4b', 'm4r', 'amr', 'ac3', 'eac3',
            'mp4', 'm4v', 'mov', 'mkv', 'avi', 'ogv', '3gp', '3g2', 'wmv', 'mpeg', 'mpg',
            'ts', 'm2ts', 'mts', 'flv', 'f4v', 'asf',
          ],
        },
        {
          name: 'Video',
          extensions: [
            'mp4', 'm4v', 'mov', 'mkv', 'avi', 'ogv', '3gp', '3g2', 'wmv', 'mpeg', 'mpg',
            'webm', 'ts', 'm2ts', 'mts', 'flv', 'f4v', 'asf',
          ],
        },
        {
          name: 'Audio',
          extensions: [
            'wav', 'wave', 'mp3', 'flac', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'webm', 'weba',
            'aiff', 'aif', 'caf', 'wma', 'mka', 'm4b', 'm4r', 'amr', 'ac3', 'eac3',
          ],
        },
        { name: 'All Files', extensions: ['*'] },
      ],
    });
    if (canceled || filePaths.length === 0) {
      return { canceled: true };
    }
    const filePath = filePaths[0];
    const data = await fs.readFile(filePath);
    return {
      canceled: false,
      filePath,
      buffer: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
    };
  });

  handleTrusted(IPC.SAVE_FILE, async (_evt, opts) => {
    const defaultName = (opts && opts.defaultName) || 'voiceisolate-export.wav';
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: 'Export Audio',
      defaultPath: defaultName,
      filters: (opts && opts.filters) || [
        { name: 'WAV', extensions: ['wav'] },
        { name: 'MP3', extensions: ['mp3'] },
      ],
    });
    if (canceled || !filePath) return { canceled: true };

    const buffer = Buffer.from(opts.buffer);
    await fs.writeFile(filePath, buffer);
    return { canceled: false, filePath };
  });

  handleTrusted(IPC.MODEL_CACHE_PATH, async () => ensureModelCacheDir());

  handleTrusted(IPC.READ_MODEL_CACHE, async (_evt, relativePath) => {
    const full = await resolveInsideReal(fs, await ensureModelCacheDir(), relativePath);
    if (!full) return null;
    try {
      const data = await fs.readFile(full);
      return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    } catch {
      return null;
    }
  });

  handleTrusted(IPC.WRITE_MODEL_CACHE, async (_evt, opts) => {
    const dir = await ensureModelCacheDir();
    const rel = opts && opts.relativePath;
    if (!(await resolveInsideReal(fs, dir, rel))) return { ok: false, bytes: 0 };
    const full = path.resolve(dir, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    // Re-check after mkdir: a symlinked parent created in between must not redirect the write.
    if (!(await resolveInsideReal(fs, dir, rel))) return { ok: false, bytes: 0 };
    const buf = Buffer.from(opts.buffer);
    await fs.writeFile(full, buf);
    return { ok: true, bytes: buf.byteLength };
  });

  handleTrusted(IPC.UPDATE_CHECK, async () => {
    if (!app.isPackaged) {
      return { ok: false, reason: 'dev' };
    }
    if (!net.isOnline()) {
      return { ok: false, reason: 'offline' };
    }
    const result = await autoUpdater.checkForUpdates();
    return { ok: true, updateInfo: result?.updateInfo?.version || null };
  });

  handleTrusted(IPC.UPDATE_DOWNLOAD, async () => {
    if (!app.isPackaged) return { ok: false, reason: 'dev' };
    if (!net.isOnline()) return { ok: false, reason: 'offline' };
    await autoUpdater.downloadUpdate();
    return { ok: true };
  });

  handleTrusted(IPC.UPDATE_INSTALL, () => {
    if (!app.isPackaged) return { ok: false, reason: 'dev' };
    autoUpdater.quitAndInstall();
    return { ok: true };
  });

  handleTrusted(IPC.UPDATE_STATUS_GET, () => lastUpdateStatus);

  // ── Local SAM-Audio worker (Option B) ───────────────────────────────────
  handleTrusted(IPC.SAM_WORKER_STATUS, async () => {
    const running = !!(samWorkerProc && !samWorkerProc.killed);
    const baseUrl = `http://127.0.0.1:${samWorkerPort}`;
    let healthy = false;
    if (running) {
      healthy = await probeSamHealth(baseUrl);
    }
    return {
      running,
      healthy,
      baseUrl,
      port: samWorkerPort,
      mode: process.env.SAM_AUDIO_MODE || 'local-worker',
      browserSam: false,
    };
  });

  handleTrusted(IPC.SAM_WORKER_START, async (_evt, opts) => {
    const port = opts?.port === undefined ? samWorkerPort : Number(opts.port);
    if (!isValidWorkerPort(port)) return { ok: false, reason: 'invalid-port' };
    if (samWorkerProc && !samWorkerProc.killed) {
      return { ok: true, already: true, baseUrl: `http://127.0.0.1:${samWorkerPort}` };
    }
    const script = resolveSamWorkerScript();
    if (!script || !fsSync.existsSync(script)) {
      return { ok: false, reason: 'worker-script-missing', tried: script };
    }
    const python = resolveSamPython();
    try {
      samWorkerPort = port;
      const ffmpegBin = resolveFfmpegSharedBin();
      const env = {
        ...process.env,
        SAM_AUDIO_MODE: process.env.SAM_AUDIO_MODE || 'local-worker',
        SAM_AUDIO_HOST: '127.0.0.1',
        SAM_AUDIO_PORT: String(port),
        SAM_AUDIO_MODEL: process.env.SAM_AUDIO_MODEL || 'facebook/sam-audio-small',
        // Production desktop: prefer real model; allow mock only if explicitly set
        SAM_AUDIO_PRODUCTION: process.env.SAM_AUDIO_PRODUCTION || '1',
        SAM_AUDIO_ALLOW_MOCK: process.env.SAM_AUDIO_ALLOW_MOCK || '0',
        SAM_AUDIO_PRELOAD: process.env.SAM_AUDIO_PRELOAD || '1',
      };
      if (ffmpegBin) {
        env.PATH = `${ffmpegBin}${path.delimiter}${env.PATH || ''}`;
        env.VIP_FFMPEG_SHARED_BIN = ffmpegBin;
      }
      let spawnErr = null;
      samWorkerProc = spawn(
        python,
        [script, '--host', '127.0.0.1', '--port', String(port), '--preload'],
        {
          cwd: path.dirname(script),
          env,
          stdio: ['ignore', 'ignore', 'pipe'],
          windowsHide: true,
        },
      );
      samWorkerProc.on('error', (err) => {
        spawnErr = err;
        console.error('[electron][sam-worker] spawn error', err?.message || err);
        samWorkerProc = null;
      });
      samWorkerProc.on('exit', () => {
        samWorkerProc = null;
      });
      samWorkerProc.stderr?.on('data', (buf) => {
        // Avoid logging potential secrets; only short process noise.
        const line = String(buf).trim().slice(0, 200);
        if (line) console.info('[electron][sam-worker]', line);
      });
      // Brief wait for listen (or async spawn failure)
      await new Promise((r) => setTimeout(r, 400));
      if (spawnErr || !samWorkerProc) {
        return {
          ok: false,
          reason: spawnErr?.message || 'spawn-failed',
          baseUrl: `http://127.0.0.1:${port}`,
        };
      }
      const baseUrl = `http://127.0.0.1:${port}`;
      const healthy = await probeSamHealth(baseUrl);
      return { ok: true, baseUrl, healthy };
    } catch (err) {
      samWorkerProc = null;
      return { ok: false, reason: err?.message || 'spawn-failed' };
    }
  });

  handleTrusted(IPC.SAM_WORKER_STOP, async () => {
    if (samWorkerProc && !samWorkerProc.killed) {
      try {
        samWorkerProc.kill();
      } catch { /* ignore */ }
      samWorkerProc = null;
    }
    return { ok: true };
  });

  // The renderer's CSP blocks loopback fetches and the worker answers no CORS
  // preflight, so separation and cancellation go through the main process.
  handleTrusted(IPC.SAM_WORKER_SEPARATE, (_evt, req) => samProxy.separate(req));
  handleTrusted(IPC.SAM_WORKER_CANCEL, (_evt, jobId) => samProxy.cancel(jobId));

  handleTrusted(IPC.SAM_WORKER_CAPABILITIES, async () => {
    const baseUrl = `http://127.0.0.1:${samWorkerPort}`;
    try {
      const body = await httpGetJson(`${baseUrl}/capabilities`);
      return { ok: true, capabilities: body, baseUrl };
    } catch (err) {
      return { ok: false, reason: err?.message || 'unreachable', baseUrl };
    }
  });
}

/** Packaged Electron: process.resourcesPath/sam-audio; dev: repo services/sam-audio */
function resolveSamWorkerScript() {
  const candidates = [
    process.env.SAM_AUDIO_WORKER_SCRIPT,
    path.join(process.resourcesPath || '', 'sam-audio', 'server.py'),
    path.join(ROOT, 'services', 'sam-audio', 'server.py'),
    path.join(ROOT, 'build', 'sam-audio', 'server.py'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fsSync.existsSync(c)) return c;
  }
  return candidates[candidates.length - 1] || null;
}

function resolveSamPython() {
  if (process.env.SAM_AUDIO_PYTHON) return process.env.SAM_AUDIO_PYTHON;
  if (process.env.PYTHON) return process.env.PYTHON;
  const pointers = [
    path.join(process.resourcesPath || '', 'sam-audio', '.python-path'),
    path.join(ROOT, 'services', 'sam-audio', '.python-path'),
    path.join(ROOT, '.venv-sam', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'),
  ];
  for (const p of pointers) {
    try {
      if (p.endsWith('python') || p.endsWith('python.exe')) {
        if (fsSync.existsSync(p)) return p;
      } else if (fsSync.existsSync(p)) {
        const line = fsSync.readFileSync(p, 'utf8').trim();
        if (line && fsSync.existsSync(line)) return line;
      }
    } catch { /* continue */ }
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

/** Shared FFmpeg bin dir (Windows torchcodec / production SAM). */
function resolveFfmpegSharedBin() {
  if (process.env.VIP_FFMPEG_SHARED_BIN && fsSync.existsSync(process.env.VIP_FFMPEG_SHARED_BIN)) {
    return process.env.VIP_FFMPEG_SHARED_BIN;
  }
  const pointer = path.join(ROOT, 'services', 'sam-audio', '.ffmpeg-bin');
  try {
    if (fsSync.existsSync(pointer)) {
      const line = fsSync.readFileSync(pointer, 'utf8').trim();
      if (line && fsSync.existsSync(line)) return line;
    }
  } catch { /* ignore */ }
  const roots = [
    path.join(ROOT, '.tools', 'ffmpeg-shared'),
    path.join(process.resourcesPath || '', 'ffmpeg-shared'),
  ];
  for (const root of roots) {
    if (!fsSync.existsSync(root)) continue;
    const stack = [root];
    while (stack.length) {
      const d = stack.pop();
      let ents;
      try {
        ents = fsSync.readdirSync(d, { withFileTypes: true });
      } catch {
        continue;
      }
      if (ents.some((e) => e.isFile() && /^avcodec/i.test(e.name))) return d;
      for (const e of ents) {
        if (e.isDirectory()) stack.push(path.join(d, e.name));
      }
    }
  }
  return null;
}

function probeSamHealth(baseUrl) {
  return httpGetJson(`${baseUrl}/health`)
    .then((b) => !!b.ok)
    .catch(() => false);
}

function httpGetJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: 2000 }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('timeout'));
    });
  });
}

app.whenReady().then(async () => {
  // Deny device permissions by default: live-microphone ingestion is
  // architecturally forbidden, and no shipped flow needs camera, geolocation
  // or notifications. Clipboard write stays (copy-log buttons); fullscreen
  // stays (visualizer). Those two are granted only to the main frame of
  // the trusted app window. Auth popups, iframes, and any other page are refused.
  const permissionAllowed = (wc, permission, details = {}) => {
    const trustedWindow = Boolean(mainWindow) && wc === mainWindow.webContents;
    return trustedWindow && isAllowedAppPermissionRequest(permission, details, { isDev, devUrl: DEV_URL });
  };
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    callback(permissionAllowed(wc, permission, details));
  });
  session.defaultSession.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => (
    permissionAllowed(wc, permission, {
      ...(details || {}),
      requestingUrl: details?.requestingUrl || requestingOrigin,
    })
  ));
  registerVipProtocol();
  setupAutoUpdater();
  registerIpc();

  // Seed filesystem model cache before UI loads so offline ML never waits on fetch.
  try {
    await seedBundledModels();
  } catch (err) {
    console.warn('[electron] Model seed failed (non-fatal):', err?.message || err);
  }

  createWindow();

  // Auto-update is optional — never blocks offline use.
  if (
    app.isPackaged
    && process.env.VIP_SKIP_AUTO_UPDATE !== '1'
    && net.isOnline()
  ) {
    autoUpdater.checkForUpdates().catch((err) => {
      console.warn('[electron] Auto-update check failed:', err?.message || err);
    });
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (samWorkerProc && !samWorkerProc.killed) {
    try { samWorkerProc.kill(); } catch { /* ignore */ }
    samWorkerProc = null;
  }
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  if (samWorkerProc && !samWorkerProc.killed) {
    try { samWorkerProc.kill(); } catch { /* ignore */ }
    samWorkerProc = null;
  }
});
