/*
 * HarmonicTracker.js — causal pitch-continuity harmonic tracker (classic
 * worker script, like DeepFilterNet.js; installs scope.VipHarmonicTracker).
 *
 * Clean-room implementation from published methods only:
 *  - YIN difference function + cumulative-mean-normalised difference (CMNDF)
 *    and parabolic refinement: A. de Cheveigné & H. Kawahara, "YIN, a
 *    fundamental frequency estimator for speech and music", JASA 111(4),
 *    2002.
 *  - Pitch-state HMM with a voiced/unvoiced state and transition costs that
 *    grow with the pitch jump, decoded online: M. Mauch & S. Dixon, "pYIN: a
 *    fundamental frequency estimator using probabilistic threshold
 *    distributions", ICASSP 2014. Here only the forward (filtering) pass is
 *    run, so the decision for frame t uses frames <= t (0 lookahead).
 *  - Harmonic comb weighting of STFT bins at k*F0 for speech enhancement:
 *    e.g. Y. Ephraim/D. Malah lineage of masks with harmonic priors; comb
 *    filtering of voiced speech (J. Lim, A. Oppenheim, L. Braida, "Evaluation
 *    of an adaptive comb filtering method for enhancing speech degraded by
 *    white noise addition", IEEE TASSP 26(4), 1978); harmonic regeneration
 *    (C. Plapous, C. Marro, P. Scalart, "Improved signal-to-noise ratio
 *    estimation for speech enhancement", IEEE TASLP 14(6), 2006).
 * No code, weights or checkpoints from any other harmonic-tracking project
 * were consulted.
 *
 * Contract (per STFT frame, applied on top of an existing mask):
 *   m_k  = |Y_k| / |X_k|          incoming mask (X input, Y enhanced)
 *   c    in [0,1]                 voicing confidence (0 => exact identity)
 *   w_k  in [0,1]                 comb weight, 1 on harmonics, ->0 between
 *   attenuation:  m'_k = m_k * 10^(-c (1 - w_k) A / 20)        A <= 6 dB
 *   protection:   m'_k = max(m'_k, c w_k F)   only where m_k < 1
 *   bounds:       m_k * 10^(-A/20) <= |Y'_k|/|X_k| <= max(m_k, 1)
 * so the stage can never cut more than A dB below the incoming mask, never
 * lifts a bin above the input, and never touches a bin when c = 0.
 * Gain guard: c is forced to 0 for frames whose input is near-silent or
 * clipped, and for unvoiced / low-confidence frames.
 * Real-time: every buffer is allocated in create(); processFrame() allocates
 * nothing.
 */
