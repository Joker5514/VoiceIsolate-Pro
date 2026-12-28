/**
 * Engineer Mode — Studio Console layout shell
 * Reparents existing DOM nodes (IDs preserved) into a 3-column rack.
 * Injects DSP Integrity + Output Safety status cards (cosmetic + metrics readback).
 */
'use strict';

import { mountDesktopUpdateBanner } from '/src/presentation/DesktopUpdateBanner.js';
import { classifySpeakerEvidence } from '/src/core/SpeakerUncertainty.js';

(function installEngineerConsole() {
  if (typeof document === 'undefined') return;
  if (document.documentElement.dataset.engConsole === '1') return;

  const isMobileShell = () => {
    try {
      const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
      if (/Android|iPhone|iPad|Mobile|Capacitor/i.test(ua)) return true;
      if (typeof navigator !== 'undefined' && navigator.deviceMemory > 0 && navigator.deviceMemory <= 4) {
        return true;
      }
      if (typeof window !== 'undefined' && window.Capacitor?.isNativePlatform?.()) return true;
    } catch { /* ignore */ }
    return false;
  };

  const ready = () => {
    try {
      document.body.classList.add('eng-console', 'ec-auto-analysis');
      document.documentElement.dataset.engConsole = '1';
      // Engineer Mode is a complete shared rack on web, Android, and desktop.
      // Simple view is an explicit user preference, never a device-memory or
      // platform heuristic that silently hides controls.
      try {
        if (localStorage.getItem('vip-engineer-view') === 'simple') {
          document.body.classList.add('ec-simple');
        }
      } catch { /* preference is optional */ }
      buildLayout();
      injectIntegrityCards();
      injectSummaryCards();
      wireViewToggle();
      wireFocusExplain();
      mountDesktopUpdateBanner();
      installPrecisionStudioShell();
      installWorkstation();
      installPanelResize();
      installWorkspaceBlocks();
      installNeuralChrome();
      installCompactHeader();
      pinEngineerDock();
      installExplainBullets();
      trackHeaderHeight();
      bindCollapsibleSections();
      // Deep links: #stems and #section-* must land on the section after the
      // shell reparents nodes (native anchor scroll happens before layout,
      // landing mid-page/black and then resetting). Reveal + scroll here.
      const revealHash = () => {
        const map = { '#stems': '#section-separation', '#engineer': '#section-processing' };
        const sel = map[location.hash] || (/^#section-[a-z-]+$/.test(location.hash) ? location.hash : null);
        if (sel) revealTarget(sel);
      };
      revealHash();
      window.addEventListener('hashchange', revealHash);
      // Defer ticker + summary so reparent paints before any interval work.
      const schedule = globalThis.requestIdleCallback
        ? (cb) => requestIdleCallback(cb, { timeout: 2500 })
        : (cb) => setTimeout(cb, 400);
      schedule(() => {
        startIntegrityTicker();
        try { refreshSummaryFromApp(); } catch { /* cosmetic */ }
      });
    } catch (err) {
      console.warn('[VIP][engineer-console] layout install failed', err);
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      // Two frames after DOM so first paint / boot splash can show before reparent.
      requestAnimationFrame(() => requestAnimationFrame(ready));
    }, { once: true });
  } else {
    // Defer after app.js modules attach — never run layout sync on the same turn as import.
    requestAnimationFrame(() => {
      setTimeout(ready, isMobileShell() ? 80 : 0);
    });
  }

  function buildLayout() {
    const main = document.querySelector('main.main-grid');
    if (!main || main.classList.contains('ec-grid')) return;

    const left = main.querySelector('.col-left');
    const right = main.querySelector('.col-right');
    if (!left || !right) return;

    main.classList.add('ec-grid');

    const colSession = el('div', 'ec-col ec-col-session');
    const colStage = el('div', 'ec-col ec-col-stage');
    const colRack = el('div', 'ec-col ec-col-rack');

    // Session column: upload, library, processing, save
    move(left, [
      '#section-upload',
      '#section-processing',
      '.save-row',
    ], colSession);

    // Stage column: transport, viz, video, analysis, target speaker
    move(right, [
      '.transport-card',
      '#vizCard',
      '#videoCard',
    ], colStage);
    // analysis + target from left into stage
    move(left, [
      '#section-analysis',
      '#section-target-speaker',
    ], colStage);

    // Rack column: presets + all slider sections + process actions
    move(left, [
      '#section-presets',
    ], colRack);

    // Any remaining left children
    while (left.firstChild) colSession.appendChild(left.firstChild);
    while (right.firstChild) colStage.appendChild(right.firstChild);

    left.remove();
    right.remove();

    // Sticky rack nav
    const nav = el('nav', 'ec-rack-nav');
    nav.setAttribute('aria-label', 'Control modules');
    const links = [
      ['#section-presets', 'Presets'],
      ['#section-gate', 'Gate / NR'],
      ['#section-eq', 'EQ'],
      ['#section-dynamics', 'Dynamics'],
      ['#section-spectral', 'Spectral'],
      ['#section-advanced', 'Advanced'],
      ['#section-output', 'Output'],
      ['#section-separation', 'Isolation'],
    ];
    for (const [href, label] of links) {
      const a = document.createElement('a');
      a.href = href;
      a.textContent = label;
      a.addEventListener('click', (e) => {
        const t = document.querySelector(href);
        if (t) {
          e.preventDefault();
          if (t instanceof HTMLDetailsElement) t.open = true;
          t.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      });
      nav.appendChild(a);
    }
    colRack.insertBefore(nav, colRack.firstChild);
    syncRackNavScrollPadding(nav);

    // Relabel module subtitles (visual only)
    annotateSummary('#section-gate', 'Input & pre-cleaning');
    annotateSummary('#section-eq', 'Tone & presence');
    annotateSummary('#section-dynamics', 'Dynamics & loudness');
    annotateSummary('#section-spectral', 'Spectral tools');
    annotateSummary('#section-advanced', 'Room & stereo');
    annotateSummary('#section-output', 'Master bus');
    annotateSummary('#section-separation', 'Isolation depth');
    annotateSummary('#tab-extreme-group', 'Whisper / forensic');

    // Slider groups stay open by default (full-size boxes, sliders
    // reachable without opening each group); only the whisper-hunter
    // tool panel stays collapsed.
    collapseUnlessOpen([
      '#section-whisper-hunter',
    ]);
    main.append(colSession, colStage, colRack);

    // Target speaker section collapsed by default (after reparent + any restore hooks).
    const collapseTarget = () => {
      const ts = document.getElementById('section-target-speaker');
      if (ts instanceof HTMLDetailsElement) ts.open = false;
    };
    collapseTarget();
    setTimeout(collapseTarget, 0);
    setTimeout(collapseTarget, 400);

    // Header version polish
    const hdrVer = document.querySelector('.hdr-left .hdr-title[style*="font-size:11px"]');
    if (hdrVer) {
      hdrVer.textContent = 'Neural Vocal DSP Console';
      hdrVer.classList.add('nc-micro');
    }
    const badge = document.querySelector('.hdr-badge');
    if (badge && !document.getElementById('ecModeBadge')) {
      const mode = el('span', 'ec-mode-badge');
      mode.id = 'ecModeBadge';
      mode.dataset.mode = 'offline';
      mode.textContent = 'Studio';
      badge.insertAdjacentElement('afterend', mode);
    }

    // Title
    try {
      document.title = 'VoiceIsolate Pro – Engineer Mode Console';
    } catch { /* ignore */ }
  }

  function annotateSummary(sel, sub) {
    const d = document.querySelector(sel);
    if (!d) return;
    const sum = d.querySelector(':scope > summary');
    if (!sum || sum.querySelector('.module-sub')) return;
    const s = el('span', 'module-sub', sub);
    sum.appendChild(s);
  }

  function bindCollapsibleSections() {
    const wire = () => {
      const app = typeof window !== 'undefined' ? window._vipApp : null;
      if (!app || typeof app._initCollapsibleSections !== 'function') return false;
      app._initCollapsibleSections();
      return true;
    };
    if (wire()) return;
    let tries = 0;
    const poll = setInterval(() => {
      tries += 1;
      if (wire() || tries > 40) clearInterval(poll);
    }, 50);
  }

  function collapseUnlessOpen(sels) {
    for (const s of sels) {
      const d = document.querySelector(s);
      if (d instanceof HTMLDetailsElement) d.open = false;
    }
  }

  function move(fromRoot, selectors, dest) {
    for (const sel of selectors) {
      const node = fromRoot.querySelector(sel) || document.querySelector(sel);
      if (node && node.parentElement) dest.appendChild(node);
    }
  }

  function injectIntegrityCards() {
    if (document.getElementById('ecIntegrityCard')) return;
    const session = document.querySelector('.ec-col-session') || document.querySelector('.main-grid');
    if (!session) return;

    const integrity = document.createElement('details');
    integrity.className = 'card ec-integrity-card vip-section';
    integrity.id = 'ecIntegrityCard';
    integrity.open = true;
    integrity.innerHTML = `
      <summary class="vip-section-summary ec-integrity-head">
        <span class="ec-integrity-title">DSP Integrity</span>
        <span class="ec-status-pill" id="ecIntegrityOverall" data-state="ok">Click-safe</span>
      </summary>
      <div class="vip-section-body">
      <div class="ec-pill-row" role="status" aria-label="DSP integrity status">
        <span class="ec-status-pill" id="ecPhasePill" data-state="ok" title="Single-pass STFT/iSTFT">Phase OK</span>
        <span class="ec-status-pill" id="ecSmoothPill" data-state="ok" title="AudioParam ramps / anti-click">Smoothed</span>
        <span class="ec-status-pill" id="ecColaPill" data-state="ok" title="COLA-safe hop geometry">COLA</span>
        <span class="ec-status-pill" id="ecStftPill" data-state="ok" title="Fused spectral single STFT">1× STFT</span>
      </div>
      </div>`;

    const safety = document.createElement('details');
    safety.className = 'card ec-output-safety vip-section';
    safety.id = 'ecOutputSafety';
    safety.open = true;
    safety.innerHTML = `
      <summary class="vip-section-summary ec-safety-head">
        <span class="ec-safety-title">Output Safety</span>
        <span class="ec-status-pill" id="ecSafetyPill" data-state="ok">Clean</span>
      </summary>
      <div class="vip-section-body">
      <div class="ec-meter-row">
        <div class="ec-meter"><span class="ec-meter-lbl">Peak</span><span class="ec-meter-val" id="ecPeakVal" title="Sample peak copied from the header meter.">—</span></div>
        <div class="ec-meter"><span class="ec-meter-lbl">Sample peak</span><span class="ec-meter-val" id="ecTpVal" title="Sample peak in dBFS. This is not an ITU true-peak reading.">— dBFS</span></div>
        <div class="ec-meter"><span class="ec-meter-lbl">Limiter</span><span class="ec-meter-val" id="ecCeilVal" title="Limiter Threshold control, in dBFS. It is a setting, not a measured true-peak.">—</span></div>
      </div>
      <p class="hint" style="margin:8px 0 0;font-size:0.7rem;opacity:0.75">
        Sample peak is the header meter in dBFS. Limiter is the Limiter Threshold setting. Neither number is an ITU true-peak.
      </p>
      </div>`;

    const processing = document.getElementById('section-processing');
    if (processing?.parentElement) {
      processing.parentElement.insertBefore(integrity, processing);
      processing.parentElement.insertBefore(safety, processing.nextSibling);
    } else {
      session.prepend(integrity, safety);
    }
  }

  function injectSummaryCards() {
    if (document.getElementById('ecSummaryGrid')) return;
    const stage = document.querySelector('.ec-col-stage');
    const viz = document.getElementById('vizCard');
    if (!stage || !viz) return;

    const grid = el('div', 'ec-summary-grid');
    grid.id = 'ecSummaryGrid';

    const analysis = document.createElement('details');
    analysis.className = 'card ec-summary-card vip-section';
    analysis.id = 'section-ec-analysis';
    analysis.open = true;
    analysis.innerHTML = `
      <summary class="vip-section-summary">Analysis Summary</summary>
      <div class="vip-section-body">
      <div class="ec-summary-body" id="ecAnalysisSummary">
        Runs automatically after Process. SNR, voice %, and findings appear here.
      </div>
      <p class="ec-metric-gloss" id="ecMetricGloss">Import a file. Duration, sample rate, and channels come from the decode. Voice, noise, SNR, peak, and level come from Process.</p>
      </div>`;

    const diar = document.createElement('details');
    diar.className = 'card ec-summary-card vip-section';
    diar.id = 'section-ec-diar';
    diar.open = true;
    diar.innerHTML = `
      <summary class="vip-section-summary">Diarization · Voice Matrix</summary>
      <div class="vip-section-body">
      <div class="ec-summary-body" id="ecDiarSummary">
        Speakers are found and labeled automatically during Process.
      </div>
      <div class="ec-voice-matrix" id="ecVoiceMatrix" role="group" aria-label="Detected speakers"></div>
      </div>`;

    grid.append(analysis, diar);
    viz.insertAdjacentElement('afterend', grid);
  }

  function wireFocusExplain() {
    const panel = document.getElementById('targetSpeakerPanel');
    if (!panel || panel.dataset.ecExplain === '1') return;
    panel.dataset.ecExplain = '1';

    const explain = document.createElement('details');
    explain.className = 'ec-focus-explain';
    explain.id = 'ecFocusExplain';
    // Collapsed by default
    const sum = document.createElement('summary');
    sum.textContent = "What does “Focus on one voice” do?";
    const body = el('div', 'ec-focus-explain-body');
    body.innerHTML = `
      <p>Enrollment builds a <strong>local mel-band voiceprint</strong> from a short region of clear speech.
      Isolate applies a <strong>smoothed per-sample gain curve</strong> (≈15&nbsp;ms ramps) so non-matching talkers
      are attenuated without hard cuts or zipper noise.</p>
      <p>When diarization segments exist, the matching cluster is fused into the curve.
      This does <strong>not</strong> re-run ML separation or open a second STFT — it post-processes the clean stem only.</p>
      <p>Mute/solo on speaker cards use Web Audio <code>linearRampToValueAtTime</code> (~12&nbsp;ms) for click-free automation.</p>`;
    explain.append(sum, body);

    // Prefer insert before enrollment form content
    if (panel.firstChild) panel.insertBefore(explain, panel.firstChild);
    else panel.appendChild(explain);

    // Steps collapsed: show toggle
    const lead = panel.querySelector('.vip-ts-lead');
    if (lead && !panel.querySelector('.ec-show-steps-btn')) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-outline btn-xs ec-show-steps-btn';
      btn.textContent = 'Show how-to steps';
      btn.style.margin = '0 0 8px';
      btn.addEventListener('click', () => {
        const on = panel.classList.toggle('ec-show-steps');
        btn.textContent = on ? 'Hide how-to steps' : 'Show how-to steps';
      });
      lead.insertAdjacentElement('afterend', btn);
    }
  }

  function wireViewToggle() {
    if (document.getElementById('ecViewToggle')) return;
    const actions = document.querySelector('.hdr-actions');
    if (!actions) return;
    const btn = document.createElement('button');
    btn.id = 'ecViewToggle';
    btn.type = 'button';
    btn.className = 'btn btn-outline hdr-link';
    const simpleOn = document.body.classList.contains('ec-simple');
    btn.setAttribute('aria-pressed', String(simpleOn));
    btn.title = 'Toggle Simple vs full Engineer rack';
    btn.textContent = simpleOn ? 'Engineer view' : 'Simple view';
    btn.addEventListener('click', () => {
      const simple = document.body.classList.toggle('ec-simple');
      btn.setAttribute('aria-pressed', String(simple));
      btn.textContent = simple ? 'Engineer view' : 'Simple view';
      try {
        localStorage.setItem('vip-engineer-view', simple ? 'simple' : 'full');
      } catch { /* preference is optional */ }
    });
    actions.appendChild(btn);
  }

  function installPrecisionStudioShell() {
    document.body.classList.add('ps-workstation');
    installWorkspaceNav();
    installFieldNav();
    installQuickStrip();
    installStemPath();
    syncWorkspaceMode();
    window.addEventListener('vip:tierChanged', syncWorkspaceMode);
  }

  /*
   * Workstation shell (desktop): one screen instead of a long scroll.
   * Header → workspace tabs → session bar (#vipHero) → stage | rack | inspector
   * columns that scroll on their own → transport pinned to the bottom edge.
   * Only nodes move; IDs and listeners stay. Below the breakpoint every move is
   * undone so phones and tablets keep the flowing layout. 1024x560 admits
   * small laptops and 1920x1080 at 150-175% scaling (~1100-1280 x ~600 CSS px);
   * below 1280 the CSS stacks rack over inspector in one right-hand column.
   * The visual skin (body.ec-skin) applies at every size.
   */
  const WS_QUERY = '(min-width: 1024px) and (min-height: 560px)';
  const wsMoves = [];

  function wsPlace(node, parent, before) {
    if (!node || !parent) return;
    wsMoves.push({ node, parent: node.parentNode, next: node.nextSibling });
    parent.insertBefore(node, before || null);
  }

  function wsRestore() {
    while (wsMoves.length) {
      const m = wsMoves.pop();
      if (!m.parent) continue;
      const next = m.next && m.next.parentNode === m.parent ? m.next : null;
      m.parent.insertBefore(m.node, next);
    }
  }

  function applyWorkstation(on) {
    if (!on) {
      document.body.classList.remove('ws');
      wsRestore();
      pinEngineerDock();
    } else if (!wsMoves.length) {
      const stage = document.querySelector('.ec-col-stage');
      const session = document.querySelector('.ec-col-session');
      if (!stage || !session) return;
      document.body.classList.add('ws');
      // Transport becomes the bottom bar; it stays ahead of the mobile bar.
      wsPlace(document.querySelector('.transport-card'), document.body, document.getElementById('mobileActionBar'));
      // Signal leads the stage, followed by the Raw/Processed/Removed metrics.
      const viz = document.getElementById('vizCard');
      wsPlace(viz, stage, stage.firstChild);
      if (viz) wsPlace(document.getElementById('engineerCompareToggle'), stage, viz.nextSibling);
      // Inspector column: selection + overlays first, engine health last.
      wsPlace(document.getElementById('engineerInspector'), session, session.firstChild);
      wsPlace(document.querySelector('.engine-cockpit'), session, null);
    }
    // Canvases size from their boxes; let the visualizers re-measure.
    try { window.dispatchEvent(new Event('resize')); } catch { /* cosmetic */ }
  }

  const premiumTransport = import('/src/presentation/PremiumAudioControl.js');

  function wirePremiumAudioChrome(card) {
    if (!card || card.dataset.pacWired === '1') return;
    card.dataset.pacWired = '1';
    premiumTransport.then((mod) => {
      mod.guardTransportSummary(card);
      mod.watchTransportStatus({
        ready: document.getElementById('pacReady'),
        status: document.getElementById('pacStatus'),
        sources: ['vip-proc-badge', 'pipeDetail', 'stat-status']
          .map((id) => document.getElementById(id)),
        read: () => mod.readBadgeStatus(
          document.getElementById('vip-proc-badge'),
          document.getElementById('pipeDetail'),
        ),
      });
    }).catch((err) => {
      console.warn('[VIP] premium transport chrome failed', err);
    });
  }

  function pinEngineerDock() {
    const card = document.querySelector('.transport-card');
    const bar = document.getElementById('mobileActionBar');
    if (card && card.parentElement !== document.body) {
      document.body.insertBefore(card, bar || null);
    }
    const slot = document.getElementById('pacProcessSlot');
    const btn = document.getElementById('processBtn');
    const again = document.getElementById('reprocessBtn');
    // Process lives on the always-visible bar, open or closed: inside the
    // expanded panel it sat below the panel scroll fold on phones.
    // append() reparents the one node; never clone.
    const barSlot = document.getElementById('pacProcessBar');
    const placeProcess = () => {
      const target = barSlot || slot;
      if (target && btn && !target.contains(btn)) target.append(btn);
    };
    placeProcess();
    if (card && card.dataset.pacProcessWired !== '1') {
      card.dataset.pacProcessWired = '1';
      card.addEventListener('toggle', placeProcess);
    }
    if (slot && again && !slot.contains(again)) slot.append(again);
    syncDockScrollPadding(card);
    wirePremiumAudioChrome(card);
    const memory = document.getElementById('memoryProfile');
    if (memory && memory.dataset.pacPlan !== '1') {
      memory.dataset.pacPlan = '1';
      import('/src/core/UiPersistence.js').then(({ bindMemoryProfileSelect }) => {
        bindMemoryProfileSelect(memory, {
          onChange: (value) => {
            const app = window._vipApp;
            if (app && typeof app._recomputeChunkPlan === 'function') app._recomputeChunkPlan(value);
          },
        });
      }).catch(() => {
        memory.addEventListener('change', (event) => {
          const app = window._vipApp;
          if (app && typeof app._recomputeChunkPlan === 'function') app._recomputeChunkPlan(event.target.value);
        });
      });
    }
  }

  function installPanelResize() {
    import('/src/presentation/PanelResize.js').then((mod) => {
      mod.initPanelResize();
    }).catch((err) => {
      console.warn('[VIP] panel resize unavailable', err);
    });
  }

  function installWorkspaceBlocks() {
    import('/src/presentation/WorkspaceBlocks.js').then((mod) => {
      mod.initWorkspaceBlocks({ mode: 'engineer' });
    }).catch((err) => {
      console.warn('[VIP] workspace layout unavailable', err);
    });
  }

  function installExplainBullets() {
    import('/src/presentation/ExplainBullets.js').then((mod) => {
      document.querySelectorAll('p.group-desc').forEach((node, index) => {
        mod.foldParagraph(node, 'How does this stage work?', `group-desc-${index}`);
      });
      const chain = document.getElementById('vipSignalChain');
      if (chain) mod.foldParagraph(chain, 'How does the processing pipeline work?', 'pipeline-explain');
      const host = document.getElementById('section-processing')?.querySelector('.vip-section-body');
      if (host) mod.mountExplainBullets(host, mod.INGESTION_EXPLAINS);
    }).catch(() => { /* explanations are secondary to the controls */ });
  }

  function installWorkstation() {
    document.body.classList.add('ec-skin');
    if (!window.matchMedia) return;
    const mq = window.matchMedia(WS_QUERY);
    applyWorkstation(mq.matches);
    const onChange = (e) => applyWorkstation(e.matches);
    if (mq.addEventListener) mq.addEventListener('change', onChange);
    else if (mq.addListener) mq.addListener(onChange);
  }

  const WORKFLOWS = [
    {
      id: 'stems',
      label: 'Stems',
      short: 'Stems',
      focus: '#section-separation',
      open: ['#section-upload', '#vizCard', '#section-separation'],
      blurb: 'Import, play, and balance the voice stem against the background. Process splits the file once. These sliders do not run it again.',
    },
    {
      id: 'advanced',
      label: 'Advanced',
      short: 'Advanced',
      focus: '#section-advanced',
      open: ['#section-gate', '#section-spectral', '#section-dynamics', '#section-advanced'],
      blurb: 'Noise, spectral, dynamics, and room controls that exist on this rack. Live-Mix moves the sound now. Process-time controls wait for the next Process.',
    },
    {
      id: 'engineer',
      label: 'Engineer',
      short: 'Engineer',
      focus: '#section-processing',
      open: ['#section-processing', '#section-presets', '#section-output'],
      blurb: 'Import, one Process, Live-Mix, compare, then export. The chain is fixed. Dragging a slider does not reorder it or start inference.',
    },
    {
      id: 'forensic',
      label: 'Forensic Inspector',
      short: 'Forensic',
      focus: '#section-analysis',
      open: ['#section-analysis', '#vizCard', '#section-target-speaker'],
      blurb: 'File duration, sample rate, channels, voice, noise, SNR, and sample peak. Only values this session measured are shown.',
    },
  ];

  function revealTarget(sel) {
    const t = document.querySelector(sel);
    if (!t) return null;
    if (t instanceof HTMLDetailsElement) t.open = true;
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    t.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
    return t;
  }

  function activateWorkflow(flow) {
    (flow.open || [flow.focus]).forEach((sel) => {
      const node = document.querySelector(sel);
      if (node instanceof HTMLDetailsElement) node.open = true;
    });
    const target = revealTarget(flow.focus);
    const status = document.getElementById('heroStatus');
    const hero = document.getElementById('vipHero');
    if (status && flow.blurb && (!hero || hero.dataset.uiState === 'idle' || !hero.dataset.uiState)) {
      status.textContent = flow.blurb;
    }
    target?.focus?.({ preventScroll: true });
  }

  function applyRecommendedPreset() {
    const sel = document.getElementById('presetSel');
    if (!sel) return;
    const tier = document.body.dataset.psMode;
    const name = tier === 'forensic' ? 'Forensic Extract' : tier === 'quick' ? 'Voice Clarity' : 'Podcast Clean';
    const opt = [...sel.options].find((o) => !o.hidden && !o.disabled && (o.value === name || o.textContent === name));
    if (!opt) {
      activateWorkflow(WORKFLOWS[2]);
      return;
    }
    sel.value = opt.value;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    revealTarget('#section-presets');
  }

  function currentTierId() {
    try {
      const fromHero = document.getElementById('vipHero')?.dataset.workflowTier;
      if (fromHero) return fromHero;
      const stored = localStorage.getItem('vip-workflow-tier');
      if (stored) return stored;
    } catch { /* ignore */ }
    return 'studio';
  }

  function syncWorkspaceMode() {
    const tier = currentTierId();
    document.body.dataset.psMode = tier === 'creator' ? 'quick' : tier;
    document.body.classList.toggle('ps-forensic', tier === 'forensic');
    document.body.classList.toggle('ps-quick', tier === 'creator');
    const studioNav = document.getElementById('psWorkspaceNav');
    const forensicNav = document.getElementById('psForensicNav');
    if (studioNav) studioNav.hidden = tier === 'forensic';
    if (forensicNav) forensicNav.hidden = tier !== 'forensic';
    const strip = document.getElementById('psQuickStrip');
    if (strip) strip.hidden = tier !== 'creator';
    const mode = document.getElementById('ecModeBadge');
    if (mode && mode.dataset.mode !== 'live') {
      mode.textContent = tier === 'creator' ? 'Quick' : tier === 'forensic' ? 'Forensic' : 'Studio';
    }
  }

  function installWorkspaceNav() {
    if (document.getElementById('psWorkspaceNav')) return;
    const studioItems = WORKFLOWS.map((w) => [w.label, w.focus]);
    const forensicItems = studioItems;
    const nav = el('nav', 'ps-workspace-nav');
    nav.id = 'psWorkspaceNav';
    nav.setAttribute('aria-label', 'Studio workspace');
    fillNav(nav, studioItems);
    const forensic = el('nav', 'ps-workspace-nav ps-workspace-nav--forensic');
    forensic.id = 'psForensicNav';
    forensic.hidden = true;
    forensic.setAttribute('aria-label', 'Forensic workspace');
    fillNav(forensic, forensicItems);
    document.body.prepend(nav, forensic);
  }

  function fillNav(nav, items) {
    items.forEach(([label, sel], i) => {
      const a = document.createElement('a');
      a.href = sel;
      a.textContent = label;
      a.dataset.psNav = sel;
      const flow = WORKFLOWS.find((w) => w.focus === sel);
      if (flow) a.title = flow.blurb;
      a.addEventListener('click', (e) => {
        e.preventDefault();
        activateWorkflow(flow || { focus: sel, open: [sel], blurb: '' });
        document.querySelectorAll('.ps-workspace-nav [aria-current]').forEach((n) => n.removeAttribute('aria-current'));
        a.setAttribute('aria-current', 'page');
      });
      if (i === 0) a.setAttribute('aria-current', 'page');
      nav.appendChild(a);
    });
  }

  function installFieldNav() {
    if (document.getElementById('psFieldNav')) return;
    const bar = el('nav', 'ps-field-nav');
    bar.id = 'psFieldNav';
    bar.setAttribute('aria-label', 'Field navigation');
    WORKFLOWS.forEach((flow, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = flow.short;
      b.className = 'ps-field-nav__btn';
      b.title = flow.blurb;
      if (i === 0) b.setAttribute('aria-current', 'page');
      b.addEventListener('click', () => {
        activateWorkflow(flow);
        bar.querySelectorAll('[aria-current]').forEach((n) => n.removeAttribute('aria-current'));
        b.setAttribute('aria-current', 'page');
      });
      bar.appendChild(b);
    });
    document.body.appendChild(bar);
  }

  function installStemPath() {
    const path = document.getElementById('vipStemPath');
    if (!path || path.dataset.bound === '1') return;
    path.dataset.bound = '1';
    path.addEventListener('click', (e) => {
      const a = e.target.closest('a');
      if (!a) return;
      const sel = a.getAttribute('href');
      if (!sel || sel.charAt(0) !== '#') return;
      e.preventDefault();
      revealTarget(sel);
    });
  }

  function openFieldSheet() {
    // The old sheet was an empty dialog. The section itself scrolls into view.
  }

  function installQuickStrip() {
    if (document.getElementById('psQuickStrip')) return;
    const strip = el('ol', 'ps-quick-strip');
    strip.id = 'psQuickStrip';
    strip.hidden = true;
    strip.setAttribute('aria-label', 'Quick workflow');
    [
      ['Import', () => document.getElementById('heroCtaUpload')?.click()],
      ['Recommended preset', applyRecommendedPreset],
      ['Fix My Audio', () => {
        const proc = document.getElementById('processBtn');
        if (proc && !proc.disabled) proc.click();
        else activateWorkflow(WORKFLOWS[0]);
      }],
      ['A/B review', () => {
        const card = document.getElementById('vizCard');
        if (card instanceof HTMLDetailsElement) card.open = true;
        document.getElementById('btn-abcompare')?.click();
        revealTarget('#tpAB');
      }],
      ['Export', () => revealTarget('#saveProcBtn')],
    ].forEach(([label, run], i) => {
      const li = document.createElement('li');
      li.dataset.step = String(i + 1);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ps-quick-strip__btn';
      btn.textContent = label;
      btn.addEventListener('click', run);
      li.appendChild(btn);
      strip.appendChild(li);
    });
    const hdr = document.querySelector('.hdr');
    if (hdr) hdr.insertAdjacentElement('afterend', strip);
    else document.body.prepend(strip);
  }

  function setPill(id, state, text) {
    const elp = document.getElementById(id);
    if (!elp) return;
    elp.dataset.state = state;
    if (text != null) elp.textContent = text;
  }

  function startIntegrityTicker() {
    const tick = () => {
      try {
        updateIntegrityFromDom();
        // Summary DOM walks are heavier — skip when tab hidden or during process.
        if (typeof document !== 'undefined' && document.hidden) return;
        if (window._vipApp?.isProcessing) return;
        refreshSummaryFromApp();
      } catch { /* cosmetic */ }
    };
    tick();
    // Mobile: slower ticker (less main-thread competition with Process / UI).
    const period = isMobileShell() ? 4500 : 1200;
    setInterval(tick, period);
    window.addEventListener('vip:processingDone', () => {
      setTimeout(tick, 200);
    });
  }

  function updateIntegrityFromDom() {
    // Peak from header metrics if available
    const peakTxt = document.getElementById('hPeak')?.textContent || '—';
    const peakEl = document.getElementById('ecPeakVal');
    if (peakEl) peakEl.textContent = peakTxt;

    // Parse peak for safety
    let peakLin = null;
    const m = String(peakTxt).match(/-?\d+(\.\d+)?/);
    if (m) {
      // header may show dB or linear — if |val| < 2 treat as linear peak
      const v = Number(m[0]);
      if (Math.abs(v) <= 1.5) peakLin = Math.abs(v);
      else peakLin = Math.pow(10, v / 20);
    }

    let safety = 'ok';
    let safetyLabel = 'Clean';
    let tpDb = '—';
    if (peakLin != null && Number.isFinite(peakLin)) {
      const db = 20 * Math.log10(Math.max(1e-9, peakLin));
      tpDb = `${db.toFixed(1)} dBFS`;
      if (db > -0.3) {
        safety = 'risk';
        safetyLabel = 'Clip risk';
      } else if (db > -1.5) {
        safety = 'warn';
        safetyLabel = 'Near ceiling';
      } else {
        safety = 'ok';
        safetyLabel = 'Clean';
      }
    }
    setPill('ecSafetyPill', safety, safetyLabel);
    const tp = document.getElementById('ecTpVal');
    if (tp) tp.textContent = tpDb;
    const ceil = document.getElementById('ecCeilVal');
    const lim = document.getElementById('sl_limThresh') || document.getElementById('limThresh');
    if (ceil) {
      const n = lim ? Number(lim.value) : NaN;
      ceil.textContent = Number.isFinite(n) ? `${n.toFixed(1)} dBFS` : '—';
    }

    document.body.classList.toggle('ec-clean-output', safety === 'ok');

    // Mode badge: Live-Mix vs offline when processing
    const mode = document.getElementById('ecModeBadge');
    const status = document.getElementById('hStatus')?.textContent || '';
    if (mode) {
      if (/PROCESS|RUN/i.test(status)) {
        mode.dataset.mode = 'offline';
        mode.textContent = 'Offline process';
      } else if (window.app?._bridge?.isPlaying?.()) {
        mode.dataset.mode = 'live';
        mode.textContent = 'Live-Mix';
      } else {
        mode.dataset.mode = 'offline';
        const tierName = document.body.dataset.psMode;
        mode.textContent = tierName === 'forensic' ? 'Forensic' : tierName === 'quick' ? 'Quick' : 'Studio';
      }
    }

    // STFT budget warnings if any
    const budget = globalThis.__vipStftBudget;
    const warns = budget?.getWarnings?.() || [];
    if (warns.length) {
      setPill('ecStftPill', 'warn', 'STFT budget');
      setPill('ecIntegrityOverall', 'warn', 'Check STFT');
    } else {
      setPill('ecStftPill', 'ok', '1× STFT');
      setPill('ecIntegrityOverall', 'ok', 'Click-safe');
    }
    writeMetricAction(safety);
  }

  function writeMetricAction(safety) {
    const blank = (s) => {
      const t = String(s || '').trim();
      return !t || t === '--' || t === '—' || t.startsWith('--');
    };
    const dur = document.getElementById('hDur')?.textContent;
    const voice = document.getElementById('hVoice')?.textContent;
    let text;
    if (blank(dur) && blank(voice)) {
      text = 'Import a file. Duration, sample rate, and channels come from the decode. Voice, noise, SNR, peak, and level come from Process.';
    } else if (safety === 'risk') {
      text = 'Sample peak is at the ceiling. Lower the output trim or Limiter Threshold, then use Compare before you export.';
    } else if (safety === 'warn') {
      text = 'Sample peak is close to the ceiling. Keep Limiter Threshold at or under this peak if you want headroom, then Compare.';
    } else if (blank(voice)) {
      text = 'The file is loaded. Run Process to fill voice, noise, SNR, peak, and level. Live-Mix sliders move the sound after that without running the model again.';
    } else {
      text = 'These numbers are from this file. Use Compare to hear original and processed, then Save Processed if the voice stem is the part you want to keep.';
    }
    const action = document.getElementById('vipMetricAction');
    if (action) action.textContent = text;
    const gloss = document.getElementById('ecMetricGloss');
    if (gloss) gloss.textContent = text;
  }

  function refreshSummaryFromApp() {
    const app = window._vipApp || window.app;
    const aEl = document.getElementById('ecAnalysisSummary');
    const dEl = document.getElementById('ecDiarSummary');
    const matrix = document.getElementById('ecVoiceMatrix');
    if (!aEl) return;

    const analysis = app?._lastFullAnalysis;
    const voice = document.getElementById('hVoice')?.textContent || '—';
    const noise = document.getElementById('hNoise')?.textContent || '—';
    const snr = document.getElementById('hSNR')?.textContent || '—';
    const peak = document.getElementById('hPeak')?.textContent || '—';

    if (analysis) {
      const findings = (analysis.findings || analysis.reasons || []).slice(0, 3);
      const nSpeech = (analysis.speechSegments || []).length;
      const nWhisper = (analysis.whisperRegions || []).length;
      aEl.innerHTML = `
        <div><strong>Voice</strong> ${escape(voice)} · <strong>Noise</strong> ${escape(noise)} · <strong>SNR</strong> ${escape(snr)}</div>
        <div style="margin-top:6px">Speech zones: <strong>${nSpeech}</strong> · Whisper: <strong>${nWhisper}</strong> · Peak ${escape(peak)}</div>
        ${findings.length ? `<ul style="margin:6px 0 0;padding-left:1.1rem">${findings.map((f) => `<li>${escape(typeof f === 'string' ? f : f.label || f.text || JSON.stringify(f))}</li>`).join('')}</ul>` : ''}`;
    } else {
      aEl.innerHTML = `Voice ${escape(voice)} · Noise ${escape(noise)} · SNR ${escape(snr)} · Peak ${escape(peak)}
        <div style="margin-top:6px;opacity:0.8">Analysis auto-runs after Process (or use Analyze).</div>`;
    }

    // Diarization matrix: speakers auto-detected during Process, else USM labels
    if (matrix) {
      matrix.textContent = '';
      const speakers = [];
      const detected = typeof app?.getDetectedSpeakers === 'function' ? app.getDetectedSpeakers() : [];
      const diarSegs = typeof app?.getDiarizationSegments === 'function' ? app.getDiarizationSegments() : [];
      const detectState = typeof app?.getSpeakerDetectionState === 'function' ? app.getSpeakerDetectionState() : null;
      detected.forEach((sp, i) => {
        speakers.push({
          id: sp.speakerId,
          label: sp.label || `Speaker ${i + 1}`,
          talkTime: sp.talkTime,
          region: longestSegment(diarSegs, sp.speakerId),
          primary: i === 0,
        });
      });
      const labels = !speakers.length && typeof app?.getSourceLabels === 'function' ? app.getSourceLabels() : null;
      if (Array.isArray(labels)) {
        labels.forEach((L, i) => {
          speakers.push({
            id: L.id || L.label || `S${i + 1}`,
            label: L.label || L.id || `Speaker ${i + 1}`,
            conf: L.confidence,
            primary: /speech|voice/i.test(String(L.label || '')),
          });
        });
      }
      const segs = analysis?.speechSegments || [];
      if (!speakers.length && segs.length) {
        speakers.push({ id: 'S1', label: 'Primary voice', conf: 0.8, primary: true });
      }
      if (dEl) {
        const uncertainty = classifySpeakerEvidence({
          speakers: detected,
          segments: diarSegs,
          method: app?._speakerDetection?.method || null,
        });
        if (detected.length) {
          dEl.textContent = `${detected.length} speaker cluster${detected.length === 1 ? '' : 's'} · ${diarSegs.length} segments · click a cluster to enroll that stretch. ${uncertainty.note}`;
        } else if (detectState === 'running') {
          dEl.textContent = 'Detecting speakers…';
        } else if (detectState === 'error' && !speakers.length) {
          dEl.textContent = 'Speaker detection failed for this file.';
        } else if (detectState === 'done' && !speakers.length) {
          dEl.textContent = 'No distinct speakers detected.';
        } else {
          dEl.textContent = speakers.length
            ? `${speakers.length} source label(s) · click a pill to focus enrollment times. Labels are not verified identities.`
            : 'No speakers yet — detected automatically after Process.';
        }
      }
      speakers.slice(0, 8).forEach((s, i) => {
        const pill = document.createElement('button');
        pill.type = 'button';
        pill.className = 'ec-voice-pill';
        if (s.primary || i === 0) pill.dataset.role = 'primary';
        pill.setAttribute('aria-pressed', 'false');
        const meta = s.talkTime != null
          ? ` · ${formatSec(s.talkTime)}`
          : '';
        pill.innerHTML = `<span class="ec-voice-dot" aria-hidden="true"></span>${escape(s.label)}${meta}`;
        pill.addEventListener('click', () => {
          matrix.querySelectorAll('.ec-voice-pill').forEach((p) => p.setAttribute('aria-pressed', 'false'));
          pill.setAttribute('aria-pressed', 'true');
          // Open target speaker section for enrollment
          const sec = document.getElementById('section-target-speaker');
          if (sec instanceof HTMLDetailsElement) {
            sec.open = true;
            sec.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          }
          // Prefill this speaker's longest turn (≤3 s), else the first 2 s
          const start = document.getElementById('tsStart');
          const end = document.getElementById('tsEnd');
          const r = s.region;
          if (start) start.value = r ? r.start.toFixed(2) : '0';
          if (end) end.value = r ? Math.min(r.end, r.start + 3).toFixed(2) : '2';
          start?.dispatchEvent(new Event('input', { bubbles: true }));
          end?.dispatchEvent(new Event('input', { bubbles: true }));
        });
        matrix.appendChild(pill);
      });
    }
  }

  /**
   * Publish the header's real rendered height as `--vip-hdr-h`.
   *
   * `.hdr` is a wrapping flex bar whose extra rows (actions, live stats) only
   * appear at some widths — measured at 48px, 71px, 105px and 269px across the
   * responsive matrix. Anything sticky-positioned below it therefore cannot use
   * a hardcoded offset. Cosmetic only — never gates audio or ML work.
   */
  function trackHeaderHeight() {
    const hdr = document.querySelector('.hdr');
    if (!hdr) return;
    const publish = () => {
      // `offsetHeight`, not `getBoundingClientRect()`: the Engineer UI scale
      // control sets `document.body.style.zoom`, and a rect is the *visual*
      // (zoomed) height. Consumers apply this value as a CSS length inside the
      // already-zoomed body, so a rect would be scaled a second time — at 120%
      // it published 126px where the layout height is 105px, pushing the rack
      // ~25px too low. `offsetHeight` is the layout height CSS `top` shares.
      const h = hdr.offsetHeight;
      if (h > 0) document.documentElement.style.setProperty('--vip-hdr-h', h + 'px');
    };
    publish();
    if (typeof ResizeObserver === 'function') {
      try { new ResizeObserver(publish).observe(hdr); return; } catch { /* fall through */ }
    }
    window.addEventListener('resize', publish, { passive: true });
  }

  function longestSegment(segments, speakerId) {
    let best = null;
    for (const seg of segments) {
      if (seg?.speakerId !== speakerId) continue;
      if (!best || seg.end - seg.start > best.end - best.start) best = seg;
    }
    return best;
  }

  function formatSec(sec) {
    const t = Math.max(0, Math.round(Number(sec) || 0));
    return t >= 60 ? `${Math.floor(t / 60)}m ${t % 60}s` : `${t}s`;
  }

  /**
   * The sticky rack nav wraps to 2-3 rows in the ~310px rack, taller than the
   * static 56px scroll-padding-top. scrollIntoView (nav pills, keyboard focus)
   * then parked controls - slider locks included - under the nav. Keep the
   * scroll container's padding equal to the nav's real height.
   */
  /**
   * The transport dock is fixed to the bottom on phones/tablets; opened, its
   * panel covers the lower part of the viewport. scrollIntoView (keyboard
   * focus, nav jumps) then parked controls - 40+ slider locks at 390/768 -
   * under it. Keep the page's scroll-padding-bottom equal to the dock's real
   * height while it is fixed; clear it when the dock is in flow.
   */
  function syncDockScrollPadding(card) {
    if (!card || card.dataset.dockPadWired === '1') return;
    card.dataset.dockPadWired = '1';
    const root = document.documentElement;
    const apply = () => {
      const fixed = getComputedStyle(card).position === 'fixed';
      const nav = document.getElementById('psFieldNav');
      const navVisible = nav && getComputedStyle(nav).display !== 'none'
        && getComputedStyle(nav).position === 'fixed';
      const navH = navVisible ? Math.ceil(nav.getBoundingClientRect().height) : 0;
      const dockH = fixed ? Math.ceil(card.getBoundingClientRect().height) : 0;
      const reserve = (fixed || navVisible) ? (dockH + navH + 8) : 0;
      if (reserve > 0) {
        root.style.setProperty('--vip-dock-reserve', reserve + 'px');
        root.style.scrollPaddingBottom = reserve + 'px';
      } else {
        root.style.removeProperty('--vip-dock-reserve');
        root.style.scrollPaddingBottom = '';
      }
    };
    apply();
    card.addEventListener('toggle', apply);
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(apply);
      ro.observe(card);
      const nav = document.getElementById('psFieldNav');
      if (nav) ro.observe(nav);
    }
    window.addEventListener('resize', apply, { passive: true });
  }

  function syncRackNavScrollPadding(nav) {
    const scroller = () => {
      for (let n = nav.parentElement; n && n !== document.body; n = n.parentElement) {
        const oy = getComputedStyle(n).overflowY;
        if (oy === 'auto' || oy === 'scroll') return n;
      }
      return null;
    };
    // On short workstation viewports (1024x900 with the dock open the rack
    // cell is ~92px) a sticky 2-3 row nav plus its scroll padding is taller
    // than the scroller itself, so scrolled-to controls land below the rack,
    // over the inspector. When the nav would eat more than 40% of the
    // scroller, let it scroll away with the content instead.
    const apply = () => {
      const sc = scroller();
      if (!sc) return;
      const wasStatic = nav.dataset.unstick === '1';
      if (wasStatic) delete nav.dataset.unstick;
      const h = Math.ceil(nav.getBoundingClientRect().height);
      if (h <= 0) { if (wasStatic) nav.dataset.unstick = '1'; return; }
      if (sc.clientHeight > 0 && h > sc.clientHeight * 0.4) {
        nav.dataset.unstick = '1';
        sc.style.scrollPaddingTop = '8px';
      } else {
        sc.style.scrollPaddingTop = (h + 8) + 'px';
      }
    };
    apply();
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(apply);
      ro.observe(nav);
      const sc = scroller();
      if (sc) ro.observe(sc);
    }
  }

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function installNeuralChrome() {
    document.body.classList.add('neural-console');
    installNeuralHeader();
    installNeuralTabs();
    tagNeuralColumns();
    installNeuralMeters();
    installNeuralBottom();
    const tick = () => {
      try { syncNeuralReadouts(); } catch { /* cosmetic */ }
    };
    tick();
    setInterval(tick, 800);
    const fileInfo = document.getElementById('fileInfo');
    if (fileInfo && typeof MutationObserver === 'function') {
      new MutationObserver(tick).observe(fileInfo, { childList: true, characterData: true, subtree: true });
    }
  }

  /*
   * Phone/tablet header (<1024px): one compact bar - brand, Import, Export and
   * a menu toggle. Utilities (UI scale, latency, file chip, header links,
   * stats) and the section nav move into a drawer under the bar so the
   * workspace starts above the fold. Nodes keep their IDs; the section nav is
   * moved back after #ncModeTabs at workstation widths.
   */
  function installCompactHeader() {
    const hdr = document.querySelector('.hdr');
    if (!hdr || document.getElementById('hdrMenuToggle')) return;
    const nav = document.querySelector('.vip-unified-nav');
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.id = 'hdrMenuToggle';
    toggle.className = 'hdr-menu-toggle';
    toggle.setAttribute('aria-label', 'Open console menu');
    toggle.setAttribute('aria-expanded', 'false');
    toggle.innerHTML = '<span class="hdr-menu-toggle__bars" aria-hidden="true"><span></span></span>';
    hdr.appendChild(toggle);
    const setOpen = (open) => {
      hdr.classList.toggle('is-menu-open', open);
      toggle.setAttribute('aria-expanded', String(open));
      toggle.setAttribute('aria-label', open ? 'Close console menu' : 'Open console menu');
    };
    toggle.addEventListener('click', () => setOpen(!hdr.classList.contains('is-menu-open')));
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && hdr.classList.contains('is-menu-open')) {
        setOpen(false);
        toggle.focus();
      }
    });
    if (nav) {
      nav.addEventListener('click', (e) => { if (e.target.closest('a')) setOpen(false); });
    }
    const place = (compact) => {
      if (!compact) setOpen(false);
      if (!nav) return;
      if (compact && nav.parentElement !== hdr) hdr.appendChild(nav);
      else if (!compact && nav.parentElement === hdr) {
        const tabs = document.getElementById('ncModeTabs');
        if (tabs) tabs.insertAdjacentElement('afterend', nav);
        else hdr.insertAdjacentElement('afterend', nav);
      }
    };
    // Column labels are the console's region headings (h1 -> h2).
    document.querySelectorAll('.nc-col-label').forEach((lab) => {
      if (!lab.hasAttribute('role')) {
        lab.setAttribute('role', 'heading');
        lab.setAttribute('aria-level', '2');
      }
    });
    if (!window.matchMedia) return;
    const mq = window.matchMedia('(max-width: 1023.98px)');
    place(mq.matches);
    const onChange = (e) => place(e.matches);
    if (mq.addEventListener) mq.addEventListener('change', onChange);
    else if (mq.addListener) mq.addListener(onChange);
  }

  function installNeuralHeader() {
    const hdr = document.querySelector('.hdr');
    if (!hdr || document.getElementById('ncFileChip')) return;
    const icon = hdr.querySelector('.hdr-icon');
    if (icon && !icon.querySelector('img.vip-official-logo')) {
      icon.innerHTML = '<svg width="26" height="26" viewBox="0 0 26 26" fill="none" aria-hidden="true"><rect x="2" y="11" width="2.2" height="4" rx="1" fill="#fff" opacity="0.55"/><rect x="5.5" y="8" width="2.2" height="10" rx="1" fill="#fff" opacity="0.75"/><rect x="9" y="5" width="2.2" height="16" rx="1" fill="#fff"/><rect x="12.5" y="3" width="2.2" height="20" rx="1" fill="#fff"/><rect x="16" y="6" width="2.2" height="14" rx="1" fill="#fff"/><rect x="19.5" y="9" width="2.2" height="8" rx="1" fill="#fff" opacity="0.75"/><rect x="22.5" y="11" width="2" height="4" rx="1" fill="#fff" opacity="0.5"/></svg>';
    }
    const title = hdr.querySelector('h1.hdr-title');
    if (title) title.textContent = 'VoiceIsolate Pro';

    const chip = el('div', 'nc-file-chip');
    chip.id = 'ncFileChip';
    chip.title = 'Active session file';
    chip.innerHTML = '<span class="dot" aria-hidden="true"></span><span id="ncFileName">No file loaded</span>';

    const latency = el('div', 'nc-latency');
    latency.innerHTML = '<div class="k">Latency</div><div class="v" id="ncLatency">—</div>';

    const importBtn = el('button', 'nc-btn nc-btn-ghost', 'Import');
    importBtn.type = 'button';
    importBtn.id = 'ncImport';
    importBtn.addEventListener('click', () => {
      const browse = document.getElementById('fileBtn');
      const input = document.getElementById('fileInput');
      if (browse) browse.click();
      else input?.click();
    });

    const exportBtn = el('button', 'nc-btn nc-btn-export', 'Export');
    exportBtn.type = 'button';
    exportBtn.id = 'ncExport';
    exportBtn.addEventListener('click', () => {
      const save = document.getElementById('saveProcBtn');
      if (save && !save.disabled) {
        save.click();
        return;
      }
      const pack = document.getElementById('exportProjectPackBtn');
      const note = 'Nothing to export yet. Process a file for a WAV, or use Export pack for a .vippack.';
      if (window._vipApp?.showNotification) window._vipApp.showNotification(note, 'warn');
      else if (pack) {
        const status = document.getElementById('exportPackStatus');
        if (status) status.textContent = note;
      }
      (save || pack)?.scrollIntoView({ block: 'center' });
    });

    const actions = hdr.querySelector('.hdr-actions');
    hdr.insertBefore(chip, actions);
    hdr.insertBefore(latency, actions);
    hdr.insertBefore(importBtn, actions);
    hdr.insertBefore(exportBtn, actions);
  }

  function installNeuralTabs() {
    if (document.getElementById('ncModeTabs')) return;
    const wrap = el('div', 'nc-tabs-wrap');
    wrap.id = 'ncModeTabs';
    const tabs = el('div', 'nc-tabs');
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', 'Console mode');
    const panel = document.querySelector('main.main-grid');
    if (panel && !panel.id) panel.id = 'ncModePanel';
    const panelId = panel?.id || 'ncModePanel';
    const modes = [
      ['studio', 'Live Mix'],
      ['creator', 'Quick Clean'],
      ['forensic', 'Forensic'],
    ];
    modes.forEach(([tier, label]) => {
      const btn = el('button', 'nc-tab', label);
      btn.type = 'button';
      btn.id = `ncTab-${tier}`;
      btn.dataset.ncTier = tier;
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', 'false');
      btn.setAttribute('aria-controls', panelId);
      btn.tabIndex = -1;
      btn.addEventListener('click', () => {
        document.querySelector(`[data-hero-tier="${tier}"]`)?.click();
        syncNeuralTabs();
      });
      tabs.appendChild(btn);
    });
    tabs.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      const list = [...tabs.querySelectorAll('[role="tab"]')];
      const current = list.indexOf(document.activeElement);
      if (current < 0) return;
      event.preventDefault();
      let next = current;
      if (event.key === 'ArrowRight') next = (current + 1) % list.length;
      else if (event.key === 'ArrowLeft') next = (current - 1 + list.length) % list.length;
      else if (event.key === 'Home') next = 0;
      else next = list.length - 1;
      const target = list[next];
      target.focus();
      target.click();
    });
    wrap.appendChild(tabs);
    const hdr = document.querySelector('.hdr');
    if (hdr) hdr.insertAdjacentElement('afterend', wrap);
    else document.body.prepend(wrap);
    syncNeuralTabs();
  }

  function syncNeuralTabs() {
    let selected = null;
    document.querySelectorAll('.nc-tab').forEach((tab) => {
      const source = document.querySelector(`[data-hero-tier="${tab.dataset.ncTier}"]`);
      const on = source?.getAttribute('aria-pressed') === 'true';
      tab.setAttribute('aria-selected', on ? 'true' : 'false');
      tab.tabIndex = on ? 0 : -1;
      if (on) selected = tab;
    });
    if (!selected) {
      const first = document.querySelector('.nc-tab');
      if (first) {
        first.tabIndex = 0;
        selected = first;
      }
    }
    const panelId = selected?.getAttribute('aria-controls');
    const panel = panelId ? document.getElementById(panelId) : null;
    if (panel && selected?.id) panel.setAttribute('aria-labelledby', selected.id);
  }

  function tagNeuralColumns() {
    const cols = [
      ['.ec-col-session', 'Signal Source', 'Input Bus'],
      ['.ec-col-stage', 'Real-Time Monitor', 'Waveform Scope'],
      ['.ec-col-rack', 'Master Output', 'Analog Path'],
    ];
    cols.forEach(([sel, title, micro]) => {
      const col = document.querySelector(sel);
      if (!col || col.querySelector('.nc-col-label')) return;
      const row = el('div', 'nc-col-label');
      row.innerHTML = `<div class="title"></div><div class="micro"></div>`;
      row.querySelector('.title').textContent = title;
      row.querySelector('.micro').textContent = micro;
      col.prepend(row);
    });
  }

  function vuFace(needleId) {
    const wrap = el('div', 'nc-vu-face');
    wrap.innerHTML = `<svg viewBox="0 0 140 100" aria-hidden="true">
      <path d="M18 78 A52 52 0 0 1 122 78" fill="none" stroke="#3a2e1a" stroke-width="1.2" opacity="0.35"/>
      <path d="M22 74 A46 46 0 0 1 78 28" fill="none" stroke="#2a2210" stroke-width="2.5"/>
      <path d="M78 28 A46 46 0 0 1 108 42" fill="none" stroke="#8a3010" stroke-width="2.5"/>
      <path d="M108 42 A46 46 0 0 1 118 74" fill="none" stroke="#6a1018" stroke-width="2.5"/>
      <g fill="#3a2e1a" font-family="system-ui,sans-serif" font-size="6.5" font-weight="700">
        <text x="20" y="86">−20</text><text x="42" y="52">−10</text><text x="68" y="34">0</text>
        <text x="92" y="42">+1</text><text x="108" y="62">+3</text>
      </g>
      <text x="70" y="62" text-anchor="middle" fill="#5a4828" font-size="7" font-weight="700" letter-spacing="1">VU</text>
      <g id="${needleId}"><line x1="70" y1="86" x2="70" y2="32" stroke="#1a1010" stroke-width="1.6" stroke-linecap="round"/><circle cx="70" cy="86" r="4" fill="#c9a46a" stroke="#8a6a3a" stroke-width="1"/></g>
    </svg>`;
    return wrap;
  }

  function installNeuralMeters() {
    const rack = document.querySelector('.ec-col-rack');
    if (!rack || document.getElementById('ncVuPair')) return;
    const pair = el('div', 'nc-vu-pair');
    pair.id = 'ncVuPair';
    [['ncNeedleIn', 'Input', 'ncVuIn'], ['ncNeedleOut', 'Output', 'ncVuOut']].forEach(([needle, label, readId]) => {
      const unit = el('div', 'nc-vu-unit');
      unit.appendChild(vuFace(needle));
      unit.appendChild(el('div', 'nc-vu-label', label));
      const reading = el('div', 'nc-vu-reading', '—');
      reading.id = readId;
      unit.appendChild(reading);
      pair.appendChild(unit);
    });
    const card = el('div', 'nc-neural');
    card.id = 'ncNeuralCard';
    card.innerHTML = `<div class="kicker">Neural Engine</div>
      <div class="model">BSRNN vocals</div>
      <div class="arch">Band-split mask · on device</div>
      <div class="nc-neural-stats">
        <div><div class="k">SNR</div><div class="v" id="ncSnr">—</div></div>
        <div><div class="k">Noise</div><div class="v" id="ncNoise">—</div></div>
      </div>`;
    const label = rack.querySelector('.nc-col-label');
    if (label) label.insertAdjacentElement('afterend', pair);
    else rack.prepend(pair);
    rack.appendChild(card);
  }

  function installNeuralBottom() {
    const grid = document.querySelector('main.main-grid');
    if (!grid || document.getElementById('ncBottom')) return;
    const bottom = el('div', 'nc-bottom');
    bottom.id = 'ncBottom';
    const voice = channelCard('Voice', 'Level readout · balance with Voice Isolation', 'ncVoiceFill', 'ncVoiceDb');
    const music = channelCard('Music', 'Level readout · balance with BG Suppress', 'ncMusicFill', 'ncMusicDb');
    const scenes = el('div', 'nc-scenes glass');
    scenes.appendChild(el('div', 'title', 'Scene'));
    [
      ['podcast', 'Podcast'],
      ['interview', 'Interview'],
      ['broadcast', 'Broadcast'],
      ['restoration', 'Restoration'],
    ].forEach(([id, label]) => {
      const btn = el('button', 'nc-preset', label);
      btn.type = 'button';
      btn.dataset.scene = id;
      btn.addEventListener('click', () => {
        const sel = document.getElementById('heroSceneSelect');
        const studio = document.querySelector('[data-hero-tier="studio"]');
        if (studio && studio.getAttribute('aria-pressed') !== 'true') studio.click();
        if (sel) {
          sel.value = id;
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        }
        syncNeuralScenes();
      });
      scenes.appendChild(btn);
    });
    bottom.append(voice, music, scenes);
    grid.appendChild(bottom);
    syncNeuralScenes();
  }

  function channelCard(name, sub, fillId, dbId) {
    const card = el('div', 'nc-channel glass');
    card.setAttribute('role', 'group');
    card.setAttribute('aria-label', `${name} level readout. Not a mix control.`);
    card.innerHTML = `<div class="nc-level" role="meter" aria-readonly="true" aria-label="${name} level readout"><div class="fill" id="${fillId}"></div></div>
      <div><div class="name"></div><div class="sub"></div></div>
      <div class="db" id="${dbId}">—</div>`;
    card.querySelector('.name').textContent = name;
    card.querySelector('.sub').textContent = sub;
    return card;
  }

  function readText(id) {
    const node = document.getElementById(id);
    return node ? node.textContent.trim() : '';
  }

  function parseNumber(text) {
    const m = String(text).replace('−', '-').replace('–', '-').match(/-?\d+(?:\.\d+)?/);
    return m ? Number(m[0]) : null;
  }

  function dbToAngle(text) {
    const db = parseNumber(text);
    if (db == null) return -36;
    const clamped = Math.max(-20, Math.min(3, db));
    return -50 + ((clamped + 20) / 23) * 78;
  }

  function setNeedle(id, text) {
    const needle = document.getElementById(id);
    if (!needle) return;
    const angle = dbToAngle(text);
    needle.setAttribute('transform', `rotate(${angle.toFixed(1)} 70 86)`);
  }

  function setFill(id, text) {
    const fill = document.getElementById(id);
    if (!fill) return;
    const n = parseNumber(text);
    const pct = n == null ? 8 : Math.max(6, Math.min(100, n));
    fill.style.height = `${pct}%`;
  }

  function syncNeuralScenes() {
    const current = document.getElementById('heroSceneSelect')?.value;
    document.querySelectorAll('.nc-preset').forEach((btn) => {
      btn.setAttribute('aria-pressed', btn.dataset.scene === current ? 'true' : 'false');
    });
  }

  function syncNeuralReadouts() {
    const file = readText('fileInfo') || readText('hFile') || 'No file loaded';
    const name = document.getElementById('ncFileName');
    if (name) name.textContent = file;
    const latency = document.getElementById('ncLatency');
    if (latency) {
      const ctx = window._vipApp?.ctx;
      const seconds = ctx ? (ctx.baseLatency || 0) + (ctx.outputLatency || 0) : 0;
      latency.textContent = seconds > 0 ? `${(seconds * 1000).toFixed(1)} ms` : '—';
    }
    const peak = readText('hPeak');
    const rms = readText('hRMS');
    const voice = readText('hVoice');
    const noise = readText('hNoise');
    const snr = readText('hSNR');
    const vuIn = document.getElementById('ncVuIn');
    const vuOut = document.getElementById('ncVuOut');
    if (vuIn) vuIn.textContent = peak && peak !== '--' ? peak : '—';
    if (vuOut) vuOut.textContent = rms && rms !== '--' ? rms : '—';
    setNeedle('ncNeedleIn', peak);
    setNeedle('ncNeedleOut', rms);
    const voiceDb = document.getElementById('ncVoiceDb');
    const musicDb = document.getElementById('ncMusicDb');
    if (voiceDb) voiceDb.textContent = voice && voice !== '--' ? voice : '—';
    if (musicDb) musicDb.textContent = noise && noise !== '--' ? noise : '—';
    setFill('ncVoiceFill', voice);
    setFill('ncMusicFill', noise);
    const snrNode = document.getElementById('ncSnr');
    const noiseNode = document.getElementById('ncNoise');
    if (snrNode) snrNode.textContent = snr && snr !== '-- dB' && snr !== '--' ? snr : '—';
    if (noiseNode) noiseNode.textContent = noise && noise !== '--' ? noise : '—';
    syncNeuralTabs();
    syncNeuralScenes();
  }

  function escape(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // Expose for tests / app hooks
  window.__VIP_ENGINEER_CONSOLE__ = {
    refreshSummaryFromApp,
    updateIntegrityFromDom,
  };
})();
