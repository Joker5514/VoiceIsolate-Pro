/**
 * VoiceIsolate Pro — Stems Signature 3D Audio-Reactive Visualizer
 * ---------------------------------------------------------------
 * Observational-only 3D radial bar ring + luminous central sphere + floating
 * crimson/gold particles for the Stems page (/). Uses vendored Three.js
 * (/lib/three.module.min.js) with an automatic 2D Canvas 3D-perspective
 * fallback if WebGL is unavailable.
 *
 * Audio safety guarantees:
 *  - Never creates a second playback pipeline or modifies DSP routing/gain.
 *  - Taps only the existing PlaybackMixer AnalyserNode via
 *    window.__vipDiagnostics.mixer.getAnalyser().
 *  - Never invents peak numbers: reports "-∞ dB" whenever unloaded, idle,
 *    silent, or paused.
 *  - Caps DPR on mobile, pauses RAF when document.hidden, respects
 *    prefers-reduced-motion, and disposes Three.js resources on unload.
 */

const BAR_COUNT = 64;
const PARTICLE_COUNT = 72;

function getMixer() {
  try {
    return window.__vipDiagnostics && window.__vipDiagnostics.mixer
      ? window.__vipDiagnostics.mixer
      : null;
  } catch {
    return null;
  }
}

function getAnalyser() {
  const mixer = getMixer();
  if (!mixer || typeof mixer.getAnalyser !== 'function') return null;
  try {
    return mixer.getAnalyser() || null;
  } catch {
    return null;
  }
}

function hasLoadedAudio() {
  const mixer = getMixer();
  if (mixer) {
    try {
      if (mixer.cleanBuffer || mixer.origBuffer || mixer.rawBuffer) return true;
      if (typeof mixer.duration === 'function' && mixer.duration() > 0) return true;
    } catch { /* ignore */ }
  }
  const playBtn = document.getElementById('playBtn');
  if (playBtn && !playBtn.disabled) return true;
  const uploadPanel = document.getElementById('uploadPanel');
  if (uploadPanel && uploadPanel.dataset && uploadPanel.dataset.state && uploadPanel.dataset.state !== 'empty') {
    return true;
  }
  return false;
}

function hasProcessedAudio() {
  const mixer = getMixer();
  if (mixer && mixer.cleanBuffer) return true;
  const cleanedBtn = document.getElementById('compareCleanedBtn');
  return Boolean(cleanedBtn && !cleanedBtn.disabled);
}

function isStemsPlaying() {
  const mixer = getMixer();
  if (mixer && typeof mixer.isPlaying === 'function') {
    try {
      if (mixer.isPlaying()) return true;
    } catch { /* ignore */ }
  }
  const playBtn = document.getElementById('playBtn');
  return Boolean(playBtn && playBtn.getAttribute('aria-pressed') === 'true');
}

function getCompareMode() {
  const origBtn = document.getElementById('compareOriginalBtn');
  const cleanBtn = document.getElementById('compareCleanedBtn');
  const remBtn = document.getElementById('compareRemovedBtn');
  if (origBtn && origBtn.getAttribute('aria-pressed') === 'true') return 'original';
  if (remBtn && remBtn.getAttribute('aria-pressed') === 'true') return 'removed';
  if (cleanBtn && cleanBtn.getAttribute('aria-pressed') === 'true') return 'processed';
  return hasProcessedAudio() ? 'processed' : 'original';
}

function getModeLabel(mode, processed) {
  if (!processed) return 'RAW MIX';
  if (mode === 'original') return 'RAW MIX';
  if (mode === 'removed') return 'REMOVED';
  const muteVoice = document.getElementById('muteVoiceBtn');
  const muteBg = document.getElementById('muteNoiseBtn');
  const vMuted = Boolean(muteVoice && muteVoice.getAttribute('aria-checked') === 'true');
  const bMuted = Boolean(muteBg && muteBg.getAttribute('aria-checked') === 'true');
  if (vMuted && bMuted) return 'MUTED';
  if (bMuted) return 'VOICE SOLO';
  if (vMuted) return 'BG SOLO';
  return 'STEMS MIX';
}

