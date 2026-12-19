/* Consensus redesign wiring: 3-control rail proxies to EXISTING controls
   (dispatches input/change on the real element, so PlaybackMixer/Live-Mix
   contracts are untouched and sliders never trigger ML), 3 help popovers,
   8-article Guide drawer, hold-to-compare via existing A/B buttons. */
(function () {
  'use strict';
  if (document.getElementById('vipConsensusRail')) return;
  var GUIDE = [
    ['Reading the spectrogram', 'Time runs left to right, pitch bottom to top. Bright ridges are voice harmonics; dashed hum lines mark 50/60 Hz mains interference. Labels, not color alone, identify Original vs Processed.'],
    ['Loudness-matched A/B', 'Compare at the same playhead with matched loudness, so louder never masquerades as better. Hold Compare to hear Original; release to return.'],
    ['Stems are live-mix only', 'Voice and Removed lanes remix already-separated stems. Mute, solo, gain and per-stem WAV export never re-run ML inference.'],
    ['Engineer Precision Rack', 'Input, Hum, Spectral, Dynamics, Voice and Output groups preserve every parameter. Search finds a control; Modified only shows what you changed.'],
    ['Diagnostics', 'Engine, model, provider and fallback state live here, secondary to the signal. Unknown data stays unknown.'],
    ['Local processing', 'Audio is processed on this device. No cloud upload, no telemetry. Clear revokes object URLs and wipes local stems.'],
    ['Export', 'Export flushes the live mix you hear into a valid WAV. Dither applies only at integer bit-depth reduction.'],
    ['Keyboard & mobile', 'Play and A/B stay pinned; the rail becomes a bottom sheet. Targets are at least 44px and every control is keyboard reachable.']
  ];
  var HELP = {
    mode: 'Mode picks the processing profile/preset. It sets defaults; your locked controls stay locked.',
    hum: 'Hum Gate sets where the gate closes on quiet passages and mains hum. Lower protects soft consonants; higher cleans pauses. Live-mix only — no ML re-run.',
    isolation: 'Isolation rebalances the clean voice stem against the removed background after one separation. Live-mix only — no ML re-run.'
  };
  function realInput(id) {
    return document.getElementById(id) ||
      document.querySelector('[data-slider-id="' + id + '"] input[type="range"]') ||
      document.querySelector('[data-slider-id="' + id + '"] input');
  }
  function proxy(range, targetId) {
    var sync = function () {
      var t = realInput(targetId); if (!t) return;
      range.min = t.min; range.max = t.max; range.step = t.step || 1;
      if (document.activeElement !== range) range.value = t.value;
      range.disabled = !!t.disabled;
    };
    range.addEventListener('input', function () {
      var t = realInput(targetId); if (!t) return;
      t.value = range.value;
      t.dispatchEvent(new Event('input', { bubbles: true }));
      t.dispatchEvent(new Event('change', { bubbles: true }));
    });
    sync(); setInterval(sync, 1500);
  }
  var isEngineer = !!document.getElementById('presetSel');
  var rail = document.createElement('aside');
  rail.id = 'vipConsensusRail'; rail.className = 'vip-consensus-rail';
  rail.setAttribute('aria-label', 'Isolation controls'); rail.dataset.sheet = 'peek';
  rail.innerHTML =
    '<div class="vip-dock-head"><h2>Isolate</h2>' +
    '<span class="vip-mode-row"><span class="vip-mode-chip" id="vipConsensusModeChip" aria-label="Current preset"></span>' +
    '<button type="button" class="vip-help-btn" data-help="mode" aria-label="About Mode">?</button></span>' +
    '<button type="button" class="vip-dock-process-btn" id="vipConsensusProcess" disabled>Process</button>' +
    '<button type="button" id="vipConsensusSheet" aria-expanded="false" aria-controls="vipConsensusDockBody">Expand</button></div>' +
    '<div class="vip-dock-body" id="vipConsensusDockBody">' +
    '<div><label>Hum Gate <button type="button" class="vip-help-btn" data-help="hum" aria-label="About Hum Gate">?</button></label>' +
    '<input type="range" id="vipConsensusHum" aria-label="Hum Gate"></div>' +
    '<div><label>Isolation <button type="button" class="vip-help-btn" data-help="isolation" aria-label="About Isolation">?</button></label>' +
    '<input type="range" id="vipConsensusIso" aria-label="Isolation"></div>' +
    '<button type="button" id="vipConsensusHold" aria-pressed="false">Hold to compare Original</button>' +
    '<button type="button" id="vipConsensusGuideBtn" aria-expanded="false">Diagnostics &amp; Guide</button></div>';
  document.body.appendChild(rail);

  /* Read-only chip mirrors the ONE main preset/outcome control */
  var modeChip = rail.querySelector('#vipConsensusModeChip');
  var modeTarget = document.getElementById(isEngineer ? 'presetSel' : 'modelSelect') ||
                   document.getElementById('presetSelect');
  function syncChip() {
    if (!modeTarget) { modeChip.textContent = 'Preset'; return; }
    var opt = modeTarget.options && modeTarget.options[modeTarget.selectedIndex];
    modeChip.textContent = opt ? opt.textContent.trim() : modeTarget.value;
  }
  if (modeTarget) modeTarget.addEventListener('change', syncChip);
  syncChip(); setInterval(syncChip, 1500);

  proxy(rail.querySelector('#vipConsensusHum'), isEngineer ? 'gateThresh' : 'noiseReductionSlider');
  proxy(rail.querySelector('#vipConsensusIso'), isEngineer ? 'voiceIso' : 'voiceLevelSlider');

  var hold = rail.querySelector('#vipConsensusHold');
  var abBtn = document.getElementById('tpAB');
  var origBtn = document.getElementById('compareOriginalBtn');
  var cleanBtn = document.getElementById('compareCleanedBtn');
  function holdStart(e) { e.preventDefault(); hold.setAttribute('aria-pressed', 'true');
    if (abBtn && !abBtn.disabled) abBtn.click(); else if (origBtn && !origBtn.disabled) origBtn.click(); }
  function holdEnd() { if (hold.getAttribute('aria-pressed') !== 'true') return;
    hold.setAttribute('aria-pressed', 'false');
    if (abBtn && !abBtn.disabled) abBtn.click(); else if (cleanBtn && !cleanBtn.disabled) cleanBtn.click(); }
  hold.addEventListener('pointerdown', holdStart);
  hold.addEventListener('pointerup', holdEnd);
  hold.addEventListener('pointerleave', holdEnd);
  hold.addEventListener('keydown', function (e) { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) holdStart(e); });
  hold.addEventListener('keyup', holdEnd);

  var drawer = document.createElement('section');
  drawer.id = 'vipConsensusGuide'; drawer.className = 'vip-guide-drawer'; drawer.hidden = true;
  drawer.setAttribute('aria-label', 'Diagnostics and guide');
  drawer.innerHTML = '<h3>Diagnostics &amp; Guide</h3><button type="button" id="vipGuideClose">Close</button>' +
    GUIDE.map(function (g) { return '<article><b>' + g[0] + '</b><p>' + g[1] + '</p></article>'; }).join('');
  document.body.appendChild(drawer);
  var guideBtn = rail.querySelector('#vipConsensusGuideBtn');
  guideBtn.addEventListener('click', function () {
    drawer.hidden = !drawer.hidden;
    guideBtn.setAttribute('aria-expanded', String(!drawer.hidden));
    if (!drawer.hidden) drawer.querySelector('#vipGuideClose').focus();
  });
  drawer.querySelector('#vipGuideClose').addEventListener('click', function () {
    drawer.hidden = true; guideBtn.setAttribute('aria-expanded', 'false'); guideBtn.focus();
  });

  var sheetBtn = rail.querySelector('#vipConsensusSheet');
  function setSheet(open) {
    rail.dataset.sheet = open ? 'full' : 'peek';
    sheetBtn.setAttribute('aria-expanded', String(open));
    sheetBtn.textContent = open ? 'Collapse' : 'Expand';
  }
  sheetBtn.addEventListener('click', function () { setSheet(rail.dataset.sheet !== 'full'); });

  var pop = null;
  rail.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-help]'); if (!btn) return;
    if (pop) { pop.remove(); pop = null; return; }
    pop = document.createElement('div'); pop.className = 'vip-popover'; pop.setAttribute('role', 'note');
    pop.textContent = HELP[btn.dataset.help];
    document.body.appendChild(pop);
    var r = btn.getBoundingClientRect();
    pop.style.top = Math.max(8, Math.min(r.bottom + 6, window.innerHeight - 140)) + 'px'; pop.style.left = Math.max(8, Math.min(r.left - 240, window.innerWidth - 288)) + 'px';
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { if (pop) { pop.remove(); pop = null; } drawer.hidden = true; setSheet(false); }
  });


  function paintFill(r){var min=+r.min||0,max=+r.max||100,v=+r.value||0;r.style.setProperty('--vip-fill',((v-min)/(max-min||1)*100)+'%');}
  rail.querySelectorAll('input[type=range]').forEach(function(r){paintFill(r);r.addEventListener('input',function(){paintFill(r);});setInterval(function(){paintFill(r);},1500);});
  var procBtn=rail.querySelector('#vipConsensusProcess');
  function realProcess(){return document.getElementById('processBtn')||document.getElementById('heroCtaProcess');}
  function syncProcess(){var t=realProcess();if(t){procBtn.disabled=!!t.disabled;}
    var dur=document.getElementById('hDur');var loaded=(t&&!t.disabled)||(dur&&dur.textContent.trim()&&dur.textContent.trim()!=='--');
    if(loaded){['stat-status','hStatus'].forEach(function(id){var el=document.getElementById(id);if(el&&/^(idle|IDLE)$/.test(el.textContent.trim()))el.textContent=id==='hStatus'?'READY':'Ready — file loaded';});}}
  procBtn.addEventListener('click',function(){var t=realProcess();if(t&&!t.disabled)t.click();});
  syncProcess();setInterval(syncProcess,1000);
  document.addEventListener('pointerdown',function(e){if(pop&&!e.target.closest('.vip-popover')&&!e.target.closest('[data-help]')){pop.remove();pop=null;}},true);
  setInterval(function(){if(pop&&rail.dataset.sheet==='full'){pop.remove();pop=null;}},500);
  /* 28px logo lockup in header (existing brand asset, engineer shell) */
  var hdr = document.querySelector('.hdr-left');
  if (hdr && !hdr.querySelector('.vip-consensus-logo')) {
    var img = document.createElement('img');
    img.className = 'vip-consensus-logo'; img.alt = 'VoiceIsolate Pro logo';
    img.src = 'media/brand-banner.jpg'; hdr.prepend(img);
  }
  window.VIP_CONSENSUS = { guideCount: GUIDE.length, helpCount: Object.keys(HELP).length };
})();