(function installHarmonicTracker(scope) {
  const DEFAULTS = Object.freeze({
    sampleRate: 48000,
    fftSize: 960,
    hop: 480,
    decim: 3,            // pitch analysis at 16 kHz
    fMin: 60,
    fMax: 400,
    gridStep: 0.5,       // semitones per pitch state
    winSec: 0.04,        // YIN integration window (>= 2 periods of fMin)
    unvoicedCost: 0.25,  // CMNDF level above which "unvoiced" wins (YIN uses 0.1 on clean)
    jumpCost: 0.02,      // cost per semitone of pitch jump per frame
    maxJump: 6,          // semitones per frame (larger only via unvoiced)
    vuCost: 0.1,         // voiced<->unvoiced switch cost
    subCost: 0.3,        // penalty for a state whose half period is as periodic
    subMargin: 0.1,
    confRef: 0.5,        // c = clamp((confRef - d'(tau*)) / confRef)
    minConf: 0.2,        // below this, no action
    holdFrames: 6,       // hold F0 through masked gaps (60 ms at 10 ms hop)
    holdDecay: 0.7,      // confidence decay per held frame
    // Max inter-harmonic cut relative to the incoming mask. Hard cap 6 dB.
    // Default 0 (cut disabled) after the corpus A/B in PR notes: at the DFN3
    // 50 Hz bin spacing the 6 dB cut cost 1-19 dB SI-SDR on clean speech.
    attenDb: 0,
    protectDb: -12,      // harmonic floor relative to input (null/-Infinity = off)
    maxHarmHz: 4000,     // comb only below this
    sigma0Hz: 25,        // comb half-width at h=1 (half a 50 Hz bin)
    sigmaRel: 0.012,     // extra width per harmonic: h * f0 * sigmaRel
    silenceDb: -60,      // frame RMS below this -> no action
    clipLevel: 0.999,    // |x| >= this counts as clipped
    clipFrac: 0.002,     // clipped-sample fraction that disables the frame
  });
  const LN10_20 = Math.LN10 / 20;

  function create(options = {}) {
    const o = { ...DEFAULTS, ...options };
    if (!(o.attenDb >= 0 && o.attenDb <= 6)) throw new Error('[HarmonicTracker] attenDb must be within [0, 6]');
    const fsP = o.sampleRate / o.decim;
    const W = Math.round(o.winSec * fsP);
    const tauMin = Math.max(2, Math.floor(fsP / o.fMax) - 1);
    const tauMax = Math.ceil(fsP / o.fMin) + 1;
    const histLen = W + tauMax + 1;
    const ring = new Float64Array(histLen); // decimated history, oldest first (shifted per hop)
    const d = new Float64Array(tauMax + 2);
    const dn = new Float64Array(tauMax + 2);
    // Anti-alias FIR for decimation: windowed sinc, cutoff 0.9 * fsP/2.
    const TAPS = 31;
    const fir = new Float64Array(TAPS);
    { const fc = (0.9 * fsP / 2) / o.sampleRate; let s = 0;
      for (let i = 0; i < TAPS; i++) { const n = i - (TAPS - 1) / 2; const sinc = n === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * n) / (Math.PI * n);
        fir[i] = sinc * (0.54 - 0.46 * Math.cos(2 * Math.PI * i / (TAPS - 1))); s += fir[i]; }
      for (let i = 0; i < TAPS; i++) fir[i] /= s; }
    const raw = new Float64Array(TAPS + o.hop); // full-rate tail for FIR state
    const newDec = Math.floor(o.hop / o.decim);
    // Pitch grid (log-spaced) and state arrays.
    const nGrid = Math.floor(12 * Math.log2(o.fMax / o.fMin) / o.gridStep) + 1;
    const gridF = new Float64Array(nGrid);
    const gridTau = new Float64Array(nGrid);
    for (let j = 0; j < nGrid; j++) { gridF[j] = o.fMin * Math.pow(2, (j * o.gridStep) / 12); gridTau[j] = fsP / gridF[j]; }
    const band = Math.round(o.maxJump / o.gridStep);
    const acc = new Float64Array(nGrid + 1); // last = unvoiced
    const nxt = new Float64Array(nGrid + 1);
    const bins = o.fftSize / 2 + 1;
    const binHz = o.sampleRate / o.fftSize;
    const comb = new Float64Array(bins);
    const protectLin = Number.isFinite(o.protectDb) ? Math.exp(o.protectDb * LN10_20) : 0;
    const state = { f0: 0, conf: 0, voiced: false, held: 0, lastF0: 0, lastConf: 0, frames: 0, guard: 'none' };

    function reset() {
      ring.fill(0); raw.fill(0); acc.fill(0); acc[nGrid] = 0;
      for (let j = 0; j < nGrid; j++) acc[j] = o.vuCost;
      Object.assign(state, { f0: 0, conf: 0, voiced: false, held: 0, lastF0: 0, lastConf: 0, frames: 0, guard: 'none' });
    }
    reset();

    /** Push one hop of full-rate input; returns guard reason or null. */
    function pushHop(x, off) {
      let ss = 0; let clipped = 0;
      // shift raw tail, append
      raw.copyWithin(0, o.hop);
      for (let i = 0; i < o.hop; i++) {
        const v = x[off + i] || 0;
        raw[TAPS + i] = v; ss += v * v;
        if (Math.abs(v) >= o.clipLevel) clipped++;
      }
      ring.copyWithin(0, newDec);
      const base = histLen - newDec;
      for (let n = 0; n < newDec; n++) {
        const end = TAPS + n * o.decim + o.decim - 1; // newest sample used (causal)
        let s = 0;
        for (let k = 0; k < TAPS; k++) s += fir[k] * raw[end - k];
        ring[base + n] = s;
      }
      const rmsDb = 10 * Math.log10(ss / o.hop + 1e-20);
      if (rmsDb < o.silenceDb) return 'silent';
      if (clipped / o.hop >= o.clipFrac) return 'clipped';
      return null;
    }

    /** YIN CMNDF over the newest W samples (with tauMax look-back). */
    function cmndf() {
      const start = histLen - W - tauMax - 1;
      // d(tau) = sum_j (x_j - x_{j+tau})^2, frame anchored at the oldest end
      // so every sample used is in the past.
      for (let tau = 1; tau <= tauMax; tau++) {
        let s = 0;
        for (let j = 0; j < W; j++) { const a = ring[start + j] - ring[start + j + tau]; s += a * a; }
        d[tau] = s;
      }
      dn[0] = 1; let run = 0;
      for (let tau = 1; tau <= tauMax; tau++) { run += d[tau]; dn[tau] = run > 0 ? (d[tau] * tau) / run : 1; }
    }
    function dnAt(tau) {
      const i = Math.floor(tau); const f = tau - i;
      if (i < 1) return 1; if (i >= tauMax) return dn[tauMax];
      return dn[i] * (1 - f) + dn[i + 1] * f;
    }
    let refTau = 0; let refVal = 1; // refine() outputs (no allocation)
    /** Parabolic refinement around the integer minimum nearest tau. */
    function refine(tau) {
      let i = Math.round(tau);
      for (let step = 0; step < 3; step++) {
        if (i > tauMin && dn[i - 1] < dn[i]) i--; else if (i < tauMax - 1 && dn[i + 1] < dn[i]) i++; else break;
      }
      if (i <= 1 || i >= tauMax) { refTau = i; refVal = dn[Math.min(Math.max(i, 1), tauMax)]; return; }
      const a = dn[i - 1]; const b = dn[i]; const c = dn[i + 1];
      const den = a - 2 * b + c;
      const shift = den > 1e-12 ? Math.max(-0.5, Math.min(0.5, 0.5 * (a - c) / den)) : 0;
      refTau = i + shift; refVal = b - 0.25 * (a - c) * shift;
    }

    /** Online Viterbi forward step (pYIN-style, 0 lookahead). */
    function track(guard) {
      cmndf();
      for (let j = 0; j <= nGrid; j++) nxt[j] = Infinity;
      for (let j = 0; j < nGrid; j++) {
        let best = acc[nGrid] + o.vuCost; // from unvoiced
        const lo = Math.max(0, j - band); const hi = Math.min(nGrid - 1, j + band);
        for (let i = lo; i <= hi; i++) { const c = acc[i] + o.jumpCost * Math.abs(i - j) * o.gridStep; if (c < best) best = c; }
        // Sub-harmonic guard (YIN step 4 in spirit: prefer the smallest
        // period with strong periodicity): if 1/2 or 1/3 of this period is
        // about as periodic, this state is a sub-harmonic error.
        let obs = guard ? o.unvoicedCost + 1 : dnAt(gridTau[j]);
        if (!guard) {
          for (let q = 2; q <= 3; q++) {
            const tq = gridTau[j] / q;
            if (tq >= tauMin && dnAt(tq) < obs + o.subMargin) { obs += o.subCost; break; }
          }
        }
        nxt[j] = best + obs;
      }
      let bestV = Infinity;
      for (let i = 0; i < nGrid; i++) if (acc[i] < bestV) bestV = acc[i];
      nxt[nGrid] = Math.min(acc[nGrid], bestV + o.vuCost) + o.unvoicedCost;
      let mn = Infinity; let arg = nGrid;
      for (let j = 0; j <= nGrid; j++) if (nxt[j] < mn) { mn = nxt[j]; arg = j; }
      for (let j = 0; j <= nGrid; j++) acc[j] = nxt[j] - mn; // keep bounded
      state.frames++;
      if (arg < nGrid && !guard) {
        refine(gridTau[arg]);
        const f0 = fsP / refTau;
        const conf = Math.max(0, Math.min(1, (o.confRef - refVal) / o.confRef));
        state.voiced = true; state.f0 = f0; state.conf = conf; state.held = 0;
        state.lastF0 = f0; state.lastConf = conf;
      } else if (!guard && state.lastF0 > 0 && state.held < o.holdFrames) {
        state.held++;
        state.voiced = true; state.f0 = state.lastF0;
        state.conf = state.lastConf * Math.pow(o.holdDecay, state.held);
      } else {
        state.voiced = false; state.f0 = 0; state.conf = 0;
        if (guard) { state.held = o.holdFrames; }
      }
      return state;
    }

    /** Comb weights for f0 into comb[]; returns number of bins in range. */
    function buildComb(f0) {
      const kMax = Math.min(bins - 1, Math.floor(o.maxHarmHz / binHz));
      for (let k = 0; k <= kMax; k++) {
        const fk = k * binHz;
        const h = Math.max(1, Math.round(fk / f0));
        const delta = fk - h * f0;
        const sig = o.sigma0Hz + o.sigmaRel * h * f0;
        comb[k] = fk < 0.5 * f0 ? 0 : Math.exp(-0.5 * (delta * delta) / (sig * sig));
      }
      return kMax;
    }

    /**
     * Process one frame in place. x = hop of new input samples at offset off
     * (the samples ending this frame's analysis window), X input spectrum,
     * Y enhanced spectrum (modified in place). opts.forceConf / opts.forceF0
     * exist for tests (to prove bounds hold even when the tracker is wrong).
     */
    function processFrame(x, off, xR, xI, yR, yI, force) {
      const guard = pushHop(x, off);
      state.guard = guard || 'none';
      track(guard);
      let c = state.conf; let f0 = state.f0;
      if (force) { if (force.conf !== undefined) c = force.conf; if (force.f0 !== undefined) f0 = force.f0; }
      if (guard || !(f0 > 0) || !(c >= o.minConf)) return 0;
      c = Math.min(1, c);
      const kMax = buildComb(f0);
      const minRatio = Math.exp(-o.attenDb * LN10_20);
      for (let k = 1; k <= kMax; k++) {
        const w = comb[k];
        const xm = Math.hypot(xR[k], xI[k]);
        if (!(xm > 1e-12)) continue;
        const ym = Math.hypot(yR[k], yI[k]);
        const m = ym / xm;
        let target = m * Math.exp(-c * (1 - w) * o.attenDb * LN10_20);
        if (m < 1 && protectLin > 0) { const fl = c * w * protectLin; if (fl > target) target = Math.min(fl, 1); }
        if (target <= m) {
          const g = ym > 0 ? target / m : 1; yR[k] *= g; yI[k] *= g; // pure attenuation
        } else {
          // lift toward the input: Y' = (1-b) Y + b X, b = (t - m)/(1 - m);
          // triangle inequality keeps |Y'| <= t |X| <= |X|.
          const b = (target - m) / (1 - m);
          let nr = (1 - b) * yR[k] + b * xR[k]; let ni = (1 - b) * yI[k] + b * xI[k];
          const nm = Math.hypot(nr, ni);
          const lo = minRatio * ym;
          if (nm < lo) { if (nm > 0) { nr *= lo / nm; ni *= lo / nm; } else { nr = yR[k]; ni = yI[k]; } }
          yR[k] = nr; yI[k] = ni;
        }
      }
      return c;
    }

    return { processFrame, pushHop, track, reset, state, options: Object.freeze(o), _comb: comb, _nGrid: nGrid };
  }

  scope.VipHarmonicTracker = Object.freeze({ create, DEFAULTS });
})(typeof self !== 'undefined' ? self : globalThis);