function initStemsSignatureVisualizer() {
  const stage = document.getElementById('vipSignature3DStage');
  if (!stage || stage.dataset.vip3dInit === '1') return;
  stage.dataset.vip3dInit = '1';

  const canvasHost = document.getElementById('vip3dCanvasHost');
  const modeEl = document.getElementById('vip3dModeVal');
  const peakEl = document.getElementById('vip3dPeakVal');
  const statusEl = document.getElementById('vip3dStatusVal');
  const noteEl = document.getElementById('vip3dFeedback');
  const playBtn = document.getElementById('vip3dPlayBtn');
  const rawBtn = document.getElementById('vip3dRawBtn');
  const isoBtn = document.getElementById('vip3dIsoBtn');
  const remBtn = document.getElementById('vip3dRemovedBtn');

  if (!canvasHost) return;

  const prefersReduced = () =>
    Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  let feedbackTimer = null;
  function showFeedback(msg) {
    if (!noteEl) return;
    noteEl.textContent = msg || '';
    noteEl.hidden = !msg;
    if (feedbackTimer) window.clearTimeout(feedbackTimer);
    if (msg) {
      feedbackTimer = window.setTimeout(() => {
        noteEl.hidden = true;
      }, 4500);
    }
  }

  // Wire controls directly to existing Stems transport & compare buttons
  if (playBtn) {
    playBtn.addEventListener('click', () => {
      const realPlay = document.getElementById('playBtn');
      if (!hasLoadedAudio() || !realPlay || realPlay.disabled) {
        showFeedback('Upload an audio or video file below to start playback and 3D visualization.');
        const uploadPanel = document.getElementById('uploadPanel');
        if (uploadPanel) uploadPanel.scrollIntoView({ behavior: prefersReduced() ? 'auto' : 'smooth', block: 'nearest' });
        return;
      }
      showFeedback('');
      realPlay.click();
    });
  }

  if (rawBtn) {
    rawBtn.addEventListener('click', () => {
      const realOrig = document.getElementById('compareOriginalBtn');
      if (!hasLoadedAudio() || !realOrig || realOrig.disabled) {
        showFeedback('Upload and process audio first to audition Raw vs Stems Mix.');
        return;
      }
      showFeedback('');
      realOrig.click();
    });
  }

  if (isoBtn) {
    isoBtn.addEventListener('click', () => {
      const realClean = document.getElementById('compareCleanedBtn');
      if (!hasLoadedAudio()) {
        showFeedback('Upload audio and run Isolate & Enhance to audition the Stems Mix.');
        return;
      }
      if (!hasProcessedAudio() || !realClean || realClean.disabled) {
        showFeedback('Press Isolate & Enhance first to generate separated stems.');
        return;
      }
      showFeedback('');
      realClean.click();
    });
  }

  if (remBtn) {
    remBtn.addEventListener('click', () => {
      const realRem = document.getElementById('compareRemovedBtn');
      if (!hasProcessedAudio() || !realRem || realRem.disabled) {
        showFeedback('Press Isolate & Enhance first to audition Removed background.');
        return;
      }
      showFeedback('');
      realRem.click();
    });
  }

  // Shared real-audio scratch buffers
  let freqBuf = new Uint8Array(512);
  let timeBuf = new Float32Array(1024);
  const barLevels = new Float32Array(BAR_COUNT);
  let smoothedEnergy = 0;
  let lastPeakText = '-∞ dB';
  let lastModeText = '';
  let lastStatusText = '';
  let lastPlaying = null;

  function sampleAudio() {
    const loaded = hasLoadedAudio();
    const processed = hasProcessedAudio();
    const playing = isStemsPlaying();
    const mode = getCompareMode();
    const modeLabel = getModeLabel(mode, processed);

    if (modeEl && modeLabel !== lastModeText) {
      modeEl.textContent = modeLabel;
      lastModeText = modeLabel;
    }

    const statusLabel = !loaded ? 'No file loaded' : playing ? 'Playing' : 'Ready';
    if (statusEl && statusLabel !== lastStatusText) {
      statusEl.textContent = statusLabel;
      lastStatusText = statusLabel;
    }

    if (playBtn && playing !== lastPlaying) {
      playBtn.textContent = playing ? 'Pause' : 'Play';
      playBtn.setAttribute('aria-pressed', playing ? 'true' : 'false');
      lastPlaying = playing;
    }
    if (rawBtn) {
      const isRaw = !processed || mode === 'original';
      rawBtn.setAttribute('aria-pressed', isRaw ? 'true' : 'false');
      rawBtn.classList.toggle('is-active', isRaw);
    }
    if (isoBtn) {
      const isIso = processed && mode === 'processed';
      isoBtn.setAttribute('aria-pressed', isIso ? 'true' : 'false');
      isoBtn.classList.toggle('is-active', isIso);
    }
    if (remBtn) {
      const isRem = processed && mode === 'removed';
      remBtn.setAttribute('aria-pressed', isRem ? 'true' : 'false');
      remBtn.classList.toggle('is-active', isRem);
    }

    let peakLinear = 0;
    let rmsAccum = 0;
    const an = playing ? getAnalyser() : null;

    if (playing && an) {
      if (freqBuf.length !== an.frequencyBinCount) freqBuf = new Uint8Array(an.frequencyBinCount);
      if (timeBuf.length !== an.fftSize) timeBuf = new Float32Array(an.fftSize);
      try {
        an.getByteFrequencyData(freqBuf);
        an.getFloatTimeDomainData(timeBuf);
      } catch { /* safe observational read */ }

      for (let i = 0; i < timeBuf.length; i++) {
        const s = Math.abs(timeBuf[i]);
        if (s > peakLinear) peakLinear = s;
        rmsAccum += s * s;
      }
      const rms = Math.sqrt(rmsAccum / Math.max(1, timeBuf.length));

      const maxBin = Math.min(freqBuf.length - 1, Math.floor(freqBuf.length * 0.65));
      for (let i = 0; i < BAR_COUNT; i++) {
        const norm = i / BAR_COUNT;
        const idx = Math.min(maxBin, Math.floor(Math.pow(norm, 1.35) * maxBin));
        const target = (freqBuf[idx] || 0) / 255;
        barLevels[i] += (target - barLevels[i]) * 0.28;
      }
      smoothedEnergy += (Math.min(1, rms * 3.2) - smoothedEnergy) * 0.22;
    } else {
      for (let i = 0; i < BAR_COUNT; i++) {
        barLevels[i] *= 0.88;
      }
      smoothedEnergy *= 0.9;
    }

    const peakText =
      playing && peakLinear > 1e-6
        ? (20 * Math.log10(peakLinear)).toFixed(1) + ' dB'
        : '-∞ dB';

    if (peakEl && peakText !== lastPeakText) {
      peakEl.textContent = peakText;
      lastPeakText = peakText;
    }

    return { playing, loaded, energy: smoothedEnergy };
  }

  // Deterministic particle ring seeds (crimson & champagne gold)
  const particles = Array.from({ length: PARTICLE_COUNT }, (_, i) => ({
    angle: (i / PARTICLE_COUNT) * Math.PI * 2 + (i % 7) * 0.13,
    radius: 0.35 + ((i * 37) % 100) / 115,
    y: (((i * 53) % 100) / 100 - 0.5) * 0.9,
    speed: 0.12 + ((i * 19) % 100) / 420,
    size: 1.2 + (i % 3) * 0.9,
    gold: i % 3 === 0,
  }));

  const canvas = document.createElement('canvas');
  canvas.className = 'vip-sig-3d__canvas';
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', '3D circular audio-reactive stems visualizer');
  canvasHost.appendChild(canvas);

  let destroyed = false;
  let rafId = 0;
  let threeState = null;
  let ctx2d = null;
  let t = 0;

  function setup2DFallback() {
    if (ctx2d) return;
    ctx2d = canvas.getContext('2d');
  }

  function resize() {
    const rect = canvasHost.getBoundingClientRect();
    const w = Math.max(260, Math.floor(rect.width));
    const h = Math.max(180, Math.floor(rect.height));
    const isMobile = w < 640;
    const dpr = Math.min(window.devicePixelRatio || 1, isMobile ? 1.5 : 2);
    if (threeState) {
      threeState.renderer.setPixelRatio(dpr);
      threeState.renderer.setSize(w, h, false);
      threeState.camera.aspect = w / h;
      threeState.camera.updateProjectionMatrix();
    } else {
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
      canvas.style.width = w + 'px';
      canvas.style.height = h + 'px';
      if (ctx2d) ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
  }

  function render2D(state, reduced) {
    if (!ctx2d) setup2DFallback();
    if (!ctx2d) return;
    const rect = canvasHost.getBoundingClientRect();
    const w = Math.max(260, rect.width);
    const h = Math.max(180, rect.height);
    const cx = w * 0.5;
    const cy = h * 0.53;
    const rx = Math.min(w * 0.36, 220);
    const ry = Math.min(h * 0.25, 72);

    const bg = ctx2d.createRadialGradient(cx, cy, 12, cx, cy, Math.max(w, h) * 0.65);
    bg.addColorStop(0, 'rgba(120, 15, 39, 0.38)');
    bg.addColorStop(0.5, 'rgba(16, 17, 22, 0.96)');
    bg.addColorStop(1, '#08090D');
    ctx2d.fillStyle = bg;
    ctx2d.fillRect(0, 0, w, h);

    for (let i = 0; i < particles.length; i++) {
      const p = particles[i];
      const a = p.angle + (reduced ? 0 : t * p.speed * (1 + state.energy * 1.4));
      const px = cx + Math.cos(a) * rx * (0.7 + p.radius * 0.95);
      const py = cy + Math.sin(a) * ry * 1.4 + p.y * h * 0.32;
      ctx2d.fillStyle = p.gold ? 'rgba(241, 214, 154, 0.55)' : 'rgba(255, 41, 79, 0.55)';
      ctx2d.beginPath();
      ctx2d.arc(px, py, p.size, 0, Math.PI * 2);
      ctx2d.fill();
    }

    ctx2d.strokeStyle = 'rgba(214, 174, 101, 0.32)';
    ctx2d.lineWidth = 1.2;
    ctx2d.beginPath();
    ctx2d.ellipse(cx, cy + 6, rx * 0.55, ry * 0.55, 0, 0, Math.PI * 2);
    ctx2d.stroke();

    const drawList = [];
    for (let i = 0; i < BAR_COUNT; i++) {
      const a = (i / BAR_COUNT) * Math.PI * 2 + (reduced ? 0 : t * 0.14);
      drawList.push({ i, a, z: Math.sin(a) });
    }
    drawList.sort((u, v) => u.z - v.z);

    const drawBars = (frontHalf) => {
      for (const item of drawList) {
        if (frontHalf ? item.z < 0 : item.z >= 0) continue;
        const depth = (item.z + 1) * 0.5;
        const x = cx + Math.cos(item.a) * rx;
        const baseY = cy + Math.sin(item.a) * ry + 14;
        const idleWave = reduced ? 0.08 : 0.07 + 0.04 * Math.sin(t * 1.6 + item.i * 0.25);
        const lvl = state.playing ? Math.max(0.06, barLevels[item.i]) : idleWave;
        const barH = (16 + lvl * (h * 0.42)) * (0.68 + depth * 0.42);
        const barW = Math.max(3, (rx / BAR_COUNT) * 3.1 * (0.72 + depth * 0.38));

        const grad = ctx2d.createLinearGradient(x, baseY, x, baseY - barH);
        grad.addColorStop(0, '#780F27');
        grad.addColorStop(0.65, '#E32645');
        grad.addColorStop(1, '#FF294F');
        ctx2d.fillStyle = grad;
        ctx2d.fillRect(x - barW * 0.5, baseY - barH, barW, barH);

        ctx2d.fillStyle = 'rgba(241, 214, 154, ' + (0.45 + depth * 0.45).toFixed(2) + ')';
        ctx2d.fillRect(x - barW * 0.5, baseY - barH - 2.5, barW, 2.5);
      }
    };

    drawBars(false);

    const rSphere = Math.min(w, h) * 0.16 * (1 + state.energy * 0.18);
    const glow = ctx2d.createRadialGradient(cx, cy - 4, rSphere * 0.1, cx, cy - 4, rSphere * 2.2);
    glow.addColorStop(0, 'rgba(255, 41, 79, ' + (0.52 + state.energy * 0.35).toFixed(2) + ')');
    glow.addColorStop(0.45, 'rgba(227, 38, 69, 0.22)');
    glow.addColorStop(1, 'rgba(8, 9, 13, 0)');
    ctx2d.fillStyle = glow;
    ctx2d.beginPath();
    ctx2d.arc(cx, cy - 4, rSphere * 2.2, 0, Math.PI * 2);
    ctx2d.fill();

    const sphGrad = ctx2d.createRadialGradient(
      cx - rSphere * 0.32, cy - 4 - rSphere * 0.35, rSphere * 0.08,
      cx, cy - 4, rSphere
    );
    sphGrad.addColorStop(0, '#F1D69A');
    sphGrad.addColorStop(0.28, '#FF294F');
    sphGrad.addColorStop(0.7, '#E32645');
    sphGrad.addColorStop(1, '#4A0817');
    ctx2d.fillStyle = sphGrad;
    ctx2d.beginPath();
    ctx2d.arc(cx, cy - 4, rSphere, 0, Math.PI * 2);
    ctx2d.fill();

    drawBars(true);
  }

  function renderThree(state, reduced) {
    const s = threeState;
    const rotSpeed = reduced ? 0 : 0.16 + state.energy * 0.3;
    s.group.rotation.y += rotSpeed * 0.016;
    s.halo.rotation.z = reduced ? 0 : t * 0.22;

    const pulse = 1 + state.energy * 0.22 + (reduced ? 0 : Math.sin(t * 1.8) * 0.02);
    s.sphere.scale.setScalar(pulse);
    s.sphereMat.emissiveIntensity = 0.5 + state.energy * 1.25;
    s.crimsonLight.intensity = 5.5 + state.energy * 6.0;

    for (let i = 0; i < BAR_COUNT; i++) {
      const idle = reduced ? 0.18 : 0.18 + 0.06 * Math.sin(t * 1.8 + i * 0.25);
      const h = state.playing ? Math.max(0.16, 0.2 + barLevels[i] * 2.1) : idle;
      const bar = s.bars[i];
      bar.scale.y = h;
      bar.position.y = -0.75 + h * 0.5;
      s.tips[i].position.y = -0.75 + h + 0.04;
    }

    if (!reduced) {
      s.points.rotation.y = t * 0.07;
      s.points.rotation.x = Math.sin(t * 0.25) * 0.06;
    }

    s.renderer.render(s.scene, s.camera);
  }

  function initThreeOn(THREE, targetCanvas) {
    if (destroyed || threeState) return;
    let renderer;
    try {
      renderer = new THREE.WebGLRenderer({
        canvas: targetCanvas,
        antialias: true,
        alpha: true,
        powerPreference: 'high-performance',
      });
    } catch {
      canvasHost.innerHTML = '';
      canvasHost.appendChild(canvas);
      setup2DFallback();
      resize();
      return;
    }

    const scene = new THREE.Scene();
    const rect = canvasHost.getBoundingClientRect();
    const w = Math.max(260, rect.width || 640);
    const h = Math.max(180, rect.height || 260);
    const camera = new THREE.PerspectiveCamera(42, w / h, 0.1, 100);
    camera.position.set(0, 2.35, 6.2);
    camera.lookAt(0, 0.1, 0);

    scene.add(new THREE.AmbientLight(0x2a1820, 1.5));
    const crimsonLight = new THREE.PointLight(0xff294f, 6.5, 18);
    crimsonLight.position.set(0, 1.6, 2.5);
    scene.add(crimsonLight);

    const goldLight = new THREE.PointLight(0xf1d69a, 3.8, 16);
    goldLight.position.set(-4, 3.5, 3);
    scene.add(goldLight);

    const rimLight = new THREE.PointLight(0xe32645, 3.2, 16);
    rimLight.position.set(4.5, -1.5, -2.5);
    scene.add(rimLight);

    const group = new THREE.Group();
    scene.add(group);

    const sphereGeo = new THREE.SphereGeometry(0.86, 40, 40);
    const sphereMat = new THREE.MeshStandardMaterial({
      color: 0x780f27,
      emissive: 0xe32645,
      emissiveIntensity: 0.55,
      metalness: 0.72,
      roughness: 0.22,
    });
    const sphere = new THREE.Mesh(sphereGeo, sphereMat);
    group.add(sphere);

    const haloGeo = new THREE.TorusGeometry(1.18, 0.018, 16, 96);
    const haloMat = new THREE.MeshStandardMaterial({
      color: 0xd6ae65,
      emissive: 0xd6ae65,
      emissiveIntensity: 0.35,
      metalness: 0.9,
      roughness: 0.2,
    });
    const halo = new THREE.Mesh(haloGeo, haloMat);
    halo.rotation.x = Math.PI * 0.48;
    group.add(halo);

    const barGeo = new THREE.BoxGeometry(0.11, 1.0, 0.14);
    const tipGeo = new THREE.BoxGeometry(0.115, 0.06, 0.145);
    const barMat = new THREE.MeshStandardMaterial({
      color: 0xe32645,
      emissive: 0x780f27,
      emissiveIntensity: 0.45,
      metalness: 0.78,
      roughness: 0.24,
    });
    const tipMat = new THREE.MeshStandardMaterial({
      color: 0xf1d69a,
      emissive: 0xd6ae65,
      emissiveIntensity: 0.3,
      metalness: 0.92,
      roughness: 0.18,
    });

    const bars = [];
    const tips = [];
    const ringRx = 2.45;
    const ringRz = 1.95;
    for (let i = 0; i < BAR_COUNT; i++) {
      const angle = (i / BAR_COUNT) * Math.PI * 2;
      const x = Math.cos(angle) * ringRx;
      const z = Math.sin(angle) * ringRz;
      const bar = new THREE.Mesh(barGeo, barMat);
      bar.position.set(x, -0.35, z);
      bar.lookAt(0, -0.35, 0);
      group.add(bar);
      bars.push(bar);

      const tip = new THREE.Mesh(tipGeo, tipMat);
      tip.position.set(x, 0.15, z);
      tip.lookAt(0, 0.15, 0);
      group.add(tip);
      tips.push(tip);
    }

    const pPos = new Float32Array(PARTICLE_COUNT * 3);
    for (let i = 0; i < PARTICLE_COUNT; i++) {
      const p = particles[i];
      pPos[i * 3] = Math.cos(p.angle) * p.radius * 4.2;
      pPos[i * 3 + 1] = p.y * 2.2;
      pPos[i * 3 + 2] = Math.sin(p.angle) * p.radius * 3.4;
    }
    const pGeo = new THREE.BufferGeometry();
    pGeo.setAttribute('position', new THREE.BufferAttribute(pPos, 3));
    const pMat = new THREE.PointsMaterial({
      color: 0xff294f,
      size: 0.065,
      transparent: true,
      opacity: 0.78,
    });
    const points = new THREE.Points(pGeo, pMat);
    scene.add(points);

    threeState = {
      renderer, scene, camera, group, sphere, sphereMat, halo,
      bars, tips, barMat, tipMat, points, pGeo, pMat, crimsonLight,
      geometries: [sphereGeo, haloGeo, barGeo, tipGeo, pGeo],
      materials: [sphereMat, haloMat, barMat, tipMat, pMat],
    };
    resize();
  }

  function tick() {
    if (destroyed) return;
    rafId = window.requestAnimationFrame(tick);
    if (document.hidden) return;
    const reduced = prefersReduced();
    t += reduced ? 0 : 0.016;
    const state = sampleAudio();
    if (threeState) renderThree(state, reduced);
    else render2D(state, reduced);
  }

  // Instant 2D first paint, then upgrade to vendored Three.js WebGL if available
  setup2DFallback();
  resize();

  import('/lib/three.module.min.js')
    .then((THREE) => {
      if (!THREE || destroyed) return;
      const glCanvas = document.createElement('canvas');
      glCanvas.className = 'vip-sig-3d__canvas';
      glCanvas.setAttribute('role', 'img');
      glCanvas.setAttribute('aria-label', '3D circular audio-reactive stems visualizer');
      try {
        const testGl = glCanvas.getContext('webgl2') || glCanvas.getContext('webgl');
        if (!testGl) return;
        canvasHost.innerHTML = '';
        canvasHost.appendChild(glCanvas);
        ctx2d = null;
        initThreeOn(THREE, glCanvas);
      } catch {
        canvasHost.innerHTML = '';
        canvasHost.appendChild(canvas);
        setup2DFallback();
      }
    })
    .catch(() => { /* keep 2D fallback */ });

  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : null;
  if (ro) ro.observe(canvasHost);
  window.addEventListener('resize', resize, { passive: true });

  const cleanup = () => {
    destroyed = true;
    if (rafId) window.cancelAnimationFrame(rafId);
    if (ro) ro.disconnect();
    window.removeEventListener('resize', resize);
    if (threeState) {
      for (const g of threeState.geometries) {
        try { g.dispose(); } catch { /* ignore */ }
      }
      for (const m of threeState.materials) {
        try { m.dispose(); } catch { /* ignore */ }
      }
      try { threeState.renderer.dispose(); } catch { /* ignore */ }
      threeState = null;
    }
  };
  window.addEventListener('pagehide', cleanup, { once: true });
  window.addEventListener('beforeunload', cleanup, { once: true });

  tick();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initStemsSignatureVisualizer, { once: true });
} else {
  initStemsSignatureVisualizer();
}
