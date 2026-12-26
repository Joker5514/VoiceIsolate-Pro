/**
 * VoiceIsolate Pro — Landing Page Controller (Layer 4: Presentation)
 *
 * Reference integration of the Stem-Split & Live-Mix pipeline:
 *
 *   fileInput ─► ingestFile() ─► MLWorker ('process') ─► loadStems()
 *                                                          │
 *   sliders ─► SliderUI ─► PlaybackMixer AudioParams ◄─────┘ (play/pause)
 *
 * No microphone. No inline scripts. Inference runs exactly once per file.
 */
'use strict';

import { ingestFile, assertIngestible, isDesktopShell, pickAudioFile } from '/src/pipeline/FileIngestion.js';
import { runChunkedExtraction } from '/src/pipeline/ChunkedExtraction.js';
import { formatIngestionPlan, resolveIngestionPlan } from '/src/core/IngestionBudget.js';
import { describeTransferredChannels, ingestDecodedDetail } from '/src/core/DecodedAudio.js';
import { explainProviderReady, planStartupProviderFailure, providerLogLevel } from '/src/core/ProviderHandshake.js';
import { separateStems, warmupModels, prefetchModels } from '/src/pipeline/StemSeparation.js';
import { applyPhoneHeadCapSwitch, phoneHeadCacheSuffix } from '/src/pipeline/PhoneHeadCapSwitch.js';
import { analyzeHybridRoute, routeModeLabel } from '/src/core/HybridRoute.js';
import { createMediaTransport } from '/src/presentation/MediaTransport.js';
import { mountExplainBullets, foldParagraph, INGESTION_EXPLAINS } from '/src/presentation/ExplainBullets.js';
import { openFilePicker, primeAudioGesture, fixUploadTouchTargets, classifyClientRejection, guardSinglePicker } from '/src/presentation/UploadWiring.js';
import { PlaybackMixer } from '/src/pipeline/PlaybackMixer.js';
import { SliderUI } from '/src/presentation/SliderUI.js';
import { LANDING_PRESETS, RT_SLIDER_DEFAULTS } from '/src/core/MixCalibration.js';
import { SpeakerControls } from '/src/presentation/SpeakerControls.js';
import { mountDesktopUpdateBanner } from '/src/presentation/DesktopUpdateBanner.js';
import { classifySpeakerEvidence } from '/src/core/SpeakerUncertainty.js';
import { LandingVisualizer } from '/src/presentation/LandingVisualizer.js';
import { QuickCleanUI } from '/src/presentation/QuickCleanUI.js';
import { AnalysisInsightsUI } from '/src/presentation/AnalysisInsightsUI.js';
import { inspectQuickCleanDevice } from '/src/pipeline/QuickCleanPlan.js';
import { ComparisonLevelMatcher } from '/src/pipeline/ComparisonLevelMatch.js';
import { measureAudioBuffer, encodeReviewedWav } from '/src/pipeline/AudioReview.js';
import { isVideoSource, isImageFile, getFileInputAccept } from '/src/core/media-types.js';
import { saveExportBlob, filtersForFilename } from '/src/core/DesktopBridge.js';
import {
  exportVideoWithProcessedAudio,
  sliceAudioBufferWindowChunked,
  triggerBlobDownload,
} from '/src/pipeline/video-export.js';

import { detectSpeakers as detectSpeakersPipeline } from '/src/pipeline/SpeakerDetection.js';
import { mountLiveDiagnostics, vipLog } from '/src/diagnostics/LiveDiagnostics.js';
import { createMLWorker, initMLWorker } from '/src/pipeline/MLWorkerHost.js';
import { clearStemCache, getCachedStems, setCachedStemsAsync, stemCacheKeyAsync } from '/src/pipeline/MLStemCache.js';
import { copyFloat32Channel, createYieldBudget } from '/src/pipeline/ui-yield.js';
import { resetTimings, stageEnd, stageStart } from '/src/pipeline/PipelineTiming.js';
import { paintSeekFill, wireTransportRegion } from '/src/presentation/TransportRegionControls.js';
import {
  bindHoverBoxVisibility,
  bindTransportOpen,
  formatTransportSelection,
  guardTransportSummary,
  placeProcessButton,
  readQuickCleanStatus,
  stepSelect,
  watchTransportStatus,
} from '/src/presentation/PremiumAudioControl.js';
import { SLIDER_HINTS } from '/app/slider-map.js';
import { buildHintPanel, updateHintPanelValue } from '/app/slider-hint-ui.js';
import { bindMemoryProfileSelect } from '/src/core/UiPersistence.js';
import * as FileLibrary from '/src/core/FileLibrary.js';
import {
  beginJob,
  endJob,
  updateJob,
  cancelCurrent,
  getCurrentJobId,
  isCancellationError,
  throwIfAborted,
} from '/src/pipeline/JobController.js';
import { transportKeyAction } from '/src/core/TransportKeys.js';

// ── Unified Premium Signal-First UX (Issue #820) ──────────────────────────
// Shared state + automatic analysis + Raw/Processed/Removed
import { getAudioSessionStore } from '/src/state/audioSessionStore.js';
import { ComparisonModes } from '/src/ui/tokens/design-tokens.js';
import { runCoordinatedAutoAnalysis } from '/src/pipeline/AnalysisCoordinator.js';
import { acquireProcessingGate, isProcessingGateHeld } from '/src/pipeline/ProcessingGate.js';
import { ProcessingController } from '/src/core/audio/processing/ProcessingController.js';
import {
  guardEnhanceOutcome,
  ENHANCE_OUTCOME_ID,
} from '/src/core/EnhanceGuard.js';
import {
  buildProvenanceRecord,
  provenanceFilenameFor,
} from '/src/core/Provenance.js';
import { hashSourceBlob } from '/src/pipeline/SourceHash.js';
import { INFERENCE_REVISION, modelChainRevision, MODEL_MANIFEST } from '/src/core/ModelManifest.js';

const $ = (id) => document.getElementById(id);

/** Maps landing slider DOM ids → engineer-mode SLIDER_HINTS keys (or _custom). */
const LANDING_HINT_MAP = Object.freeze({
  noiseReductionSlider: 'nrAmount',
  voiceLevelSlider: '_voiceLevel',
  volumeSlider: 'outGain',
  eqLowSlider: 'eqBass',
  eqHighSlider: 'eqAir',
  eqLowMidSlider: 'eqLowMid',
  eqMidSlider: 'eqMid',
  eqHighMidSlider: 'eqPresence',
  highpassSlider: 'hpFreq',
  lowpassSlider: 'lpFreq',
  compThresholdSlider: 'compThresh',
  compRatioSlider: 'compRatio',
  compAttackSlider: 'compAttack',
  compReleaseSlider: 'compRelease',
  compKneeSlider: 'compKnee',
  makeupGainSlider: 'compMakeup',
  stereoWidthSlider: 'stereoWidth',
  gateThresholdSlider: 'gateThresh',
  gateRangeSlider: 'gateRange',
  gateAttackSlider: 'gateAttack',
  gateReleaseSlider: 'gateRelease',
  deEsserFreqSlider: 'deEssFreq',
  deEsserAmountSlider: '_deEsserPct',
});

const LANDING_CUSTOM_HINTS = Object.freeze({
  _voiceLevel: 'Sets how loud the isolated voice sits against the removed noise stem. Raise toward 130% when the voice feels buried after separation.',
  _deEsserPct: 'Limits how much harsh “S” and “T” sounds are pulled down in the live mix. Raise toward 40% for bright podcast mics; keep near 0% for already-smooth sources.',
});

const ui = {
  fileInput: $('fileInput'),
  uploadZone: $('uploadZone'),
  browseBtn: $('browseBtn'),
  modelSelect: $('modelSelect'),
  processBtn: $('processBtn'),
  processAvailabilityHint: $('processAvailabilityHint'),
  cancelProcessBtn: $('cancelProcessBtn'),
  landingJobStatus: $('landingJobStatus'),
  playBtn: $('playBtn'),
  pauseBtn: $('pauseBtn'),
  stopBtn: $('stopBtn'),
  rewBtn: $('landingRew'),
  fwdBtn: $('landingFwd'),
  speedSelect: $('landingSpeed'),
  speedDownBtn: $('landingSpeedDown'),
  speedUpBtn: $('landingSpeedUp'),
  muteVoiceBtn: $('muteVoiceBtn'),
  muteNoiseBtn: $('muteNoiseBtn'),
  // Live-Mix sliders: disabled in markup until stems exist, then enabled in
  // onStems() so they are never clickable-but-inert (no audio to mix yet).
  mixSliders: [
    $('noiseReductionSlider'), $('voiceLevelSlider'), $('volumeSlider'),
    $('eqLowSlider'), $('eqHighSlider'),
    // Tier-A console
    $('eqLowMidSlider'), $('eqMidSlider'), $('eqHighMidSlider'),
    $('highpassSlider'), $('lowpassSlider'),
    $('compThresholdSlider'), $('compRatioSlider'), $('compAttackSlider'),
    $('compReleaseSlider'), $('compKneeSlider'), $('makeupGainSlider'),
    $('stereoWidthSlider'),
    // Tier-B: noise gate + de-esser
    $('gateThresholdSlider'), $('gateRangeSlider'),
    $('gateAttackSlider'), $('gateReleaseSlider'),
    $('deEsserFreqSlider'), $('deEsserAmountSlider'),
  ],
  // DS StatusPill mounts here (setStatus re-renders it); the Badge and
  // LevelMeter mount points are likewise populated by landing.js.
  statusPillMount: $('statusPillMount'),
  statusText: $('statusText'),
  archBadgeMount: $('archBadgeMount'),
  outputMeterMount: $('outputMeterMount'),
  // Realtime processing indicator — DS ProcessLoader component mounts here.
  procLoaderMount: $('procLoaderMount'),
  timeReadout: $('timeReadout'),
  seekSlider: $('seekSlider'),
  loopBtn: $('loopBtn'),
  cropInBtn: $('cropInBtn'),
  cropOutBtn: $('cropOutBtn'),
  cropClearBtn: $('cropClearBtn'),
  regionBar: $('landingRegionBar'),
  presetSelect: $('presetSelect'),
  waveCanvas: $('waveCanvas'),
  specCanvas: $('specCanvas'),
  // Video preview (shown only for video uploads; muted, mixer drives the clock).
  videoCard: $('videoCard'),
  videoPlayer: $('videoPlayer'),
  speakersPanel: $('speakersPanel'),
  speakerStatus: $('speakerStatus'),
  speakerCardsGrid: $('speakerCardsGrid'),
  // Upload panel — used as the drag-and-drop target.
  uploadPanel: $('uploadPanel'),
  exportRow: $('exportRow'),
  downloadBtn: $('downloadBtn'),
  saveDriveBtn: $('saveDriveBtn'),
  openDriveBtn: $('openDriveBtn'),
  downloadStatus: $('downloadStatus'),
};

let mixer = null;
let sliderUI = null;
let speakerControls = null;
let visualizer = null;
let worker = null;
let workerReadyPromise = null;
let resolveWorkerReady = null;
let rejectWorkerReady = null;
let workerReadyTimer = null;
/** @type {ReturnType<typeof import('/src/presentation/TargetSpeakerUI.js').mountTargetSpeakerUI>|null} */
let targetSpeakerUi = null;

let ingested = null;
let chunkedExportFile = null;
let pendingMediaFrac = 0;
const mediaTransport = createMediaTransport({
  onEnded() {
    if (ingested?.duration) writeTimeReadout(0, mediaTransport.duration() || ingested.duration);
  },
});
/** @type {File|Blob|null} original upload retained for video remux export */
let sourceFile = null;
let requestSeq = 0;
/** True once the first chunked window has been published as a preview. */
let firstWindowPublished = false;
/** Aborts the in-flight speaker detection when its request goes stale. */
let speakerDetectAbort = null;
/** True while a stems result is being installed (cooperative copies). */
let stemsInstalling = false;
let ingestSeq = 0;
let ingestInFlight = false;
let processingInFlight = false;
let downloadInFlight = false;
/** Last preflight verdict, cached so every Process-button refresh agrees. */
let lastPreflightAvailable = false;
let hasProcessed = false;
/** Edge trigger: scroll the phone export control into view once per ready flip. */
let exportScrollArmed = true;
let processPlan = null;
let processWatch = null;
let lastProcessProgress = 0;
/** Last diag progress milestone logged (0/25/50/75/100), per Process run. */
let lastLoggedProgressMilestone = -1;
let processStartedAt = 0;
const PROCESS_STALL_MS = 45000;
const MODEL_LOAD_MAX_MS = 180000;
let lastRealProgress = 0;
// A backgrounded tab or a locked Android screen pauses timers and the worker;
// on return, give the job a fresh stall window instead of failing it at once.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && processingInFlight) lastProcessProgress = lastRealProgress = Date.now();
});
// Instant A/B: the original is a sample-aligned PlaybackMixer lane beside the
// processed graph; Raw / Processed / Removed are gain crossfades on the one
// transport. Level matching runs in the background and never gates a switch.
let comparisonSeq = 0;          // bumps whenever stems or the source change
let comparisonReady = false;    // Raw lane installed for the current stems
let comparisonEngaged = false;  // a side was picked: matched trims apply
let comparisonGains = null;     // last { original, cleaned, matched }
let comparisonReferenceFor = null; // ingested source the Raw lane was built from
let levelMatcher = null;
let levelMatchTimer = null;
let levelMatchAbort = null;
const LEVEL_MATCH_DEBOUNCE_MS = 500;
const COMPARE_BUTTONS = Object.freeze({ original: 'compareOriginalBtn', processed: 'compareCleanedBtn', removed: 'compareRemovedBtn' });
let preflightSeq = 0;
const quickClean = new QuickCleanUI();

// Unified session + processing controller for Raw/Processed/Removed
const sessionStore = getAudioSessionStore();
const processingController = new ProcessingController(sessionStore);
try { window.__vipProcessingController = processingController; } catch {}
// Expose session store for premium module
try { window.__vipSessionStore = sessionStore; } catch {}

// ── VIP-005: Enhance Speech suitability guard (src/core/EnhanceGuard.js) ──
// DeepFilterNet3 is measurably catastrophic on whisper-flagged content
// (pinned quality fixtures: whisper-clean/enhance SI-SDR out −16.5 dB). The
// default outcome never applies it; this guard keeps it from being applied to
// unsuitable content without an informed, explicit, reversible user choice.
const enhanceGuard = { analysis: null, warned: false, overridden: false, suppress: false };

function resetEnhanceGuard() {
  enhanceGuard.analysis = null;
  enhanceGuard.warned = false;
  enhanceGuard.overridden = false;
}

function noteEnhanceHazard(message) {
  enhanceGuard.warned = true;
  setStatus(message, 'active');
  if (ui.modelSelect) ui.modelSelect.title = message;
}

/**
 * Evaluate the selected outcome against the latest analysis. When Enhance
 * Speech is selected but the analysis matches a reproduced failure class
 * (whisper-dominant, low SNR, sparse speech), the selection is switched to
 * the conservative fallback with an explanation — unless the user already
 * re-selected Enhance Speech after seeing that explanation (explicit
 * override, honored with an advisory notice).
 */
function applyEnhanceGuard() {
  if (enhanceGuard.suppress) return null;
  const verdict = guardEnhanceOutcome(ui.modelSelect.value, enhanceGuard.analysis, {
    explicit: enhanceGuard.overridden,
  });
  if (!verdict.verdict) return null;
  if (verdict.changed) {
    enhanceGuard.suppress = true; // programmatic .value= never fires 'change', belt anyway
    ui.modelSelect.value = verdict.outcome;
    enhanceGuard.suppress = false;
    enhanceGuard.overridden = false;
    noteEnhanceHazard(`${verdict.message} Switched to “Clean Speech”. Choose “Enhance Speech” again to apply it anyway.`);
    void refreshPreflight();
  } else if (verdict.message) {
    noteEnhanceHazard(verdict.message);
  }
  return verdict.verdict;
}
/** Lazy-initialised analysis insights panel (post-stem, non-blocking). */
let analysisInsights = null;
function getAnalysisInsights() {
  if (!analysisInsights) {
    const container = document.getElementById('sourceConfidencePanel');
    if (container) analysisInsights = new AnalysisInsightsUI(container);
  }
  return analysisInsights;
}

/**
 * One authority for the Landing Process button and its explanation.
 * Every state transition updates both together.
 */
function refreshProcessAvailability(overrides = {}) {
  const state = {
    available: lastPreflightAvailable,
    workerPresent: worker !== null,
    ingested: Boolean(ingested),
    ingestInFlight,
    processingInFlight,
    stemsInstalling,
    downloadInFlight,
    ...overrides,
  };

  const disabled = state.disabled ?? (
    (!state.available && state.workerPresent) ||
    !state.ingested ||
    state.ingestInFlight ||
    state.processingInFlight ||
    state.stemsInstalling ||
    state.downloadInFlight
  );

  if (ui.processBtn) {
    ui.processBtn.disabled = disabled;
  }

  let text;
  if (state.processingInFlight) {
    text = 'Processing your audio — please wait.';
  } else if (state.ingestInFlight) {
    text = 'Decoding your recording — please wait.';
  } else if (state.stemsInstalling) {
    text = 'Installing stems — please wait.';
  } else if (state.downloadInFlight) {
    text = 'Preparing your download — please wait.';
  } else if (!state.available && state.workerPresent) {
    text = 'The selected model is not available on this device — try another model.';
  } else if (!state.ingested) {
    text = 'Import a supported recording to enable processing.';
  } else {
    text = 'Ready — process your recording.';
  }

  if (ui.processAvailabilityHint) {
    ui.processAvailabilityHint.textContent = text;
  }
}

async function refreshPreflight() {
  const seq = ++preflightSeq;
  const device = await inspectQuickCleanDevice();
  if (seq !== preflightSeq) return;
  const available = quickClean.preflight(device, ingested);
  lastPreflightAvailable = available;
  ui.modelSelect.disabled = !['wasm', 'webgpu'].includes(quickClean.backend) || processingInFlight || ingestInFlight;
  refreshProcessAvailability({
    available,
    workerPresent: worker !== null,
    ingested: Boolean(ingested),
  });
}

function clearProcessWatch() { clearInterval(processWatch); processWatch = null; }

function setComparisonStatus(text) {
  const status = $('comparisonStatus');
  if (status) status.textContent = text;
}

/** Paint Raw / Processed / Removed from the mixer's actual lane state. */
function paintComparisonButtons() {
  const mode = comparisonReady && mixer?.getComparisonMode ? mixer.getComparisonMode() : null;
  for (const [lane, id] of Object.entries(COMPARE_BUTTONS)) {
    const button = $(id);
    if (!button) continue;
    button.disabled = !comparisonReady || (lane === 'removed' && !mixer?.noiseBuffer);
    button.setAttribute('aria-pressed', String(mode === lane));
  }
}

/** Stems are gone or being replaced: A/B is unavailable until they land. */
function resetComparison({ dropReference = false } = {}) {
  comparisonSeq += 1;
  comparisonReady = false;
  comparisonEngaged = false;
  comparisonGains = null;
  clearTimeout(levelMatchTimer);
  levelMatchTimer = null;
  levelMatchAbort?.abort();
  levelMatchAbort = null;
  if (mixer?.setComparisonMode) {
    mixer.setComparisonMode('processed');
    mixer.setComparisonLevels({ processed: 1, original: 1, removed: 1 });
    if (dropReference) { mixer.setComparisonReference(null); comparisonReferenceFor = null; }
  }
  paintComparisonButtons();
  setComparisonStatus('');
}

function applyComparisonLevels() {
  if (!mixer?.setComparisonLevels) return;
  const g = comparisonEngaged && comparisonGains?.matched ? comparisonGains : null;
  mixer.setComparisonLevels({ original: g ? g.original : 1, processed: g ? g.cleaned : 1, removed: 1 });
}

/**
 * Called once stems are installed: build the Raw lane (cooperative copy of the
 * immutable upload, reused across re-Process of the same file), enable A/B at
 * once, then level-match in the background.
 */
async function armComparison(isCurrent) {
  const seq = ++comparisonSeq;
  const source = ingested;
  if (!mixer?.setComparisonReferenceAsync || !source?.channelData?.length) return;
  try {
    if (comparisonReferenceFor !== source || !mixer.hasComparisonReference()) {
      mixer.setComparisonReference(null);
      const ref = await mixer.setComparisonReferenceAsync(source.channelData, source.sampleRate || mixer.ctx.sampleRate);
      if (!ref) return;
      comparisonReferenceFor = source;
    }
    if (seq !== comparisonSeq || !isCurrent() || !hasProcessed) return;
    comparisonReady = true;
    mixer.setComparisonMode('processed');
    applyComparisonLevels();
    paintComparisonButtons();
    setComparisonStatus('A/B ready: switch Raw, Processed or Removed any time (X toggles Raw/Processed). Matching levels in the background…');
    scheduleLevelMatch(0);
  } catch (err) {
    if (seq !== comparisonSeq) return;
    console.warn('[VIP][landing] A/B reference failed', err);
    setComparisonStatus(`A/B unavailable: ${err.message}. Your mix is unchanged.`);
  }
}

/** The mix changed: A/B stays live; re-match levels once the edits settle. */
function scheduleLevelMatch(delay = LEVEL_MATCH_DEBOUNCE_MS) {
  if (!comparisonReady) return;
  clearTimeout(levelMatchTimer);
  levelMatchAbort?.abort();
  levelMatchAbort = null;
  if (delay > 0 && comparisonGains) setComparisonStatus('Mix changed. A/B stays live; re-matching levels in the background…');
  levelMatchTimer = setTimeout(() => { levelMatchTimer = null; void runLevelMatch(); }, delay);
}

async function runLevelMatch() {
  if (!comparisonReady || !mixer) return;
  const seq = comparisonSeq;
  const ctl = new AbortController();
  levelMatchAbort = ctl;
  try {
    sliderUI?.flush();
    levelMatcher ||= new ComparisonLevelMatcher(mixer);
    const gains = await levelMatcher.match(mixer.getComparisonReference(), { signal: ctl.signal });
    if (seq !== comparisonSeq || ctl.signal.aborted) return;
    comparisonGains = gains;
    applyComparisonLevels();
    setComparisonStatus(gains.matched
      ? 'Average level matched (RMS, attenuation only, with peak headroom). Raw, Processed and Removed share one timeline and switch instantly; Removed lets you audition what was removed.'
      : 'One side is silent or nearly silent; level matching is unavailable. A/B still switches instantly without normalization. Check Removed to detect speech destruction.');
  } catch (err) {
    if (ctl.signal.aborted || isCancellationError(err) || seq !== comparisonSeq) return;
    console.warn('[VIP][landing] level matching failed', err);
    setComparisonStatus(`Level matching unavailable: ${err.message}. A/B still switches instantly (unmatched).`);
  } finally {
    if (levelMatchAbort === ctl) levelMatchAbort = null;
  }
}

/**
 * Switch the audible lane. A crossfade on the running transport: the playhead,
 * loop and crop are untouched. Buttons start playback when paused; X does not.
 * @param {'original'|'processed'|'removed'} lane
 */
async function selectComparison(lane, { autoplay = true } = {}) {
  if (chunkedExportFile && ingested?.strategy === 'chunked' && !mixer?.cleanBuffer) {
    if (lane === 'removed') {
      setStatus('The removed stem was not kept. A second full-length copy would exceed this memory plan.', 'warn');
      return false;
    }
    const src = lane === 'processed' ? chunkedExportFile : sourceFile;
    const keep = mediaTransport.currentTime() || pendingMediaFrac * (ingested.duration || 0);
    const playing = mediaTransport.isPlaying();
    mixer?.stop();
    await mediaTransport.use(src, lane === 'processed' ? 'processed' : 'original');
    mediaTransport.seek(keep);
    if (playing || autoplay) await mediaTransport.play();
    return true;
  }
  if (!comparisonReady || !mixer) return false;
  comparisonEngaged = true;
  applyComparisonLevels();
  if (!mixer.setComparisonMode(lane)) return false;
  paintComparisonButtons();
  const modeMap = { original: ComparisonModes.RAW, processed: ComparisonModes.PROCESSED, removed: ComparisonModes.REMOVED };
  sessionStore.setComparisonMode(modeMap[lane]);
  if (autoplay && !mixer.isPlaying() && ui.playBtn && !ui.playBtn.disabled) ui.playBtn.click();
  return true;
}

/** X / the A/B Switch: Raw ↔ Processed (Removed → Raw). Never starts playback. */
function toggleComparison() {
  if (!comparisonReady || !mixer) return false;
  const next = mixer.getComparisonMode() === 'original' ? 'processed' : 'original';
  void selectComparison(next, { autoplay: false });
  return true;
}

function failProcessing(error) {
  // Terminal diag: Dec 26 stems log ended at ort.provider with no outcome
  // line — failure/success were never logged, so a stall was indistinguishable
  // from a finished-but-unseen result.
  vipLog('error', 'process.failed', { message: String(error?.message || error || 'unknown') });
  clearProcessWatch();
  releaseProcessingGateHold();
  processingInFlight = false;
  hasProcessed = false;
  const jobId = window.__vipLandingJobId;
  if (jobId) endJob(jobId, 'error', error);
  window.__vipLandingJobId = null;
  hideSpinner();
  quickClean.setState('error', `Processing failed: ${error.message || error}. Your source file is unchanged. Retry Process; if model loading fails, reconnect or clear the model cache.`);
  setStatus('Processing failed — source unchanged; retry Process.', 'error');
  ui.fileInput.disabled = false;
  ui.modelSelect.disabled = false;
  resetComparison();
  updateDownloadButton();
  void refreshPreflight();
}

let currentJobLabel = 'Separating stems…';
/** Object URL backing the <video> preview; revoked when a new file loads. */
let videoUrl = null;
/** Latest `.viprovenance.json` sidecar generated for the most recent export. */
let lastProvenance = null;



function setStatus(msg, cls = '') {
  renderStatusPill(STATE_FOR_CLS[cls] || 'pending', msg);
  const legacy = ui.statusText || document.getElementById('statusText');
  if (legacy) legacy.textContent = msg;
  const preview = document.getElementById('signalPreviewState');
  if (preview) {
    const text = String(msg || '');
    let state = 'idle';
    let label = 'Idle';
    if (cls === 'error' || /fail|error/i.test(text)) { state = 'error'; label = 'Error'; }
    else if (/Stems ready/i.test(text)) { state = 'ready'; label = 'Ready'; }
    else if (/separat|process|decode|load/i.test(text)) { state = 'busy'; label = 'Processing'; }
    preview.dataset.state = state;
    preview.textContent = label;
    preview.classList.toggle('ps-chip--ok', state === 'ready');
    preview.classList.toggle('ps-chip--process', state === 'error');
  }
}

function fmtTime(s) {
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
}

let timeReadoutMissingLogged = false;

/** Transport clock. A missing readout is a UI defect, not a failed import. */
function writeTimeReadout(cur, dur) {
  if (!ui.timeReadout) {
    if (!timeReadoutMissingLogged) {
      timeReadoutMissingLogged = true;
      console.warn('[VIP][landing] time readout is missing; duration stays in the status line');
    }
    return;
  }
  ui.timeReadout.textContent = `${fmtTime(cur)} / ${fmtTime(dur)}`;
}

function setSpeakerStatus(text) {
  if (!ui.speakerStatus) {
    console.warn('[VIP][landing] speaker status is missing:', text);
    return;
  }
  ui.speakerStatus.textContent = text;
}

// ─── Processing indicator (DS ProcessLoader component) ───────────────────────

// Design-system namespace populated by _ds_bundle.js (classic script, loads
// before this module so the reference is valid at module init time).
const DS = window.VoiceIsolateProDesignSystem_38f745;

// Map the legacy status classes ('', 'warn', 'error', 'active') to the DS
// StatusPill's data-state values.
const STATE_FOR_CLS = { '': 'pending', warn: 'warn', error: 'error', active: 'active' };

/** Render the DS StatusPill into the status row (falls back to dot + text). */
function renderStatusPill(state, msg) {
  const mount = ui.statusPillMount;
  if (!mount) return;
  if (DS && DS.StatusPill) {
    try {
      const el = DS.StatusPill({ state, children: msg });
      if (el instanceof Node) { mount.replaceChildren(el); return; }
    } catch (err) {
      console.warn('[VIP] StatusPill render error:', err);
    }
  }
  // Graceful fallback when the DS bundle is unavailable.
  const dot = document.createElement('span');
  dot.className = `status-dot${state === 'pending' ? '' : ` ${state}`}`;
  const txt = document.createElement('span');
  txt.textContent = msg;
  mount.replaceChildren(dot, txt);
}

/** Swap the static header text badge for the DS Badge component when present. */
function mountBadge() {
  const mount = ui.archBadgeMount;
  if (!mount || !(DS && DS.Badge)) return; // fallback: the static .arch-badge text
  try {
    const el = DS.Badge({ variant: 'accent', dot: true, children: 'STEM-SPLIT & LIVE-MIX' });
    if (el instanceof Node) { mount.classList.remove('arch-badge'); mount.replaceChildren(el); }
  } catch (err) {
    console.warn('[VIP] Badge render error:', err);
  }
}

const PROC_STAGES = [
  { id: 'decode',   label: 'Decode'   },
  { id: 'resample', label: 'Resample' },
  { id: 'load',     label: 'Load model' },
  { id: 'separate', label: 'Separate' },
  { id: 'export',   label: 'Export' },
];

const STAGE_INDEX = Object.freeze({
  decode: 0,
  resample: 1,
  load: 2,
  separate: 3,
  export: 4,
});

/** Unified 0–100% weights: decode → resample → model load → inference → export. */
const PIPELINE_WEIGHTS = Object.freeze({
  decode: [0, 12],
  resample: [12, 20],
  load: [20, 35],
  separate: [35, 95],
  export: [0, 100],
});

let _procState = { active: 0, progress: 0 };
let _procRendered = null;
/** Aborts the current import's automatic analysis when a new file arrives. */
let autoAnalysisAbort = null;
/**
 * Release handle for the processing gate held by the current Process run.
 * While held, import auto-analysis/speaker work parks and decorative visual
 * loops pause (ProcessingGate.js); released when stems are installed,
 * processing fails, or the run is cancelled.
 */
let releaseGateHold = null;
function holdProcessingGate() {
  if (!releaseGateHold) releaseGateHold = acquireProcessingGate();
}
function releaseProcessingGateHold() {
  const release = releaseGateHold;
  releaseGateHold = null;
  release?.();
}
let _procRenderRAF = 0;
let _procFallbackEl = null;

function mapPipelinePercent(stage, localPercent = 0) {
  const w = PIPELINE_WEIGHTS[stage];
  if (!w) return Math.max(0, Math.min(100, Math.round(localPercent)));
  const pct = w[0] + (Math.max(0, Math.min(100, localPercent)) / 100) * (w[1] - w[0]);
  return Math.max(0, Math.min(100, Math.round(pct)));
}

function scheduleProcRender() {
  if (_procRenderRAF) return;
  _procRenderRAF = requestAnimationFrame(() => {
    _procRenderRAF = 0;
    _renderProcLoader();
  });
}

function setProcStage(stage, localPercent = 0, statusLabel, { updateJobLabel = true } = {}) {
  const idx = STAGE_INDEX[stage] ?? 0;
  _procState = { active: idx, progress: mapPipelinePercent(stage, localPercent) };
  ui.procLoaderMount.hidden = false;
  setLandingCancelVisible(true);
  if (statusLabel) {
    if (updateJobLabel) currentJobLabel = statusLabel;
    setStatus(statusLabel, 'warn');
  }
  const jobId = getCurrentJobId();
  if (jobId) updateJob(jobId, statusLabel || stage, _procState.progress);
  if (ui.landingJobStatus) {
    ui.landingJobStatus.hidden = false;
    ui.landingJobStatus.textContent = statusLabel
      ? `${statusLabel} · ${_procState.progress}%`
      : `Processing… ${_procState.progress}%`;
  }
  scheduleProcRender();
}

function setLandingCancelVisible(visible) {
  if (!ui.cancelProcessBtn) return;
  ui.cancelProcessBtn.hidden = !visible;
  ui.cancelProcessBtn.disabled = !visible;
}

function cancelLandingJob() {
  quickClean.setState('cancelling', 'Stopping safely… Your source file is unchanged.');
  cancelCurrent('user');
  requestSeq += 1;
  speakerDetectAbort?.abort();
  ingestSeq += 1;
  if (worker && processingInFlight) { worker.terminate(); worker = null; quickClean.setBackend('probing'); }
  clearProcessWatch();
  releaseProcessingGateHold();
  processingInFlight = false;
  ingestInFlight = false;
  hideSpinner();
  ui.fileInput.disabled = false;
  ui.modelSelect.disabled = false;
  window.__vipLandingJobId = null;
  setStatus('Cancelled — ready to retry', 'active');
  quickClean.setState(hasProcessed ? 'processed' : ingested ? 'ready' : 'empty',
    'Cancelled. Your source file is unchanged. Retry Process or choose another file.');
  updateDownloadButton();
  if (!worker) { try { getWorker(); } catch (err) { failProcessing(err); } }
  void refreshPreflight();
}

function _renderProcLoader() {
  const mount = ui.procLoaderMount;
  if (!mount) return;
  // Progress events outnumber visible changes; rebuilding the loader subtree
  // for an identical state was a full DOM + style pass per frame.
  if (_procRendered && _procRendered.active === _procState.active
    && _procRendered.progress === _procState.progress && mount.firstChild) return;
  _procRendered = { ..._procState };
  if (DS && DS.ProcessLoader) {
    try {
      mount.innerHTML = '';
      const el = DS.ProcessLoader({
        stages: PROC_STAGES,
        active: _procState.active,
        progress: _procState.progress,
      });
      if (el instanceof Node) mount.appendChild(el);
      _procFallbackEl = null;
      return;
    } catch (err) {
      console.warn('[VIP] ProcessLoader render error:', err);
    }
  }
  if (!_procFallbackEl || !_procFallbackEl.isConnected) {
    mount.innerHTML = '';
    _procFallbackEl = document.createElement('div');
    _procFallbackEl.style.cssText = 'padding:10px 0;color:var(--text-2);font:var(--fw-medium) var(--fs-sm)/1 var(--font-ui)';
    mount.appendChild(_procFallbackEl);
  }
  const stage = PROC_STAGES[_procState.active];
  _procFallbackEl.textContent = stage
    ? `${stage.label}… ${_procState.progress}%`
    : `Processing… ${_procState.progress}%`;
}

/**
 * Show the ProcessLoader. `indeterminate` is accepted for call-site compat
 * (decode/resample have no known duration); the scan-bar animation always
 * runs so the UI remains active throughout.
 */
function showSpinner(stage, { indeterminate: _indeterminate = false } = {}) {
  const key = stage.toLowerCase().includes('resamp') ? 'resample' : 'decode';
  setProcStage(key, _indeterminate ? 5 : 50, stage);
}

/** Map inference-local percent into the unified pipeline bar. */
function setProgress(percent) {
  const pct = Math.max(0, Math.min(100, Math.round(percent)));
  setProcStage('separate', pct, currentJobLabel);
}

function hideSpinner() {
  ui.procLoaderMount.hidden = true;
  setLandingCancelVisible(false);
  if (ui.landingJobStatus && !processingInFlight && !downloadInFlight) {
    ui.landingJobStatus.hidden = true;
  }
  if (_procRenderRAF) {
    cancelAnimationFrame(_procRenderRAF);
    _procRenderRAF = 0;
  }
}

// ─── Video preview (picture in sync with processed audio) ────────────────────

/** Treat as video by MIME type, or by container extension when MIME is absent. */
function isVideoFile(file) {
  return isVideoSource(file);
}

function loadVideo(file) {
  clearVideo();
  if (!ui.videoPlayer || !ui.videoCard) return;
  videoUrl = URL.createObjectURL(file);
  const v = ui.videoPlayer;
  v.muted = true; // audio always comes from the Web Audio mixer
  // Reveal only once the element can actually paint a frame, so we never flash
  // an empty black box; drop the preview if the container's video track can't
  // be displayed (audio-only processing still works).
  v.onloadedmetadata = () => {
    // Prefer videoWidth so pure-audio .webm with a video MIME still hides.
    if ((v.videoWidth || 0) > 0 || (v.readyState || 0) >= 1) {
      ui.videoCard.hidden = false;
    }
  };
  v.onerror = () => clearVideo();
  v.src = videoUrl;
  try { v.load(); } catch { /* best-effort */ }
}

function clearVideo() {
  if (!videoUrl && (!ui.videoCard || ui.videoCard.hidden)) return; // nothing loaded
  const v = ui.videoPlayer;
  if (!v) {
    videoUrl = null;
    return;
  }
  // Detach handlers first: removeAttribute('src') + load() fires a spurious
  // 'error' during teardown, which would otherwise re-enter clearVideo.
  v.onloadedmetadata = null;
  v.onerror = null;
  try { v.pause(); } catch { /* not playing */ }
  v.removeAttribute('src');
  try { v.load(); } catch { /* reset is best-effort */ }
  if (ui.videoCard) ui.videoCard.hidden = true;
  if (videoUrl) { URL.revokeObjectURL(videoUrl); videoUrl = null; }
}

function hasVideo() { return Boolean(videoUrl) && ui.videoCard && !ui.videoCard.hidden; }

function updateDownloadButton() {
  const ready = hasProcessed && Boolean(mixer?.cleanBuffer);
  const busy = downloadInFlight || processingInFlight || ingestInFlight;
  for (const control of [...ui.mixSliders, ui.presetSelect, ui.muteVoiceBtn, ui.muteNoiseBtn]) {
    if (!control) continue;
    const off = !ready || busy;
    control.disabled = off;
    control.setAttribute('aria-disabled', off ? 'true' : 'false');
  }
  if (ui.exportRow) ui.exportRow.hidden = !ready;
  if (ui.downloadBtn) {
    ui.downloadBtn.disabled = !ready || downloadInFlight || processingInFlight;
    ui.downloadBtn.textContent = 'Export mix as WAV';
  }
  if (!ready) exportScrollArmed = true;
  if (ready && exportScrollArmed && !ui.exportRow?.hidden
    && window.matchMedia?.('(max-width: 480px)')?.matches) {
    // Once per Process completion — updateDownloadButton also runs on slider,
    // preset, and download-state changes, which must not yank the scroll back.
    exportScrollArmed = false;
    ui.downloadBtn?.scrollIntoView({ block: 'center', inline: 'nearest' });
  }
  const videoButton = $('downloadVideoBtn');
  if (videoButton) {
    videoButton.hidden = !sourceFile || !isVideoFile(sourceFile);
    videoButton.disabled = !ready || downloadInFlight || processingInFlight;
  }
  const provButton = $('downloadProvenanceBtn');
  if (provButton) {
    const hasProv = ready && Boolean(lastProvenance?.record);
    provButton.hidden = !hasProv;
    provButton.disabled = !hasProv || downloadInFlight || processingInFlight;
  }
  if (ui.saveDriveBtn) {
    ui.saveDriveBtn.disabled = !ready || downloadInFlight || processingInFlight;
  }
}

function downloadLastProvenance() {
  if (!lastProvenance?.blob || !lastProvenance?.filename) return false;
  triggerBlobDownload(lastProvenance.blob, lastProvenance.filename);
  setDownloadHint(`Integrity record downloaded: ${lastProvenance.filename} (local SHA-256 record only — not legal certification or signature).`);
  return true;
}

function setDownloadHint(msg) {
  if (ui.downloadStatus) ui.downloadStatus.textContent = msg || '';
}

function paintDriveConfigNote(report) {
  // Do not inject new nodes — that would shift the upload/export layout.
  // Flag-off hides the buttons; flag-on leaves a short status in downloadStatus only when the user acts.
  const slot = document.getElementById('downloadStatus');
  if (!slot || !report?.configured) return;
  if (report.message && !slot.textContent) slot.textContent = report.message;
}

async function showDriveConfigStatus() {
  try {
    const { loadDriveClientConfig, applyDriveFeatureFlag } = await import('/src/core/GoogleDriveBridge.js');
    const report = await loadDriveClientConfig();
    applyDriveFeatureFlag(report);
  } catch {
    // Unconfigured: buttons stay hidden (they ship with the hidden attribute).
  }
}

async function onOpenFromDrive() {
  try {
    const { openMediaFileFromDrive, loadDriveClientConfig, applyDriveFeatureFlag } = await import('/src/core/GoogleDriveBridge.js');
    const driveReport = await loadDriveClientConfig();
    applyDriveFeatureFlag(driveReport);
    if (!driveReport.configured) {
      return;
    }
    setStatus('Sign in to Google Drive to pick a file…', 'warn');
    const file = await openMediaFileFromDrive();
    if (!file) return;
    await ingestFrom(file);
  } catch (err) {
    if (err?.code === 'CANCELLED') {
      setStatus('Drive picker cancelled', 'active');
      return;
    }
    console.error('[VIP][landing] Drive open failed:', err);
    setStatus(err?.message || 'Google Drive open failed', 'error');
  }
}

async function onSaveToDrive() { await onDownloadProcessed({ drive: true }); }

async function onDownloadProcessed({ video = false, drive = false } = {}) {
  if (chunkedExportFile && !mixer?.cleanBuffer) {
    const base = (sourceFile?.name || ingested?.sourceName || 'export').replace(/\.[^.]+$/, '').slice(0, 80) || 'export';
    triggerBlobDownload(chunkedExportFile, `${base}-processed.wav`);
    return;
  }
  if (!hasProcessed || !mixer?.cleanBuffer || downloadInFlight || processingInFlight || ingestInFlight) return;
  downloadInFlight = true;
  updateDownloadButton();
  refreshProcessAvailability({ disabled: true });
  const job = beginJob('Export processed', { kind: 'export' });
  const signal = job.controller.signal;
  setProcStage('export', 5, 'Rendering current mix…');
  quickClean.setState('exporting', 'Rendering and validating the current mix locally…');
  try {
    sliderUI?.flush();
    const region = mixer.getCropRegion();
    // Render full duration for video remux; its existing crop path trims audio and video together.
    // −1 dBTP true-peak safety ceiling: hot presets (Whisper Boost, music under
    // Voice Clarity) are limited cleanly instead of failing the clip check.
    const full = await mixer.renderMix({ signal, safetyCeilingDb: -1, ...(video ? {} : { startSec: region.in, endSec: region.out }) });
    throwIfAborted(signal);
    const stats = await measureAudioBuffer(full, { signal });
    if (stats.clipped) throw new Error('The mix exceeds full scale. Lower Voice or Output Volume and export again.');
    let result;
    const base = (sourceFile?.name || ingested?.sourceName || 'export').replace(/\.[^.]+$/, '').slice(0, 80) || 'export';
    if (video && sourceFile && isVideoFile(sourceFile)) {
      try {
        result = await exportVideoWithProcessedAudio(sourceFile, full, {
          startSec: region.in, endSec: region.out, signal,
          // Reuse the mixer's running context: a fresh post-render context
          // can stall suspended in resume() (the frozen-at-8% export).
          audioContext: mixer.ctx || null,
          onProgress: (pct) => { throwIfAborted(signal); setProcStage('export', Math.round(pct), 'Encoding video…'); },
        });
      } catch (err) {
        if (isCancellationError(err)) throw err;
        // WAV fallback (Engineer parity): a bounded video failure — e.g.
        // the resume() timeout — still delivers the processed audio,
        // cropped to the same region the video would have used.
        console.warn('[VIP][landing] video export failed — falling back to WAV', err);
        setProcStage('export', 70, 'Video export unavailable — encoding WAV instead…');
        const cropped = mixer.ctx
          ? await sliceAudioBufferWindowChunked(mixer.ctx, full, region.in, region.out, { signal })
          : full;
        result = { blob: await encodeReviewedWav(cropped, { signal }), filename: `${base}-processed.wav` };
      }
    } else {
      setProcStage('export', 70, 'Encoding WAV locally…');
      result = { blob: await encodeReviewedWav(full, { signal }), filename: `${base}-processed.wav` };
    }
    throwIfAborted(signal);
    // ── VIP-010/VIP-011: forensic integrity sidecar (.viprovenance.json) ──
    // Source + output SHA-256, model pins, parameters, and an integrity
    // digest (an integrity RECORD — not a signature or certification).
    // Best-effort: a provenance failure never blocks the audio export.
    let provenanceReady = false;
    let builtProvenance = null;
    try {
      setProcStage('export', 85, 'Hashing files for the integrity record…');
      const [outHash, srcHash, appVersion] = await Promise.all([
        hashSourceBlob(result.blob, { signal }),
        sourceFile ? hashSourceBlob(sourceFile, { signal }) : Promise.resolve(null),
        fetch('/manifest.json').then((r) => r.json()).then((m) => m?.version || null).catch(() => null),
      ]);
      const modelIds = [...(processPlan?.modelIds || [])];
      const record = buildProvenanceRecord({
        source: sourceFile ? {
          name: sourceFile.name || null,
          sizeBytes: sourceFile.size ?? null,
          mimeType: sourceFile.type || null,
          sha256: srcHash?.hex || null,
        } : null,
        export: {
          timestamp: new Date().toISOString(),
          format: result.filename.endsWith('.mp4') ? 'mp4' : 'wav',
          options: { sampleRate: full.sampleRate, channels: full.numberOfChannels, region: { in: region.in, out: region.out } },
          output: { filename: result.filename, sizeBytes: result.blob.size, sha256: outHash.hex },
        },
        application: {
          version: appVersion,
          inferenceRevision: INFERENCE_REVISION,
          modelChainRevision: modelChainRevision(modelIds),
          modelIds,
          models: modelIds.map((id) => ({ id, sha256: MODEL_MANIFEST[id]?.sha256 || null })),
        },
        processing: {
          // DSP-01: Landing now HAS a process-time config — the plan's
          // canonical Standard config for the Clean Speech default
          // (profileId + configVersion + resolved values + substitutions),
          // or null for non-default outcomes (worker schema default).
          parameters: processPlan?.processingConfig
            ? { profileId: processPlan.processingConfig.standard?.profileId || null,
                configVersion: processPlan.processingConfig.standard?.configVersion ?? null,
                revision: processPlan.processingConfig.revision || null,
                spectral: { ...processPlan.processingConfig.spectral },
                standard: processPlan.processingConfig.standard || null }
            : null,
          operations: [{ id: 'separate', status: 'completed', detail: (processPlan?.label || null) }],
        },
      });
      const sidecarName = provenanceFilenameFor(result.filename);
      const sidecarBlob = new Blob([JSON.stringify(record, null, 2)], { type: 'application/json' });
      builtProvenance = { record, filename: sidecarName, blob: sidecarBlob };
      provenanceReady = true;
    } catch (err) {
      if (isCancellationError(err) || signal.aborted) throw err;
      console.warn('[VIP][landing] provenance sidecar unavailable (export continues)', err);
    }
    throwIfAborted(signal);
    // Primary audio/video artifact is ALWAYS delivered first; if the save is
    // cancelled or fails, no orphan sidecar is published or downloaded.
    if (drive) {
      const { saveBlobToDrive, loadDriveClientConfig, applyDriveFeatureFlag } = await import('/src/core/GoogleDriveBridge.js');
      const driveReport = await loadDriveClientConfig();
      applyDriveFeatureFlag(driveReport);
      if (!driveReport.configured) throw new Error('Google Drive is not configured. Use Export mix as WAV.');
      throwIfAborted(signal);
      // Drive's API has no abort support: disable Cancel before the explicit external file transfer.
      setLandingCancelVisible(false);
      setDownloadHint('Uploading to Google Drive…');
      await saveBlobToDrive({ blob: result.blob, filename: result.filename, mimeType: result.blob.type });
    } else if (isDesktopShell()) {
      const saved = await saveExportBlob(result.blob, { defaultName: result.filename, filters: filtersForFilename(result.filename) });
      if (saved.canceled) throw Object.assign(new Error('Cancelled'), { name: 'AbortError' });
    } else {
      triggerBlobDownload(result.blob, result.filename);
    }
    throwIfAborted(signal);
    if (provenanceReady && builtProvenance) {
      lastProvenance = builtProvenance;
      if (globalThis.__vipDiagnostics) {
        globalThis.__vipDiagnostics.lastProvenance = builtProvenance.record;
      }
    }
    const sidecarNote = provenanceReady ? ' Integrity record ready (Integrity Record .json).' : '';
    const message = drive ? `Saved to Drive: ${result.filename}.${sidecarNote}` : `Export prepared: ${result.filename}. Check your downloads or chosen folder.${sidecarNote}`;
    setDownloadHint(message);
    setStatus(message, 'active');
    quickClean.setState('exported', message);
    endJob(job.id, 'completed');
  } catch (err) {
    const cancelled = isCancellationError(err) || signal.aborted;
    const message = cancelled ? 'Export cancelled. Your source and mix are unchanged; export again when ready.'
      : `Export failed: ${err.message}. Your source and mix are unchanged.`;
    setDownloadHint(message);
    setStatus(message, cancelled ? 'active' : 'error');
    quickClean.setState(cancelled ? 'processed' : 'error', message);
    endJob(job.id, cancelled ? 'cancelled' : 'error', err);
  } finally {
    downloadInFlight = false;
    hideSpinner();
    updateDownloadButton();
    void refreshPreflight();
  }
}

/**
 * Reconcile the muted <video> to the mixer, which is the single playback clock.
 * Called after every transport action and on a periodic tick so seeks from the
 * waveform (which go straight to mixer.seek) and natural end-of-stream all stay
 * in sync without the video ever driving audio.
 */
function syncVideo() {
  if (!hasVideo() || !mixer) return;
  const v = ui.videoPlayer;
  if (v.readyState < 1) return; // Ensure metadata is loaded before syncing
  const target = mixer.currentTime();
  if (mixer.isPlaying()) {
    if (Math.abs(v.currentTime - target) > 0.3) v.currentTime = target;
    const rate = mixer.getPlaybackRate?.() || 1;
    if (v.playbackRate !== rate) v.playbackRate = rate;
    // Muted playback is allowed to start without a user gesture.
    if (v.paused) v.play().catch(() => {});
  } else {
    if (!v.paused) v.pause();
    if (Math.abs(v.currentTime - target) > 0.05) v.currentTime = target;
  }
}

// ─── Worker lifecycle ────────────────────────────────────────────────────────

function getWorker() {
  if (worker) return worker;
  worker = createMLWorker();
  const ownedWorker = worker;
  workerReadyPromise = new Promise((resolve, reject) => {
    resolveWorkerReady = resolve;
    rejectWorkerReady = reject;
  });
  void workerReadyPromise.catch(() => {});
  workerReadyTimer = setTimeout(() => {
    if (worker !== ownedWorker) return;
    const error = new Error('Local ML worker readiness timed out. Retry Process.');
    rejectWorkerReady?.(error);
    ownedWorker.terminate();
    worker = null;
    workerReadyPromise = null;
  }, 30000);
  worker.addEventListener('message', (event) => {
    const msg = event.data || {};
    if (worker !== ownedWorker) return;
    const stale = !processingInFlight || msg.requestId !== requestSeq;
    if (!stale) {
      const now = Date.now();
      // Load heartbeats prove the worker is alive, not that the model fetch is
      // moving; past MODEL_LOAD_MAX_MS without real progress they stop counting.
      if (msg.type !== 'heartbeat') lastRealProgress = now;
      if (msg.type !== 'heartbeat' || now - lastRealProgress < MODEL_LOAD_MAX_MS) lastProcessProgress = now;
    }
    switch (msg.type) {
      case 'ready': {
        if (worker !== ownedWorker || typeof msg.backend !== 'string') break;
        clearTimeout(workerReadyTimer);
        workerReadyTimer = null;
        resolveWorkerReady?.(ownedWorker);
        resolveWorkerReady = null;
        rejectWorkerReady = null;
        let debugEnabled = false;
        try {
          debugEnabled = typeof localStorage !== 'undefined' && localStorage.getItem('vip_debug') === '1';
        } catch (_) {}
        if (debugEnabled) {
          console.log('[VIP][landing] MLWorker ready (backend: ' + msg.backend + ')');
        }
        // Provider status for research / UI (OrtStatus also updated in MLWorkerHost).
        const provider = explainProviderReady({ ...msg, type: 'ready' });
        const verified = provider.providerVerified === true;
        try {
          const label = verified && provider.backend === 'webgpu'
            ? 'WebGPU'
            : verified
              ? 'WASM'
              : (provider.gpuCandidate ? 'WASM (GPU not initialized)' : 'WASM (provider not initialized)');
          const el = document.getElementById('ortProviderHint');
          if (el) el.textContent = `Inference: ${label} (local)`;
          const backendLine = document.getElementById('backendStatusLine');
          if (backendLine) {
            backendLine.textContent = `Backend: ${label} · Fast/Balanced/Max via model chain · 100% local`;
            backendLine.dataset.backend = verified ? String(provider.backend) : 'unverified';
          }
          // Pre-session "unverified" is pending (info). A verified WASM
          // session on a GPU-candidate device is still flagged as a fallback.
          const verifyLevel = providerLogLevel(provider, { ...msg, type: 'ready' });
          const readyLevel = verified && provider.backend !== 'webgpu' && provider.gpuCandidate ? 'warn' : verifyLevel;
          vipLog(readyLevel, 'worker.ready', provider);
          vipLog(verifyLevel, 'ingest.provider.verify', provider);
        } catch (_) { /* ignore */ }
        quickClean.setBackend(verified && provider.backend === 'webgpu' ? 'webgpu' : 'wasm');
        void refreshPreflight();
        break;
      }
      case 'ort-provider': {
        const provider = explainProviderReady({ ...msg, type: 'ort-provider' });
        vipLog(providerLogLevel(provider, { ...msg, type: 'ort-provider' }), 'ingest.provider.verify', provider);
        if (provider.providerVerified !== true) break;
        const backend = provider.backend === 'webgpu' ? 'webgpu' : 'wasm';
        const label = backend === 'webgpu' ? 'WebGPU' : 'WASM';
        const el = document.getElementById('ortProviderHint');
        if (el) el.textContent = `Inference: ${label} (local)`;
        const backendLine = document.getElementById('backendStatusLine');
        if (backendLine) {
          backendLine.textContent = `Backend: ${label} · Fast/Balanced/Max via model chain · 100% local`;
          backendLine.dataset.backend = backend;
        }
        quickClean.setBackend(backend);
        vipLog('info', 'ort.provider', { backend, providerVerified: true });
        void refreshPreflight();
        break;
      }
      case 'stage':
        if (stale) break;
        if (msg.stage === 'load') {
          quickClean.setState('downloading', 'Loading local models: checking cache, downloading if needed, and verifying integrity…');
          if ((msg.percent ?? 0) <= 1) stageStart('model_load');
          setProcStage(
            'load',
            msg.percent ?? 0,
            msg.label || `Loading ${msg.modelId || 'model'}…`,
            { updateJobLabel: false },
          );
        } else if (msg.stage === 'separate' || msg.stage === 'separate-fused') {
          // Worker posts 'separate-fused' on the production fused chain;
          // unhandled, the UI/diag stayed on model-load for the whole run.
          vipLog('info', 'process.stage', { stage: msg.stage, modelId: msg.modelId || null });
          quickClean.setState('processing', 'Processing locally. Cancel leaves your source file unchanged.');
          stageEnd('model_load');
          stageStart('isolate');
          setProcStage('separate', msg.percent ?? 0, currentJobLabel);
        } else if (msg.stage === 'gtcrn') {
          // GTCRN cascade: global percent is compressed to 92–99, so the
          // label carries the cascade-local percent. Previously this fell
          // into the log-only branch and the UI froze on the last
          // separate percent for the whole cascade ("no-percent" stall).
          vipLog('info', 'process.stage', { stage: msg.stage, modelId: msg.modelId || null, cascadePercent: msg.cascadePercent ?? null });
          quickClean.setState('processing', 'Processing locally. Cancel leaves your source file unchanged.');
          stageEnd('model_load');
          setProcStage('separate', msg.percent ?? 92, msg.label || 'GTCRN cascade…');
        } else if (msg.stage) {
          vipLog('info', 'process.stage', { stage: msg.stage, modelId: msg.modelId || null });
        }
        break;
      case 'progress': {
        if (stale) break;
        setProgress(msg.percent);
        const milestone = Math.floor((msg.percent || 0) / 25) * 25;
        if (milestone > lastLoggedProgressMilestone) {
          lastLoggedProgressMilestone = milestone;
          vipLog('info', 'process.progress', { percent: msg.percent });
        }
        break;
      }
      case 'stems':
        onStems(msg);
        break;
      case 'cancelled':
        if (stale) break;
        clearProcessWatch();
        stageEnd('isolate');
        stageEnd('model_load');
        processingInFlight = false;
        setStatus('Cancelled', 'active');
        hideSpinner();
        {
          const jid = window.__vipLandingJobId || getCurrentJobId();
          if (jid) endJob(jid, 'cancelled');
          window.__vipLandingJobId = null;
        }
        refreshProcessAvailability({ disabled: !ingested });
        ui.fileInput.disabled = false;
        ui.modelSelect.disabled = false;
        break;
      case 'error':
        if (!msg.requestId && resolveWorkerReady) {
          if (msg.code === 'PROVIDER_INIT_FAILED') {
            const provider = explainProviderReady({
              ...msg,
              type: 'error',
              runtimePresent: false,
            });
            vipLog('error', 'ingest.provider.verify', provider);
          }
          vipLog('error', 'ingest.failed', {
            stage: msg.code === 'PROVIDER_INIT_FAILED' ? 'ingest.provider.verify' : 'ingest.worker',
            code: msg.code || null,
            message: msg.message || 'Local ML worker initialization failed',
          });
          const startup = planStartupProviderFailure(msg);
          if (startup?.terminate) {
            clearTimeout(workerReadyTimer);
            workerReadyTimer = null;
            rejectWorkerReady?.(new Error(startup.message));
            resolveWorkerReady = null;
            rejectWorkerReady = null;
            workerReadyPromise = null;
            try { ownedWorker.terminate(); } catch { /* already stopped */ }
            if (worker === ownedWorker) worker = null;
            quickClean.setBackend(startup.backend);
            void refreshPreflight();
          }
        }
        if (stale) break;
        clearProcessWatch();
        failProcessing(new Error(msg.message || 'Local worker failed'));
        worker?.terminate();
        worker = null;
        clearTimeout(workerReadyTimer);
        rejectWorkerReady?.(new Error(msg.message || 'Local worker initialization failed'));
        workerReadyPromise = null;
        quickClean.setBackend('probing');
        break;
      default:
        break;
    }
  });
  worker.addEventListener('error', (err) => {
    if (worker !== ownedWorker) return;
    clearProcessWatch();
    failProcessing(new Error(err.message || 'Local worker failed'));
    worker.terminate();
    worker = null;
    clearTimeout(workerReadyTimer);
    rejectWorkerReady?.(new Error(err.message || 'Local worker failed'));
    workerReadyPromise = null;
    quickClean.setBackend('probing');
  });
  worker.addEventListener('messageerror', () => {
    if (worker !== ownedWorker) return;
    const error = new Error('Local ML worker sent an unreadable initialization message.');
    clearTimeout(workerReadyTimer);
    rejectWorkerReady?.(error);
    ownedWorker.terminate();
    worker = null;
    workerReadyPromise = null;
  });
  initMLWorker(worker);
  return worker;
}

function ensureWorkerReady() {
  getWorker();
  return workerReadyPromise;
}

async function detectSpeakers(clean, sampleRate) {
  if (!ui.speakersPanel || !ui.speakerStatus) {
    console.warn('[VIP][landing] speaker panel is missing; detection UI skipped');
    return;
  }
  ui.speakersPanel.hidden = false;
  setSpeakerStatus('Detecting speakers…');
  speakerControls.clear();
  const seq = requestSeq;
  // A stale run used to keep its DiarizationWorker (and a full-length copy of
  // the old stem) alive until the 60 s timeout; only its result was dropped.
  speakerDetectAbort?.abort();
  const ctl = new AbortController();
  speakerDetectAbort = ctl;
  try {
    const result = await detectSpeakersPipeline(clean, sampleRate, { signal: ctl.signal });
    if (seq !== requestSeq) return;
    const segments = result?.segments || [];
    const speakers = result?.speakers || [];
    const method = result?.method;
    const status = result?.status;
    const reason = result?.reason;
    mixer.loadSpeakerSegments(segments);
    const count = speakerControls.render(speakers, { segments, method });
    const methodLabel = method === 'onnx' ? 'ONNX embeddings' : method === 'kmeans' ? 'spectral fingerprint' : 'unavailable';
    const degradedNote = status === 'degraded'
      ? ` Degraded${reason ? `: ${String(reason).slice(0, 180)}` : '.'}`
      : '';
    const uncertainty = classifySpeakerEvidence({ speakers, segments, method });
    setSpeakerStatus(count === 0
      ? `No distinct speakers detected.${degradedNote}`
      : `${count} speaker cluster${count === 1 ? '' : 's'} · ${segments.length} segments (${methodLabel}). ${uncertainty.note}${degradedNote}`);
    if (status === 'degraded') {
      console.warn('[VIP][landing] speaker detection degraded:', reason || method);
      vipLog('warn', 'speaker.degraded', { method, reason: reason || null, speakers: count });
    } else {
      vipLog('info', 'speaker.done', { method, speakers: count, segments: segments.length });
    }
  } catch (err) {
    if (seq !== requestSeq || ctl.signal.aborted) return;
    console.error('[VIP][landing] diarization failed:', err);
    vipLog('error', 'speaker.failed', { message: err?.message || String(err) });
    mixer.loadSpeakerSegments([]);
    setSpeakerStatus(`Speaker detection unavailable: ${err.message}`);
  }
  // Target enrollment becomes available once stems exist (same module as Engineer).
  void ensureTargetSpeakerUi();
}

/**
 * Mount shared TargetSpeakerUI on Landing (post stem-split).
 * Soft-gain isolation on the clean stem; never re-runs ML.
 */
async function ensureTargetSpeakerUi() {
  const panel = document.getElementById('targetSpeakerLandingPanel');
  const host = document.getElementById('targetSpeakerPanel');
  if (!host || !mixer) return;
  if (panel) panel.hidden = false;
  if (targetSpeakerUi) return;
  try {
    const { mountTargetSpeakerUI } = await import('/src/presentation/TargetSpeakerUI.js');
    targetSpeakerUi = mountTargetSpeakerUI({
      container: host,
      getAudio: () => {
        if (!mixer?.cleanBuffer) return null;
        const buf = mixer.cleanBuffer;
        const channelData = [];
        for (let c = 0; c < buf.numberOfChannels; c++) {
          channelData.push(buf.getChannelData(c));
        }
        return { channelData, sampleRate: buf.sampleRate || 48000 };
      },
      getDiarizationSegments: () => {
        try {
          const segs = mixer?.getSpeakerSegments?.() || mixer?._segments || [];
          return Array.isArray(segs) && segs.length ? segs : null;
        } catch {
          return null;
        }
      },
      getDurationSec: () => {
        try {
          const d = mixer?.duration?.();
          return Number.isFinite(d) && d > 0 ? d : null;
        } catch {
          return null;
        }
      },
      getPlayheadSec: () => {
        try {
          const t = mixer?.currentTime?.();
          return Number.isFinite(t) ? t : null;
        } catch {
          return null;
        }
      },
      onIsolated: async (channels, sampleRate) => {
        // A Process result still installing owns the mixer; replacing its
        // stems now would make that install drop its result.
        // Throwing (not returning) keeps TargetSpeakerUI from reporting success.
        if (stemsInstalling) {
          throw new Error('Process is still finishing — apply target isolation when it completes');
        }
        // Replace clean stem; preserve diarization (loadStems clears segments).
        const segs = mixer.getSpeakerSegments?.() || [];
        const noise = mixer.noiseBuffer
          ? Array.from({ length: mixer.noiseBuffer.numberOfChannels }, (_, c) =>
            mixer.noiseBuffer.getChannelData(c).slice())
          : channels.map((ch) => new Float32Array(ch.length));
        if (!(await mixer.loadStemsAsync(channels, noise, sampleRate))) {
          throw new Error('Superseded by a newer stem load — apply target isolation again');
        }
        if (segs.length) mixer.loadSpeakerSegments(segs);
        visualizer?.loadStems?.(channels, noise, mixer.duration());
        // The Raw lane is the untouched upload; only the processed level moved.
        paintComparisonButtons();
        scheduleLevelMatch();
        setStatus('Target isolation applied on clean stem (local voiceprint). Press Play.', 'active');
      },
      notify: (msg, kind) => {
        const map = { ok: 'active', error: 'error', warn: 'error', info: 'active' };
        setStatus(msg, map[kind] || 'active');
      },
    });
  } catch (err) {
    console.warn('[VIP][landing] TargetSpeaker UI failed to mount:', err);
  }
}

// ─── Slider value readouts ───────────────────────────────────────────────────

const READOUTS = [
  ['noiseReductionSlider', 'noiseReductionVal', (v) => `${100 - v}% retained`],
  ['voiceLevelSlider', 'voiceLevelVal', (v) => `${v}%`],
  ['volumeSlider', 'volumeVal', (v) => `${v}%`],
  ['eqLowSlider', 'eqLowVal', (v) => `${v} dB`],
  ['eqHighSlider', 'eqHighVal', (v) => `${v} dB`],
  ['eqLowMidSlider', 'eqLowMidVal', (v) => `${v} dB`],
  ['eqMidSlider', 'eqMidVal', (v) => `${v} dB`],
  ['eqHighMidSlider', 'eqHighMidVal', (v) => `${v} dB`],
  ['highpassSlider', 'highpassVal', (v) => `${v} Hz`],
  ['lowpassSlider', 'lowpassVal', (v) => `${v} Hz`],
  ['compThresholdSlider', 'compThresholdVal', (v) => `${v} dB`],
  ['compRatioSlider', 'compRatioVal', (v) => `${v}:1`],
  ['compAttackSlider', 'compAttackVal', (v) => `${v} ms`],
  ['compReleaseSlider', 'compReleaseVal', (v) => `${v} ms`],
  ['compKneeSlider', 'compKneeVal', (v) => `${v} dB`],
  ['makeupGainSlider', 'makeupGainVal', (v) => `${v} dB`],
  ['stereoWidthSlider', 'stereoWidthVal', (v) => `${v}%`],
  ['gateThresholdSlider', 'gateThresholdVal', (v) => `${v} dB`],
  ['gateRangeSlider', 'gateRangeVal', (v) => `${v} dB`],
  ['gateAttackSlider', 'gateAttackVal', (v) => `${v} ms`],
  ['gateReleaseSlider', 'gateReleaseVal', (v) => `${v} ms`],
  ['deEsserFreqSlider', 'deEsserFreqVal', (v) => `${v} Hz`],
  ['deEsserAmountSlider', 'deEsserAmountVal', (v) => `${v}%`],
];

/** Paint the DS ParamSlider red value-fill (--pct) from the slider position. */
function paintSliderFill(slider) {
  const min = Number(slider.min) || 0;
  const span = Number(slider.max) - min;
  const pct = span > 0 ? ((Number(slider.value) - min) / span) * 100 : 0;
  slider.style.setProperty('--pct', `${Math.max(0, Math.min(100, pct))}%`);
}

function resolveLandingHint(sliderId) {
  const key = LANDING_HINT_MAP[sliderId];
  if (!key) return '';
  if (key.startsWith('_')) return LANDING_CUSTOM_HINTS[key] || '';
  return SLIDER_HINTS[key] || '';
}

/** Collapsed hint panels — tap “i” after each value readout to expand. */
function wireSliderHints() {
  // Slider rows live in the stem lanes, the transport and the advanced grid.
  const grid = document.getElementById('workspace') || document.querySelector('.slider-grid');
  if (!grid) return;

  grid.querySelectorAll('.slider-row').forEach((row) => {
    if (row.querySelector('.slider-hint-btn')) return;
    const input = row.querySelector('input[type="range"]');
    if (!input) return;
    const hintText = resolveLandingHint(input.id);
    if (!hintText) return;

    const hintBtn = document.createElement('button');
    hintBtn.type = 'button';
    hintBtn.className = 'slider-hint-btn';
    hintBtn.textContent = 'i';
    hintBtn.setAttribute('aria-label', `Explain ${row.querySelector('label')?.textContent || input.id}`);
    hintBtn.setAttribute('aria-expanded', 'false');

    const min = Number(input.min) || 0;
    const max = Number(input.max) || 100;
    const value = Number(input.value) || min;
    const hintPanel = buildHintPanel({
      id: `landing_hint_${input.id}`,
      text: hintText,
      min,
      max,
      value,
      unit: '',
      onApplyExample: (val) => {
        input.value = val;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        paintSliderFill(input);
      },
    });
    input.setAttribute('aria-describedby', hintPanel.id);

    hintBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const wasOpen = row.classList.contains('hint-open');
      grid.querySelectorAll('.slider-row.hint-open').forEach((r) => {
        r.classList.remove('hint-open');
        const b = r.querySelector('.slider-hint-btn');
        if (b) b.setAttribute('aria-expanded', 'false');
      });
      if (!wasOpen) {
        row.classList.add('hint-open');
        hintBtn.setAttribute('aria-expanded', 'true');
      }
    });

    row.appendChild(hintBtn);
    row.appendChild(hintPanel);
  });

  if (!grid.dataset.hintDismissBound) {
    grid.dataset.hintDismissBound = '1';
    document.addEventListener('click', (e) => {
      if (e.target.closest('.slider-hint-btn') || e.target.closest('.slider-hint')) return;
      grid.querySelectorAll('.slider-row.hint-open').forEach((r) => {
        r.classList.remove('hint-open');
        const b = r.querySelector('.slider-hint-btn');
        if (b) b.setAttribute('aria-expanded', 'false');
      });
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      grid.querySelectorAll('.slider-row.hint-open').forEach((r) => {
        r.classList.remove('hint-open');
        const b = r.querySelector('.slider-hint-btn');
        if (b) b.setAttribute('aria-expanded', 'false');
      });
    });
  }
}

function wireReadouts() {
  for (const [sliderId, valId, fmt] of READOUTS) {
    const slider = $(sliderId);
    const val = $(valId);
    if (!slider || !val) continue;
    // Adopt the DS ParamSlider track (red value-fill) on the existing input —
    // non-destructive: same id/range, so SliderUI binding + presets still apply.
    slider.classList.add('vip-slider__input');
    paintSliderFill(slider);
    const sync = () => {
      val.textContent = fmt(slider.value);
      paintSliderFill(slider);
      const label = slider.labels?.[0]?.textContent || slider.getAttribute('aria-label') || slider.id;
      slider.setAttribute('aria-valuenow', slider.value);
      slider.setAttribute('aria-valuetext', `${label}, ${val.textContent}`);
      const described = slider.getAttribute('aria-describedby');
      const hint = described ? document.getElementById(described) : null;
      if (hint) {
        updateHintPanelValue(hint, {
          min: Number(slider.min),
          max: Number(slider.max),
          value: Number(slider.value),
          unit: '',
        });
      }
    };
    sync();
    slider.addEventListener('input', sync);
  }
}

// ─── Presets (canonical 23-slider calibrations from MixCalibration.js) ─────
const PRESETS = LANDING_PRESETS;

function applyPreset(name, sliderMap = PRESETS[name]) {
  const preset = sliderMap;
  if (!preset) return;
  for (const [sliderId, value] of Object.entries(preset)) {
    const el = $(sliderId);
    if (!el) continue;
    el.value = String(value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

// ─── Pipeline glue ───────────────────────────────────────────────────────────

/**
 * Shared ingestion entry point used by both the file-input change handler and
 * the drag-and-drop drop handler. Guards against concurrent calls by disabling
 * the file input for the duration, and resets its value in `finally` so the
 * same file can be re-selected after a failed decode.
 */
async function ingestFrom(file) {
  if (!file || ingestInFlight || processingInFlight || downloadInFlight) return;
  // Pre-flight: reject images before the pipeline is touched.
  if (isImageFile(file)) {
    const msg = '[VIP][FileIngestion] UNSUPPORTED_MEDIA_TYPE: Images cannot be processed as audio or video. Select an audio or video file (WAV, MP3, M4A, FLAC, MP4, etc).';
    setStatus(msg, 'error');
    quickClean.setState('error', `Cannot import image "${file.name || 'file'}". Choose an audio or video file.`);
    return;
  }
  try {
    assertIngestible(file);
  } catch (err) {
    setStatus(err.message, 'error');
    quickClean.setState('error', `Invalid media: ${err.message}. Your source is unchanged. Choose a supported audio or video file.`);
    return;
  }
  const seq = ++ingestSeq;
  requestSeq += 1;
  speakerDetectAbort?.abort();
  processingInFlight = false;
  ingestInFlight = true;
  // The previous file's import analysis must not keep running or publish.
  if (autoAnalysisAbort) {
    autoAnalysisAbort.abort();
    autoAnalysisAbort = null;
    // Not left "analyzing" if the replacement file then fails to decode.
    if (sessionStore.isAnalyzing()) sessionStore.setAnalysisResult({ state: 'idle', regions: [] });
  }
  // VIP-005: hazard state is per-file — a new import starts clean.
  resetEnhanceGuard();
  ingested = null;
  hasProcessed = false;
  resetComparison({ dropReference: true });
  getAnalysisInsights()?.reset();
  mixer?.stop();
  quickClean.setState('importing', 'Reading the recording on this device…');
  for (const el of [ui.playBtn, ui.pauseBtn, ui.stopBtn, ui.rewBtn, ui.fwdBtn, ...ui.mixSliders]) if (el) el.disabled = true;
  resetTimings();
  clearStemCache();
  lastProvenance = null;
  if (globalThis.__vipDiagnostics) globalThis.__vipDiagnostics.lastProvenance = null;
  sourceFile = file;
  window.__vipLandingLibraryId = null;
  refreshProcessAvailability({ disabled: true });
  ui.fileInput.disabled = true;
  if (ui.downloadBtn) ui.downloadBtn.disabled = true;
  const provBtn = $('downloadProvenanceBtn');
  if (provBtn) { provBtn.hidden = true; provBtn.disabled = true; }
  if (ui.exportRow) ui.exportRow.hidden = true;
  const job = beginJob('Decode upload', { kind: 'decode' });
  window.__vipLandingJobId = job.id;
  // Unlock Web Audio inside the user gesture (required on mobile + some desktop builds).
  try { await primeAudioGesture(); } catch { /* best-effort */ }
  // Avoid loading the preview <video> during decode — demuxing the same file twice
  // (preview + hidden capture element) stalls progress on large uploads.
  clearVideo();
  // Persist immediately so Stems → Engineer can restore the same file.
  // Decode still starts without waiting. Idle retry covers a missed write.
  // Files over 200 MB stay session-only.
  let persistStarted = false;
  const persistLibrary = () => {
    if ((file.size || 0) > 200 * 1024 * 1024) return;
    if (persistStarted || window.__vipLandingLibraryId) return;
    persistStarted = true;
    FileLibrary.importFile(file, { mode: 'library' })
      .then((meta) => {
        if (seq !== ingestSeq) return;
        window.__vipLandingLibraryId = meta.id;
      })
      .catch((libErr) => {
        persistStarted = false;
        console.warn('[VIP][landing] library persist failed:', libErr?.message || libErr);
      });
  };
  persistLibrary();
  const scheduleLib = globalThis.requestIdleCallback
    || ((cb) => setTimeout(cb, 400));
  scheduleLib(persistLibrary);
  // Overlap selected-model load with decode (bytes-only on phones).
  intentLoadSelectedModels();
  try {
    showSpinner('Decoding…', { indeterminate: true });
    setStatus(`Decoding “${file.name}”…`, 'warn');
    const next = await ingestFile(file, {
      signal: job.controller.signal,
      profile: document.getElementById('memoryProfile')?.value || 'AUTO',
      modelIds: landingModelIds(),
      onBudget: (estimate) => {
        if (estimate.decision === 'warn') setStatus(
          `Large recording: estimated ${Math.ceil(estimate.estimatedBytes / 1048576)} MiB working memory on this ${estimate.tier.toLowerCase()} device. Keep this tab foregrounded; shorter excerpts use less memory.`, 'warn');
      },
      onProgress: (stage, percent = 0) => {
        if (seq !== ingestSeq) return;
        if (stage === 'decoding') {
          const label = percent < 20
            ? `Reading “${file.name}”…`
            : `Decoding “${file.name}”…`;
          setProcStage('decode', percent, label);
        } else if (stage === 'resampling') {
          setProcStage('resample', percent, 'Resampling to 48 kHz…');
        }
      },
    });
    if (seq !== ingestSeq) {
      endJob(job.id, 'cancelled');
      if (window.__vipLandingJobId === job.id) window.__vipLandingJobId = null;
      return;
    }
    ingested = next;
    vipLog('info', 'ingest.decoded', ingestDecodedDetail(next, { bytes: file.size || 0 }), { includeMemory: true });
    chunkedExportFile = null;
    mediaTransport.close();
    if (next.strategy === 'chunked') {
      presentChunkedImport(next, file);
    }
    // Always attempt preview for video sources after decode succeeds.
    if (isVideoFile(file)) loadVideo(file);
    if (seq !== ingestSeq) {
      endJob(job.id, 'cancelled');
      window.__vipLandingJobId = null;
      return;
    }

    hideSpinner();
    endJob(job.id, 'completed');
    if (window.__vipLandingJobId === job.id) window.__vipLandingJobId = null;
    if (next.strategy !== 'chunked') {
      const decodedSeconds = next.duration
        || (next.channelData?.[0]?.length && next.sampleRate
          ? next.channelData[0].length / next.sampleRate
          : 0);
      writeTimeReadout(0, decodedSeconds);
      quickClean.setState('imported', `Imported “${file.name}”. Automatic analysis starting…`);
      setStatus(`Imported “${file.name}” — automatic analysis starting…`, 'active');
    }

    // Chunked imports have no full PCM buffer. Analysis waits until a window exists.
    if (next.strategy === 'chunked') {
      quickClean.setState('ready', 'Chunked processing is selected. Press Process. The source file is unchanged.');
    } else try {
      // Decoded ingest buffers are never mutated (Process copies before the
      // worker transfer), so raw adopts them: an eager clone here was a
      // synchronous full-file copy plus one more resident copy per import.
      const rawClone = processingController.setRaw(next.channelData, next.sampleRate, { adopt: true });
      sessionStore.importSource({
        file,
        name: file.name,
        type: file.type,
        duration: next.duration || (next.channelData[0]?.length / next.sampleRate) || 0,
        sampleRate: next.sampleRate,
        channels: next.channelData.length,
        rawBuffer: rawClone,
        fingerprint: next.sourceName || file.name,
      });
      // One cooperative analysis per import, shared with listeners through
      // detail.analysis. landing-premium used to start a second, identical
      // full-file pass, and both ran in the import task (5.8 s for 5 min of
      // stereo on a 4x-throttled mobile profile).
      const analysisAbort = new AbortController();
      autoAnalysisAbort = analysisAbort;
      sessionStore.startAnalysis();
      const analysis = runCoordinatedAutoAnalysis(rawClone, next.sampleRate, {
        signal: analysisAbort.signal,
        maybeYield: createYieldBudget(),
        // VIP-007: real diarization (k-means/ONNX) for the auto-analysis
        // speaker overlay — the existing SpeakerDetection path, injected.
        detectSpeakers: detectSpeakersPipeline,
        onProgress: (pct, extra) => {
          if (!analysisAbort.signal.aborted) sessionStore.updateAnalysisProgress(pct, extra);
        },
      });
      analysis.catch(() => {}); // awaited below; listeners handle their own copy
      window.dispatchEvent(new CustomEvent('vip:fileImported', {
        detail: {
          channelData: rawClone,
          sampleRate: next.sampleRate,
          duration: next.duration || (rawClone[0]?.length / next.sampleRate) || 0,
          file,
          analysis,
        },
      }));
      (async () => {
        try {
          const analysisResult = await analysis;
          if (analysisAbort.signal.aborted) return;
          sessionStore.setAnalysisResult({
            ...analysisResult,
            snapshot: analysisResult.snapshot,
            regions: analysisResult.regions,
            snrDb: analysisResult.snrDb,
            speechRatio: analysisResult.speechRatio,
            state: 'ready',
          });
          // VIP-005 + VIP-032: EnhanceGuard consumes the canonical AnalysisSnapshot.
          enhanceGuard.analysis = analysisResult.snapshot || analysisResult;
          applyEnhanceGuard();
          // Update metrics
          sessionStore.updateMetrics({
            voiceClarity: Math.min(100, Math.max(0, (analysisResult.snrDb + 10) * 3)),
            noiseReduction: analysisResult.snrDb,
            outputLevelDb: 20 * Math.log10(Math.max(1e-6, analysisResult.rms || 0.01)),
          });
        } catch (e) {
          if (e?.name !== 'AbortError' && e?.name !== 'StaleAnalysisError') {
            console.warn('[VIP][landing] auto analysis failed (non-fatal)', e);
          }
        }
      })();
    } catch (e) {
      console.warn('[VIP][landing] unified session setup failed (non-fatal)', e);
    }

    // Import triggers automatic analysis, but Process still requires explicit user action per CLAUDE.md
    // (slider never triggers ML, only explicit Process button)
  } catch (err) {
    if (seq !== ingestSeq) {
      if (window.__vipLandingJobId === job.id) {
        endJob(job.id, 'cancelled');
        window.__vipLandingJobId = null;
      }
      return;
    }
    hideSpinner();
    clearVideo(); // nothing to play — don't leave a dangling preview/object URL
    console.error('[VIP][landing] ingestion failed:', err);
    vipLog('error', 'ingest.failed', { message: err?.message || String(err), bytes: file.size || 0 });
    setStatus(err.message, 'error');
    quickClean.setState('error', `Import failed: ${err.message}. Your source file is unchanged. Choose a supported format and retry.`);
    endJob(job.id, 'error', err);
    window.__vipLandingJobId = null;
    ingested = null;
    sourceFile = null;
    refreshProcessAvailability({ disabled: true, ingested: false });
    updateDownloadButton();
  } finally {
    if (seq === ingestSeq) {
      ingestInFlight = false;
      if (ingested && ingested.strategy !== 'chunked') quickClean.setState('ready', 'Ready. Choose an outcome and press Process locally.');
      if (ingested?.strategy === 'chunked') quickClean.setState('ready', 'Chunked processing is selected. Press Process. The source file is unchanged.');
      void refreshPreflight();
      ui.fileInput.disabled = false;
      ui.fileInput.value = '';
    }
  }
}

// Browse is locked while a file imports, processes or exports. Say so instead
// of a dead click (the label of a disabled input does nothing) or a pick that
// ingestFrom() drops without a word.
function importBusyMessage() {
  if (processingInFlight) return 'Processing is running. Choose another file when it finishes, or press Cancel.';
  if (ingestInFlight) return 'Still importing the current file. Choose another file when it finishes.';
  if (downloadInFlight) return 'Export is running. Choose another file when it finishes.';
  return '';
}

// A refused or failed pick used to keep the input's value, so choosing the
// same file again fired no change event. Clear it once the pick is read.
function clearFileInputValue() {
  try { ui.fileInput.value = ''; } catch { /* ignore */ }
}

async function onFileChosen() {
  try {
    const busy = importBusyMessage();
    if (busy && ui.fileInput.files?.length) {
      clearFileInputValue();
      setStatus(busy, 'warn');
      return;
    }
    try { await primeAudioGesture(); } catch { /* best-effort */ }
    const pending = ingestFrom(ui.fileInput.files && ui.fileInput.files[0]);
    clearFileInputValue();
    await pending;
  } catch (err) {
    console.error('[VIP][landing] file choice failed:', err);
    setStatus(err?.message || 'Import failed', 'error');
  }
}

function wireUploadDropZone() {
  const zone = ui.uploadZone;
  if (!zone) return;

  const openPicker = async () => {
    if (isDesktopShell()) {
      try {
        const file = await pickAudioFile();
        if (file) await ingestFrom(file);
      } catch (err) {
        console.error('[VIP][landing] desktop open failed:', err);
        setStatus(err.message, 'error');
      }
      return;
    }
    if (!openFilePicker(ui.fileInput)) {
      setStatus('Upload control unavailable — refresh the page', 'error');
      return;
    }
    primeAudioGesture().catch(() => {});
  };
  const openPickerSafely = () => {
    openPicker().catch((err) => {
      console.error('[VIP][landing] picker failed:', err);
      setStatus(err?.message || 'Upload control failed', 'error');
    });
  };
  zone.addEventListener('click', (event) => {
    // The Browse label's activation click on #fileInput bubbles here too;
    // handling it ran a second, programmatic fileInput.click() on every Browse.
    if (event.target === ui.fileInput) return;
    if (ui.fileInput.disabled && !event.target.closest('#openDriveBtn')) {
      setStatus(importBusyMessage() || 'Import is busy. Try again in a moment.', 'warn');
      return;
    }
    if (event.target.closest('#openDriveBtn')) return;
    // A tap on Browse must open the picker through the single hardened path
    // below, not the label's native activation: the label is nested inside
    // this zone button and the input sits 1px at the viewport corner, so
    // the native activation opens no picker and the tap looks dead. Cancel
    // it so the input is clicked exactly once, by openFilePicker.
    if (event.target.closest('#browseBtn')) event.preventDefault();
    openPickerSafely();
  });
  zone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openPickerSafely();
    }
  });
  // browseBtn is <label for="fileInput"> — native picker; skip redundant JS handler.

  zone.addEventListener('dragover', (event) => {
    event.preventDefault();
    zone.classList.add('drag-over');
  });
  zone.addEventListener('dragleave', () => zone.classList.remove('drag-over'));
  zone.addEventListener('drop', (event) => {
    event.preventDefault();
    zone.classList.remove('drag-over');
    const file = event.dataTransfer?.files?.[0];
    if (!file) return;
    primeAudioGesture().catch(() => {}).finally(() => {
      ingestFrom(file).catch((err) => {
        console.error('[VIP][landing] drop import failed:', err);
        setStatus(err?.message || 'Import failed', 'error');
      });
    });
  });
}

function warnIfNotServed() {
  if (location.protocol === 'file:') {
    setStatus('Open via the dev server (pnpm dev → http://localhost:3000), not as a local file.', 'error');
  }
}

function landingModelIds() {
  const id = ui.modelSelect?.value || 'bsrnn_vocals';
  if (id === 'max_isolation') return ['bsrnn_vocals', 'rnnoise'];
  if (id === 'rnnoise') return ['rnnoise'];
  if (id === 'enhance_speech') return ['deepfilternet3'];
  return ['bsrnn_vocals'];
}

/**
 * Import = intent: overlap model loading with decode. Only the chain the
 * user actually selected (landingModelIds) is touched — never HTD/ASR.
 * Phone browsers get byte-prefetch only (compile waits for Process, the
 * mobile freeze/memory rule); desktop compiles. Save-Data/2G skips the
 * phone prefetch. Best-effort: Process loads/verifies exactly as before.
 */
function intentLoadSelectedModels() {
  try {
    const ua = navigator.userAgent || '';
    const mobile = /Android|iPhone|iPad|Mobile|Capacitor/i.test(ua)
      || (navigator.deviceMemory > 0 && navigator.deviceMemory <= 4);
    const ids = landingModelIds();
    if (mobile) {
      const conn = navigator.connection;
      if (conn && (conn.saveData || /^(slow-)?2g$/.test(conn.effectiveType || ''))) return;
      void prefetchModels(ids).catch(() => {});
    } else {
      void warmupModels(ids).catch(() => {});
    }
  } catch { /* intent preload is best-effort */ }
}

function showIngestionPlan(plan, name) {
  const panel = document.getElementById('audioOptimization');
  if (!panel || !plan) return;
  const text = formatIngestionPlan(plan, name);
  panel.hidden = !text;
  panel.dataset.kind = plan.strategy === 'chunked' ? 'chunked' : 'limit';
  panel.textContent = text;
}

function presentChunkedImport(next, file) {
  showIngestionPlan(next.ingestionPlan, file.name);
  const provider = document.getElementById('ortProviderHint')?.textContent || '';
  const execution = /webgpu/i.test(provider) ? '\nExecution: WebGPU' : '';
  if (execution && document.getElementById('audioOptimization')) {
    document.getElementById('audioOptimization').textContent += execution;
  }
  setStatus('Chunked processing selected. Source preserved. Press Process.', 'active');
  for (const el of [ui.playBtn, ui.pauseBtn, ui.stopBtn, ui.rewBtn, ui.fwdBtn, ui.seekSlider]) if (el) el.disabled = false;
  writeTimeReadout(0, next.duration || 0);
}

function recomputeMemoryPlan() {
  const prev = ingested?.ingestionPlan;
  if (!prev?.known) return;
  const profile = document.getElementById('memoryProfile')?.value || 'AUTO';
  const next = resolveIngestionPlan({
    duration: prev.duration,
    channels: prev.channels,
    sampleRate: prev.sampleRate,
    frames: prev.sourceFrames,
    source: prev.wav ? 'wav-header' : prev.metadataSource,
    dataBytes: prev.wav?.dataBytes,
    blockAlign: prev.wav?.blockAlign,
    ...(prev.wav || {}),
  }, prev.compressedBytes ?? prev.measurements?.compressedBytes ?? 0, {
    workingBytes: prev.budgetBytes,
    tier: prev.tier,
  }, { profile, contract: prev.contract });
  next.bitstream = prev.bitstream || null;
  if (next.strategy === 'full' && !ingested.channelData?.length) next.strategy = 'chunked';
  ingested.ingestionPlan = next;
  ingested.strategy = next.strategy;
  showIngestionPlan(next, sourceFile?.name || ingested.sourceName);
  refreshProcessAvailability({ disabled: next.strategy === 'refuse', ingested: next.strategy !== 'refuse' });
}

/**
 * Publish the first processed window as playable audio while the rest of the
 * chunked run still processes. This is the payoff of the 8 s first chunk:
 * the user hears the first window after ~one window of compute instead of
 * waiting for the whole file.
 *
 * Deliberately NOT the full installStems path: that path ends processing
 * (processingInFlight = false), caches stems, arms comparison and runs
 * analysis — all of which must wait for the complete result. The preview
 * only loads the window into the mixer (loadStemsAsync supersedes it when
 * the full stems arrive) and enables transport. Download, comparison and
 * speaker detection stay locked until the full install.
 */
async function publishFirstWindowPreview({ requestId, clean, noise, sampleRate }) {
  if (requestId !== requestSeq || !processingInFlight) return;
  try {
    ensureMixer();
  } catch {
    return; // AudioContext unavailable: preview is best-effort, extraction continues.
  }
  if (requestId !== requestSeq || !processingInFlight) return;
  let installed = false;
  try {
    installed = await mixer.loadStemsAsync(clean, noise, sampleRate);
  } catch {
    return;
  }
  if (!installed || requestId !== requestSeq || !processingInFlight) return;
  visualizer?.loadStems?.(clean, noise, mixer.duration());
  for (const el of [ui.playBtn, ui.pauseBtn, ui.stopBtn, ui.rewBtn, ui.fwdBtn, ui.seekSlider]) {
    if (el) el.disabled = false;
  }
  writeTimeReadout(0, mixer.duration());
  quickClean.setState('processing', 'First 8 s ready — press Play while the rest processes.');
  setStatus('First 8 s ready — press Play while the rest processes.', 'active');
}

async function processChunked() {
  const plan = ingested?.ingestionPlan;
  if (!plan || plan.strategy !== 'chunked' || !plan.chunk?.viable || plan.frameAuthority !== 'pcm') {
    setStatus(formatIngestionPlan(plan, sourceFile?.name || 'recording'), 'error');
    return;
  }
  processingInFlight = true;
  holdProcessingGate();
  hasProcessed = false;
  firstWindowPublished = false;
  chunkedExportFile = null;
  refreshProcessAvailability({ disabled: true });
  ui.fileInput.disabled = true;
  const job = beginJob('Chunked extraction', { kind: 'separate' });
  window.__vipLandingJobId = job.id;
  const id = ++requestSeq;
  speakerDetectAbort?.abort();
  showSpinner('Extracting speech…');
  quickClean.setState('processing', 'Extracting speech in memory-sized windows…');
  try {
    if (mediaTransport.isPlaying()) mediaTransport.pause();
    mixer?.pause();
    const result = await runChunkedExtraction(sourceFile, plan, {
      signal: job.controller.signal,
      processWindow: async (input, sampleRate, info) => {
        const expectedFrames = input[0].length;
        const stems = await separateStems(input, sampleRate, {
          modelIds: ingested.modelIds,
          transferOwned: true,
          skipCache: true,
          signal: info.signal,
          sourceName: sourceFile?.name,
        });
        if (!stems?.clean?.[0] || stems.clean[0].length !== expectedFrames) {
          throw Object.assign(new Error('The local model did not return a full window. Nothing was marked complete.'), { code: 'CHUNK_FAILED' });
        }
        return stems.clean;
      },
      onProgress: (frac) => setProcStage('separate', Math.round(frac * 100), 'Extracting speech…'),
      onFirstWindow: (first) => {
        // PCM preview only: the file-backed sink holds no noise stem, and a
        // clean-only preview would give the mixer a cleanBuffer, which flips
        // chunkedMediaActive() off — the full file result would then play
        // the preview through the mixer instead of the file. Best-effort:
        // never throws into extraction.
        if (id !== requestSeq || !processingInFlight || firstWindowPublished) return;
        if (!first?.clean?.length || !first?.noise?.length) return;
        firstWindowPublished = true;
        void publishFirstWindowPreview({ ...first, requestId: id }).catch(() => {});
      },
    });
    if (id !== requestSeq) return;
    if (result.kind === 'pcm' && result.noise?.length) {
      mediaTransport.close();
      onStems({
        requestId: id, clean: result.clean, noise: result.noise,
        sampleRate: result.sampleRate, passthrough: false,
      });
      return;
    }
    chunkedExportFile = result.file;
    releaseProcessingGateHold();
    processingInFlight = false;
    hasProcessed = true;
    hideSpinner();
    endJob(job.id, 'completed');
    window.__vipLandingJobId = null;
    for (const el of [ui.playBtn, ui.pauseBtn, ui.stopBtn, ui.rewBtn, ui.fwdBtn, ui.seekSlider, ui.downloadBtn, ui.compareOriginalBtn, ui.compareCleanedBtn]) {
      if (el) el.disabled = false;
    }
    if (ui.compareRemovedBtn) ui.compareRemovedBtn.disabled = true;
    ui.fileInput.disabled = false;
    showIngestionPlan(plan, sourceFile?.name || 'recording');
    const panel = document.getElementById('audioOptimization');
    if (panel) {
      panel.textContent += `\nOutput: ${result.frames} frames, ${result.sampleRate} Hz, ${result.channels} ch.\nRemoved stem: not held.`;
    }
    setStatus(`Extraction finished. ${result.frames} frames at ${result.sampleRate} Hz. Source unchanged.`, 'active');
    updateDownloadButton();
  } catch (err) {
    if (id !== requestSeq) return;
    failProcessing(err);
  }
}

async function onProcess() {
  if (!ingested || ingestInFlight || processingInFlight || stemsInstalling || downloadInFlight) return;
  if (ingested.strategy === 'chunked') {
    await processChunked();
    return;
  }
  processingInFlight = true;
  processStartedAt = Date.now();
  lastLoggedProgressMilestone = -1;
  vipLog('info', 'process.start', { strategy: 'full' });
  holdProcessingGate();
  try {
    // VIP-005: last check before the chain is captured — analysis may have
    // finished after the outcome was chosen. Unsafe enhance selections fall
    // back to Clean Speech with an explanation and processing continues.
    applyEnhanceGuard();
    processPlan = quickClean.plan(); // immutable outcome + shipped model chain captured on this click
    hasProcessed = false;
    lastProvenance = null;
    resetComparison();
    updateDownloadButton();
    refreshProcessAvailability({ disabled: true });
    ui.fileInput.disabled = true;
    ui.modelSelect.disabled = true;
    const modelIds = processPlan.modelIds;
    const job = beginJob('Separate stems', { kind: 'separate' });
    window.__vipLandingJobId = job.id;
    currentJobLabel = `${processPlan.label} — processing locally…`;
    quickClean.setState('processing', currentJobLabel);
    setProcStage('separate', 0, currentJobLabel);
    const id = ++requestSeq;
    speakerDetectAbort?.abort();
    // Full-length copies run in budgeted slices (0.3 s per copy at 15 min).
    const yieldBudget = createYieldBudget();
    // The full-content hash yields too: in one task it was 303 ms for 5 min
    // of stereo on a 4x-throttled mobile profile, and grows with length.
    const source = ingested;
    // Cancel aborts the job, which stops the hash at its next slice.
    let cacheKey;
    try {
      // DSP-01 (LOCAL 2026-11-25): the cache key carries the processing
      // revision — a config-version change invalidates cached stems even
      // when the values are unchanged (std1:… vs emc1-…). A null config
      // (non-default outcome) keeps '' as before.
      const route = analyzeHybridRoute(source.channelData, source.sampleRate, {});
      source._route = route;
      const routeRevision = `${processPlan.processingConfig?.revision || ''}|route:${route.effectiveLane}:${route.mode}`
        + `|gtcrn:${route.gtcrnEnabled ? 'v1:b4718df6228e:mix1:hf-residual' : 'off'}`
        + `|htd:${route.effectiveLane === 'htd11k' ? '9e679e5b752f111c:overlap0' : 'off'}`
        + phoneHeadCacheSuffix();
      cacheKey = await stemCacheKeyAsync(source.channelData, source.sampleRate, modelIds,
        source.sourceName, routeRevision, { maybeYield: yieldBudget, signal: job.controller.signal });
    } catch (err) {
      if (err?.name === 'AbortError') return; // cancelLandingJob already reset the UI
      throw err;
    }
    if (id !== requestSeq || !processingInFlight || source !== ingested) return;
    source._stemCacheKey = cacheKey;
    const copyAll = async (channels) => {
      const out = [];
      for (const c of channels) out.push(await copyFloat32Channel(c, { yieldBudget }));
      return out;
    };
    const cached = getCachedStems(cacheKey);
    if (cached) {
      const clean = await copyAll(cached.clean);
      const noise = await copyAll(cached.noise);
      onStems({ requestId: id, clean, noise, sampleRate: cached.sampleRate,
        passthrough: false, _cacheKey: cacheKey });
      return;
    }
    stageStart('model_load');
    const channelData = await copyAll(source.channelData);
    if (id !== requestSeq || !processingInFlight) return;
    lastProcessProgress = lastRealProgress = Date.now();
    clearProcessWatch();
    processWatch = setInterval(() => {
      // No-progress watchdog only. A total-time cap killed healthy long jobs
      // on slow WASM devices with a misleading message (audit AUD-006).
      if (Date.now() - lastProcessProgress < PROCESS_STALL_MS) return;
      requestSeq += 1;
      speakerDetectAbort?.abort();
      worker?.terminate();
      worker = null;
      vipLog('error', 'process.stalled', { stallMs: Date.now() - lastProcessProgress, elapsedMs: Date.now() - processStartedAt });
      failProcessing(new Error('The worker stopped responding (no progress for 45 s). Retry Process — it will reload the model.'));
    }, 5000);
    const readyWorker = await ensureWorkerReady();
    if (readyWorker !== worker) throw new Error('Local ML worker was replaced before processing.');
    const transferred = describeTransferredChannels(channelData, processPlan.sampleRate, { file: source.sourceName || null });
    vipLog('info', 'ingest.worker.transfer', {
      sampleRate: transferred.sampleRate,
      channels: transferred.numberOfChannels,
      frames: transferred.numberOfFrames,
      decodedPcmBytes: transferred.numberOfChannels * transferred.numberOfFrames * 4,
      strategy: 'full',
      // Hash + copy + worker-ready wait before transfer (70 s in the
      // Dec 26 log) — measured so the gap is attributable next time.
      elapsedSinceProcessStartMs: Date.now() - processStartedAt,
    });
    readyWorker.postMessage({ type: 'process', requestId: id, modelIds: [...modelIds],
      channelData, sampleRate: transferred.sampleRate,
      numberOfChannels: transferred.numberOfChannels, numberOfFrames: transferred.numberOfFrames,
      // DSP-01: the plan's processing config (canonical Standard for the
      // Clean Speech default; null for other outcomes — worker schema
      // default). The worker echoes appliedProcessingConfigRevision in
      // its stems reply, closing the provenance loop.
      processingConfig: applyPhoneHeadCapSwitch(processPlan.processingConfig || null),
      route: source._route || null,
    }, channelData.map((channel) => channel.buffer));
  } catch (err) { failProcessing(err); }
}

function onStems(msg) {
  void applyStems(msg).catch((err) => {
    if (msg.requestId === requestSeq) failProcessing(err);
  });
}

/**
 * Install a stems result. Everything that touches the full-length stems
 * (cache copy, mixer AudioBuffers, Raw/Processed/Removed bookkeeping) is
 * copied in time-budgeted slices: done in one task it froze the tab for 5.6 s
 * on a 5-minute file and 20 s on a 15-minute one. A newer request or file
 * (requestSeq bump) stops a stale install between slices.
 */
async function applyStems(msg) {
  if (!processingInFlight || msg.requestId !== requestSeq) return; // stale response
  // Process stays unavailable until the install finishes, so a second click
  // cannot start a duplicate separation mid-install.
  stemsInstalling = true;
  try {
    await installStems(msg);
  } finally {
    // Stems are installed (or the install failed): parked analysis/speaker
    // work and visual loops may resume.
    releaseProcessingGateHold();
    stemsInstalling = false;
    // File/model pickers also wait for the install: a new file mid-install
    // would race the mixer's pending stem swap.
    ui.fileInput.disabled = false;
    ui.modelSelect.disabled = false;
    void refreshPreflight();
  }
}

/**
 * Create the playback mixer and its UI bindings on first use. Idempotent:
 * a second call returns the existing mixer. Throws when the AudioContext
 * cannot be created; callers decide whether that is fatal (full install)
 * or best-effort (first-window preview).
 */
function ensureMixer() {
  if (mixer) return mixer;
  mixer = new PlaybackMixer();
  // −1 dBTP true-peak safety ceiling on playback too, so the preview is
  // exactly what Export writes (renderMix applies the same limiter).
  mixer.setSafetyCeiling(-1);
  // Ensure gate/de-esser worklets finish loading (non-blocking for play).
  void mixer.workletsReady?.().then(() => {
    try {
      globalThis.__vipWorkletStatus = mixer.getWorkletStatus?.();
    } catch { /* ignore */ }
  }).catch(() => {});
  sliderUI = new SliderUI(mixer);
  sliderUI.bind();
  speakerControls = new SpeakerControls(mixer, ui.speakerCardsGrid);
  visualizer = new LandingVisualizer(mixer, ui.waveCanvas, ui.specCanvas);
  // Read-only diagnostics handle for smoke tests and the debug console.
  globalThis.__vipDiagnostics = { mixer, sliderUI, speakerControls, visualizer };
  return mixer;
}

async function installStems({ requestId, clean, noise, sampleRate, passthrough, _cacheKey, gtcrn, route }) {
  vipLog('info', 'stems.received', {
    frames: clean?.[0]?.length || 0,
    channels: clean?.length || 0,
    sampleRate: sampleRate || null,
    passthrough: Boolean(passthrough),
  });
  clearProcessWatch();
  processingInFlight = false;
  stageEnd('isolate');
  stageEnd('model_load');
  setProgress(100);
  hideSpinner();
  const jid = window.__vipLandingJobId || getCurrentJobId();
  if (jid) endJob(jid, passthrough ? 'error' : 'completed');
  window.__vipLandingJobId = null;

  const cacheKey = _cacheKey || ingested?._stemCacheKey;
  const yieldBudget = createYieldBudget();
  const copyChannel = (channel) => copyFloat32Channel(channel, { yieldBudget });
  const current = () => requestId === requestSeq;

  if (passthrough) {
    failProcessing(new Error('Models could not run; no cleaned result was produced.'));
    speakerControls?.clear();
    ui.speakersPanel.hidden = true;
    return;
  }

  const fallbackNoCache = (ingested?._route?.gtcrnEnabled && gtcrn && !gtcrn.applied)
    || (ingested?._route?.effectiveLane === 'htd11k' && route?.effectiveLane !== 'htd11k');
  if (cacheKey && !fallbackNoCache) {
    await setCachedStemsAsync(cacheKey, { clean, noise, sampleRate, passthrough: false }, copyChannel);
    if (!current()) return;
  }
  try {
    ensureMixer();
  } catch (err) {
    // AudioContext may fail on first load if the browser requires a user gesture
    // (autoplay policy) or if the Web Audio API is unavailable.
    failProcessing(new Error(`Failed to initialise audio playback: ${err.message}. Tap Play after processing completes or try a different browser.`));
    speakerControls?.clear();
    ui.speakersPanel.hidden = true;
    return;
  }
  if (!(await mixer.loadStemsAsync(clean, noise, sampleRate)) || !current()) return;
  hasProcessed = true;
  resetComparison();
  // Unified: set processed and compute Removed delta
  try {
    // One store update: the published removed buffer is the worker's
    // residual (noise) stem when present, as the second update used to set.
    await processingController.setProcessedAsync(clean, sampleRate, yieldBudget, {
      isCurrent: current,
      storeRemoved: noise || null,
    });
  } catch {}
  if (!current()) return;
  visualizer.loadStems(clean, noise, mixer.duration());
  syncMuteButtons();
  startOutputMeter();
  updateDownloadButton();
  // Dispatch processed event for premium canvas
  try {
    window.dispatchEvent(new CustomEvent('vip:processed', { detail: { clean, noise, sampleRate } }));
  } catch {}

  for (const el of [ui.playBtn, ui.pauseBtn, ui.stopBtn, ui.rewBtn, ui.fwdBtn,
    ui.muteVoiceBtn, ui.muteNoiseBtn, ui.presetSelect,
    ui.seekSlider, ui.loopBtn, ui.cropInBtn, ui.cropOutBtn, ui.cropClearBtn,
    ui.downloadBtn,
    ...ui.mixSliders]) {
    if (el) el.disabled = false;
  }
  syncTransportRegionUi();
  applyPreset('original', { ...RT_SLIDER_DEFAULTS, noiseReductionSlider: 100 - (processPlan?.background || 0) });
  // A/B arms itself: no extra step before Raw / Processed / Removed switch.
  void armComparison(current);
  quickClean.setState('processed', 'Processing complete. A/B is live: switch Raw and Processed any time (X), adjust Voice and Background, then export the mix.');
  setStatus('Stems ready — compare, listen and export.', 'active');
  const scheduleIdle = globalThis.requestIdleCallback
    ? (cb) => requestIdleCallback(cb, { timeout: 2000 })
    : (cb) => setTimeout(cb, 0);
  scheduleIdle(() => { if (requestId === requestSeq && hasProcessed) void detectSpeakers(clean, sampleRate); });
  // Off-critical-path: run classical analysis on the clean stem and surface
  // detected sources + recommendations in the signal-preview panel.
  // Runs cooperatively via FullAnalysisHost → FullAnalysisWorker. Non-blocking.
  scheduleIdle(() => {
    if (requestId !== requestSeq || !hasProcessed) return;
    // Content-derived key only: a filename would let two different files share analysis.
    const fingerprint = ingested?._stemCacheKey;
    const backend = quickClean.backend === 'webgpu' ? 'webgpu' : 'wasm';
    void getAnalysisInsights()?.analyze(clean, sampleRate, { contentFingerprint: fingerprint, backend });
  });
}

/** Repaints crop/loop UI; null until the transport is wired. */
let syncTransportRegion = null;

/**
 * Wire crop/loop controls once per page, then only repaint. Wiring on every
 * install stacked one click listener per Process (Loop toggled N times per
 * click), and each listener's closure pinned that run's full-length stems.
 * Module scope on purpose: a closure created inside installStems would keep
 * its stems alive through the shared context.
 */
function syncTransportRegionUi() {
  if (syncTransportRegion) {
    syncTransportRegion();
    return;
  }
  syncTransportRegion = wireTransportRegion({
    mixer,
    loopBtn: ui.loopBtn,
    cropInBtn: ui.cropInBtn,
    cropOutBtn: ui.cropOutBtn,
    cropClearBtn: ui.cropClearBtn,
    seekEl: ui.seekSlider,
    regionBar: ui.regionBar,
    onChange: (region) => {
      visualizer?.invalidate?.();
      const el = document.getElementById('landingSelection');
      if (el) el.textContent = formatTransportSelection(region, mixer?.hasCrop?.());
    },
  });
}

// ─── Stem mute toggles ───────────────────────────────────────────────────────

function syncMuteButtons() {
  if (!mixer) return;
  // DS Switch visual state: thumb position (--on) + aria-checked. The label
  // stays static ("Mute Voice"/"Mute Background"); the thumb shows on/off.
  const paint = (btn, muted) => {
    btn.classList.toggle('vip-switch--on', muted);
    btn.setAttribute('aria-checked', String(muted));
  };
  paint(ui.muteVoiceBtn, mixer.isVoiceMuted());
  paint(ui.muteNoiseBtn, mixer.isNoiseMuted());
}

function wireMuteButtons() {
  ui.muteVoiceBtn.addEventListener('click', () => {
    if (!mixer) return;
    mixer.setVoiceMuted(!mixer.isVoiceMuted());
    syncMuteButtons();
  });
  ui.muteNoiseBtn.addEventListener('click', () => {
    if (!mixer) return;
    mixer.setNoiseMuted(!mixer.isNoiseMuted());
    syncMuteButtons();
  });
}

// ─── Output level meter (DS LevelMeter, real RMS from the mixer analyser) ────

let _meterEl = null;     // mounted .vip-meter node
let _meterFill = null;   // cached .vip-meter__fill (driven each frame)
let _meterRead = null;   // cached .vip-meter__val
let _meterRAF = 0;
let _meterTd = null;     // reusable time-domain scratch buffer
let _meterIdle = false;  // true once the meter has been zeroed while paused

/** dBFS amplitude (0..1) → LevelMeter 0..100 (value-100 = dBFS, -100 floor). */
function meterValue(amp) {
  if (amp <= 1e-5) return 0;
  return Math.max(0, Math.min(100, 100 + 20 * Math.log10(amp)));
}

function _meterTick() {
  _meterRAF = requestAnimationFrame(_meterTick);
  // Decorative meter: no analyser reads or DOM writes during Process.
  if (isProcessingGateHeld()) return;
  if (!mixer || !_meterEl) return;
  // Idle when paused/stopped: drop to the floor once, then skip the analyser
  // read and DOM writes until playback resumes (no work on a silent graph).
  if (!mixer.isPlaying()) {
    if (_meterIdle) return;
    _meterIdle = true;
    if (_meterFill) _meterFill.style.width = '0%';
    if (_meterRead) _meterRead.textContent = '-∞';
    return;
  }
  _meterIdle = false;
  let analyser;
  try { analyser = mixer.getAnalyser(); } catch { return; }
  if (!analyser) return;
  const n = analyser.fftSize;
  if (!_meterTd || _meterTd.length !== n) _meterTd = new Float32Array(n);
  analyser.getFloatTimeDomainData(_meterTd);
  let sumSq = 0;
  for (let i = 0; i < n; i++) { const s = _meterTd[i]; sumSq += s * s; }
  const v = meterValue(Math.sqrt(sumSq / n));
  if (_meterFill) _meterFill.style.width = `${v}%`;
  if (_meterRead) _meterRead.textContent = v <= 0 ? '-∞' : (v - 100).toFixed(1);
}

/** Reveal + mount the DS LevelMeter once; the RAF loop drives it from real audio. */
function startOutputMeter() {
  const mount = ui.outputMeterMount;
  if (!mount) return;
  mount.hidden = false;
  if (!_meterEl && DS && DS.LevelMeter) {
    try {
      const el = DS.LevelMeter({ label: 'Output', value: 0, unit: 'dB' });
      if (el instanceof Node) {
        mount.replaceChildren(el);
        _meterEl = el;
        // Cache the dynamic nodes once so the RAF loop never re-queries the DOM.
        _meterFill = el.querySelector('.vip-meter__fill');
        _meterRead = el.querySelector('.vip-meter__val');
      }
    } catch (err) {
      console.warn('[VIP] LevelMeter render error:', err);
    }
  }
  if (!_meterRAF && _meterEl) _meterRAF = requestAnimationFrame(_meterTick);
}

function chunkedMediaActive() {
  return ingested?.strategy === 'chunked' && !mixer?.cleanBuffer;
}

function applyTransportRate(rate) {
  const next = Number(rate);
  if (!Number.isFinite(next)) return;
  mixer?.setPlaybackRate?.(next);
  mediaTransport.setRate?.(next);
  if (ui.videoPlayer) ui.videoPlayer.playbackRate = next;
}

function transportClock() {
  if (chunkedMediaActive()) {
    const dur = mediaTransport.duration() || ingested?.duration || 0;
    const cur = mediaTransport.active() ? mediaTransport.currentTime() : (pendingMediaFrac || 0) * dur;
    return { cur, dur };
  }
  if (!mixer) return { cur: 0, dur: 0 };
  return { cur: mixer.currentTime(), dur: mixer.duration() };
}

async function seekToFraction(frac, { fromSlider = false } = {}) {
  const clamped = Math.max(0, Math.min(1, Number(frac) || 0));
  if (ui.seekSlider && !fromSlider) ui.seekSlider.value = String(Math.round(clamped * 1000));
  if (chunkedMediaActive()) {
    pendingMediaFrac = clamped;
    const dur = mediaTransport.duration() || ingested?.duration || 0;
    if (mediaTransport.active()) mediaTransport.seek(clamped * dur);
    writeTimeReadout(clamped * dur, dur);
    paintSeekFill(ui.seekSlider, clamped * dur, dur);
    return;
  }
  if (!mixer) return;
  try {
    await mixer.seek(clamped * mixer.duration());
    syncVideo();
    writeTimeReadout(mixer.currentTime(), mixer.duration());
    paintSeekFill(ui.seekSlider, mixer.currentTime(), mixer.duration());
  } catch (err) {
    console.warn('[VIP][landing] seek failed:', err);
  }
}

async function seekBy(delta) {
  const { cur, dur } = transportClock();
  if (!dur) return;
  await seekToFraction((cur + delta) / dur);
}

function wireTransport() {
  ui.playBtn.addEventListener('click', async () => {
    try {
      if (chunkedMediaActive()) {
        if (mediaTransport.isPlaying()) {
          pendingMediaFrac = mediaTransport.duration()
            ? mediaTransport.currentTime() / mediaTransport.duration()
            : pendingMediaFrac;
          mediaTransport.pause();
          return;
        }
        mixer?.stop();
        const processed = mediaTransport.source() === 'processed' && chunkedExportFile;
        const useProcessed = processed;
        await mediaTransport.use(useProcessed ? chunkedExportFile : sourceFile, useProcessed ? 'processed' : 'original');
        if (pendingMediaFrac) mediaTransport.seek(pendingMediaFrac * (mediaTransport.duration() || ingested.duration || 0));
        applyTransportRate(ui.speedSelect?.value || 1);
        await mediaTransport.play();
        return;
      }
      if (mixer?.isPlaying()) {
        mixer.pause();
        syncVideo();
        return;
      }
      if (mediaTransport.isPlaying()) mediaTransport.pause();
      applyTransportRate(ui.speedSelect?.value || 1);
      await mixer.play();
      syncVideo();
    } catch (err) { setStatus(err.message, 'error'); }
  });
  ui.pauseBtn.addEventListener('click', () => {
    if (mediaTransport.active()) {
      pendingMediaFrac = (mediaTransport.duration() ? mediaTransport.currentTime() / mediaTransport.duration() : pendingMediaFrac);
      mediaTransport.pause();
      return;
    }
    if (mixer) { mixer.pause(); syncVideo(); }
  });
  // The collapsed dock shows only Play (#pauseBtn lives in the panel), and
  // Play already toggles pause. Reflect that state so the bar control is an
  // honest Play/Pause toggle: label, pressed state and glyph follow playback.
  const syncPlayToggle = () => {
    const btn = ui.playBtn;
    if (!btn) return;
    let playing = false;
    try { playing = !!(mixer?.isPlaying() || mediaTransport.isPlaying()); } catch { playing = false; }
    const label = playing ? 'Pause (Space)' : 'Play (Space)';
    if (btn.getAttribute('aria-label') !== label) {
      btn.setAttribute('aria-label', label);
      btn.title = label;
      btn.setAttribute('aria-pressed', playing ? 'true' : 'false');
      const glyph = btn.querySelector('span[aria-hidden="true"]');
      if (glyph) glyph.textContent = playing ? '⏸' : '▶';
    }
  };
  for (const el of [ui.playBtn, ui.pauseBtn, ui.stopBtn]) el?.addEventListener('click', () => setTimeout(syncPlayToggle, 0));
  setInterval(syncPlayToggle, 250);
  syncPlayToggle();
  ui.stopBtn.addEventListener('click', () => {
    if (mediaTransport.active()) {
      mediaTransport.stop();
      pendingMediaFrac = 0;
    }
    if (mixer) { mixer.stop(); syncVideo(); }
  });
  ui.rewBtn?.addEventListener('click', () => { void seekBy(-10); });
  ui.fwdBtn?.addEventListener('click', () => { void seekBy(10); });
  ui.speedSelect?.addEventListener('change', () => applyTransportRate(ui.speedSelect.value));
  ui.speedDownBtn?.addEventListener('click', () => stepSelect(ui.speedSelect, -1));
  ui.speedUpBtn?.addEventListener('click', () => stepSelect(ui.speedSelect, 1));

  ui.seekSlider?.addEventListener('input', (e) => {
    void seekToFraction(Number(e.target.value) / 1000, { fromSlider: true });
  });

  document.addEventListener('keydown', (event) => {
    const action = transportKeyAction(event);
    if (action === 'play') {
      if (ui.playBtn && !ui.playBtn.disabled) {
        event.preventDefault();
        ui.playBtn.click();
      }
      return;
    }
    if (action === 'seek-back') {
      event.preventDefault();
      void seekBy(-5);
    } else if (action === 'seek-forward') {
      event.preventDefault();
      void seekBy(5);
    }
  });

  // One ticker drives the time readout and keeps the muted video aligned with
  // the mixer clock (covers waveform click-to-seek and natural end-of-stream).
  setInterval(() => {
    if (chunkedMediaActive()) {
      const dur = mediaTransport.duration() || ingested?.duration || 0;
      const cur = mediaTransport.active() ? mediaTransport.currentTime() : pendingMediaFrac * dur;
      writeTimeReadout(cur, dur);
      if (ui.seekSlider && dur > 0 && !mediaTransport.isPlaying()) {
        /* leave the scrubber where the user put it while paused */
      } else if (ui.seekSlider && dur > 0) {
        ui.seekSlider.value = String(Math.round((cur / dur) * 1000));
        paintSeekFill(ui.seekSlider, cur, dur);
      }
      return;
    }
    if (mediaTransport.isPlaying()) mediaTransport.pause();
    if (!mixer) return;
    const cur = mixer.currentTime();
    const dur = mixer.duration();
    writeTimeReadout(cur, dur);
    if (ui.seekSlider && dur > 0) {
      ui.seekSlider.value = String(Math.round((cur / dur) * 1000));
      paintSeekFill(ui.seekSlider, cur, dur);
    }
    syncVideo();
  }, 200);
}

// ─── Drag-and-drop upload ────────────────────────────────────────────────────

function wireDragAndDrop() {
  const zone = ui.uploadPanel;
  if (!zone) return;

  zone.addEventListener('dragover', (e) => {
    e.preventDefault();
    zone.classList.add('upload-panel--dragging');
  });

  zone.addEventListener('dragleave', () => {
    // pointer-events:none on .upload-panel--dragging > * (see landing.css)
    // prevents child elements from absorbing drag events, so dragleave only
    // fires when the pointer genuinely exits the panel — no relatedTarget
    // check needed (and relatedTarget is null on Safari anyway).
    zone.classList.remove('upload-panel--dragging');
  });

  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    zone.classList.remove('upload-panel--dragging');
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (!file) return;
    primeAudioGesture().catch(() => {}).finally(() => {
      ingestFrom(file).catch((err) => {
        console.error('[VIP][landing] drop import failed:', err);
        setStatus(err?.message || 'Import failed', 'error');
      });
    });
  });
}

// ─── Boot ────────────────────────────────────────────────────────────────────

if (ui.fileInput?.setAttribute) ui.fileInput.setAttribute('accept', getFileInputAccept());
guardSinglePicker(ui.fileInput);
ui.fileInput.addEventListener('click', () => { primeAudioGesture().catch(() => {}); });
ui.fileInput.addEventListener('change', onFileChosen);
fixUploadTouchTargets();
wireUploadDropZone();
warnIfNotServed();
window.addEventListener('error', (event) => {
  if (event.message && !String(event.message).includes('ResizeObserver')) {
    setStatus(`App error: ${event.message}`, 'error');
  }
});
window.addEventListener('unhandledrejection', (event) => {
  const classified = classifyClientRejection(event.reason, { ingestInFlight });
  event.preventDefault();
  if (classified.kind === 'ui') {
    console.error('[VIP][landing] status UI update failed; import state was left unchanged:', event.reason);
    return;
  }
  console.error('[VIP][landing] unhandled rejection:', event.reason);
  if (classified.status) setStatus(classified.status, 'error');
});
// Hybrid route toggle: Auto / Music / Speech-Noise. Persisted; read by
// StemSeparation via localStorage 'vip-route-mode' at Process time.
{
  const routeBtns = { auto: $('routeAutoBtn'), music: $('routeMusicBtn'), 'speech-noise': $('routeSpeechBtn') };
  const routeStatus = $('routeModeStatus');
  let routeMode = 'auto';
  let loadedChannels = null; // known after import; mono must not read as HTD
  const applyRoute = (mode) => {
    routeMode = ['auto', 'music', 'speech-noise'].includes(mode) ? mode : 'auto';
    try { localStorage.setItem('vip-route-mode', routeMode); } catch { /* private mode */ }
    for (const [k, b] of Object.entries(routeBtns)) b?.setAttribute('aria-pressed', String(k === routeMode));
    if (routeStatus) routeStatus.textContent = routeModeLabel(routeMode, loadedChannels);
  };
  let saved = 'auto';
  try { saved = localStorage.getItem('vip-route-mode') || 'auto'; } catch { /* ignore */ }
  applyRoute(saved);
  for (const [mode, b] of Object.entries(routeBtns)) b?.addEventListener('click', () => applyRoute(mode));
  window.addEventListener('vip:fileImported', (e) => {
    const n = e.detail?.channelData?.length;
    loadedChannels = Number.isFinite(n) && n > 0 ? n : null;
    applyRoute(routeMode);
  });
}
{
  const gt = $('gtcrnToggleBtn'), ht = $('htdOptInBtn');
  const syncToggles = () => {
    let g = '1', h = '0';
    try { g = localStorage.getItem('vip-gtcrn-cascade') === '0' ? '0' : '1'; h = localStorage.getItem('vip-htd11k-separation') === '1' ? '1' : '0'; } catch { /* ignore */ }
    gt?.setAttribute('aria-pressed', String(g === '1'));
    ht?.setAttribute('aria-pressed', String(h === '1'));
  };
  gt?.addEventListener('click', () => { try { localStorage.setItem('vip-gtcrn-cascade', gt.getAttribute('aria-pressed') === 'true' ? '0' : '1'); } catch {} syncToggles(); });
  ht?.addEventListener('click', () => { try { localStorage.setItem('vip-htd11k-separation', ht.getAttribute('aria-pressed') === 'true' ? '0' : '1'); } catch {} syncToggles(); });
  syncToggles();
}
ui.processBtn.addEventListener('click', onProcess);
bindMemoryProfileSelect(document.getElementById('memoryProfile'), {
  onChange: () => { recomputeMemoryPlan(); },
});
void showDriveConfigStatus();
foldParagraph(document.getElementById('outcomeHelp'), 'What happens after import?', 'outcome-help');
mountExplainBullets(document.getElementById('quickCleanStatus')?.parentElement, INGESTION_EXPLAINS);
(() => {
  const transport = document.getElementById('landingTransport');
  if (!transport) return;
  // Cancel travels with Process: with the dock closed it used to stay in the
  // collapsed panel, so a running job could not be cancelled from the bar.
  const placeProcess = () => {
    for (const button of [ui.processBtn, ui.cancelProcessBtn]) {
      placeProcessButton({
        open: transport.open,
        bar: document.getElementById('landingProcessBar'),
        slot: document.getElementById('landingProcessSlot'),
        button,
      });
    }
  };
  transport.addEventListener('toggle', placeProcess);
  guardTransportSummary(transport);
  let store = null;
  try { store = globalThis.localStorage; } catch { store = null; }
  bindTransportOpen(transport, store, 'vip.landing.transportOpen');
  // After the closed default. A toggle from that assignment also places it;
  // this call covers browsers that do not fire toggle for the assignment.
  placeProcess();
  watchTransportStatus({
    ready: document.getElementById('landingReady'),
    status: document.getElementById('landingTransportStatus'),
    sources: ['quickCleanStatus', 'statusText'].map((id) => document.getElementById(id)),
    read: () => readQuickCleanStatus(
      document.getElementById('quickCleanStatus'),
      document.getElementById('statusText'),
    ),
  });
  // Leave the tilted mixer. perspective on that card would trap position:fixed.
  if (transport.parentElement !== document.body) document.body.append(transport);
  // Floating hover box: same transport dock (Play / seek / Isolate & Enhance
  // in the bar), plus pause/stop proxies that click the real controls, and a
  // Hide toggle that makes it completely disappear behind an edge tab.
  const edgeTab = document.getElementById('hoverBoxEdgeTab');
  if (edgeTab && edgeTab.parentElement !== document.body) document.body.append(edgeTab);
  bindHoverBoxVisibility({
    box: transport,
    hideButton: document.getElementById('hoverBoxHideBtn'),
    edgeTab,
    storage: store,
    key: 'vip.landing.hoverBoxHidden',
  });
  for (const [proxyId, target] of [['hoverPauseBtn', ui.pauseBtn], ['hoverStopBtn', ui.stopBtn]]) {
    const proxy = document.getElementById(proxyId);
    if (!proxy || !target) continue;
    const sync = () => { proxy.disabled = target.disabled; };
    proxy.addEventListener('click', () => { if (!target.disabled) target.click(); });
    sync();
    if (typeof MutationObserver === 'function') {
      new MutationObserver(sync).observe(target, { attributes: true, attributeFilter: ['disabled'] });
    }
  }
})();
ui.modelSelect.addEventListener('change', () => {
  if (ui.modelSelect.value === ENHANCE_OUTCOME_ID && enhanceGuard.warned) {
    // Informed, explicit override AFTER the hazard notice: honor it, with the
    // advisory kept visible (reversible — any other outcome is one click away).
    enhanceGuard.overridden = true;
    applyEnhanceGuard();
    void refreshPreflight();
  } else {
    applyEnhanceGuard();
    void refreshPreflight();
  }
});
for (const [lane, id] of Object.entries(COMPARE_BUTTONS)) {
  $(id)?.addEventListener('click', async () => {
    try {
      await selectComparison(lane);
    } catch (err) { setComparisonStatus(`Playback failed: ${err.message}. Try Play again.`); }
  });
}
// X (platform shortcut) and the premium A/B Switch both land here.
window.addEventListener('vip:abToggle', () => { toggleComparison(); });
document.addEventListener('input', (event) => {
  if (event.target.matches('input[type="range"]') && event.target.id !== 'seekSlider') {
    // A/B stays live; only the level match is refreshed once edits settle.
    // Runs on every slider frame, so it must never throw.
    scheduleLevelMatch();
  }
  if (event.target.id === 'noiseReductionSlider') event.target.setAttribute('aria-valuetext', `${100 - Number(event.target.value)} percent background retained`);
});
for (const id of ['muteVoiceBtn', 'muteNoiseBtn', 'presetSelect', 'speakerCardsGrid']) {
  $(id)?.addEventListener('click', () => scheduleLevelMatch());
  $(id)?.addEventListener('change', () => scheduleLevelMatch());
}
$('downloadVideoBtn')?.addEventListener('click', () => { void onDownloadProcessed({ video: true }); });
$('downloadProvenanceBtn')?.addEventListener('click', () => { downloadLastProvenance(); });
ui.cancelProcessBtn?.addEventListener('click', () => { cancelLandingJob(); });
ui.presetSelect.addEventListener('change', () => applyPreset(ui.presetSelect.value));
ui.downloadBtn?.addEventListener('click', () => { onDownloadProcessed().catch(() => {}); });
ui.openDriveBtn?.addEventListener('click', () => { onOpenFromDrive().catch(() => {}); });
ui.saveDriveBtn?.addEventListener('click', () => { onSaveToDrive().catch(() => {}); });
wireReadouts();
wireSliderHints();
wireTransport();
wireMuteButtons();
wireDragAndDrop();
mountBadge();
try { mountLiveDiagnostics('stems'); vipLog('info', 'stems.boot', { page: 'stems' }); }
catch (err) { console.warn('[VIP][diagnostics] mount failed:', err?.message || err); }
try { getWorker(); } catch (err) { quickClean.setBackend('unavailable'); quickClean.setState('error', err.message); }
void refreshPreflight();
wireClearLocalData();
setStatus('Idle — choose a file to begin', '');

/**
 * Privacy panel: Clear Local Data (library, OPFS/IDB, stems, model cache).
 */
function wireClearLocalData() {
  const btn = document.getElementById('clearLocalDataBtn');
  const statusEl = document.getElementById('clearLocalDataStatus');
  if (!btn) return;
  btn.addEventListener('click', async () => {
    const ok = confirm(
      'Clear ALL local VoiceIsolate data on this device?\n\n'
      + 'Deletes the library, cached stems, embeddings, and model cache. '
      + 'No audio ever left this device.',
    );
    if (!ok) return;
    btn.disabled = true;
    if (statusEl) statusEl.textContent = 'Clearing…';
    try {
      const { clearAllLocalData } = await import('/src/core/ClearLocalData.js');
      const result = await clearAllLocalData({ includeModels: true });
      if (!result.complete) {
        btn.disabled = false;
        const msg = `Some local data could not be cleared (${result.failures.join('; ')}). Close other VoiceIsolate tabs and try again.`;
        if (statusEl) statusEl.textContent = msg;
        setStatus(msg, 'error');
        return;
      }
      if (statusEl) {
        statusEl.textContent = `Cleared ${result.filesRemoved} file(s), ${result.localStorageKeys} keys. Reloading…`;
      }
      setStatus('Local data cleared — reloading…', 'active');
      setTimeout(() => location.reload(), 500);
    } catch (err) {
      btn.disabled = false;
      const msg = err?.message || String(err);
      if (statusEl) statusEl.textContent = `Failed: ${msg}`;
      setStatus(`Clear Local Data failed: ${msg}`, 'error');
    }
  });
}
mountDesktopUpdateBanner();
window.addEventListener('pagehide', () => { clearProcessWatch(); levelMatchAbort?.abort(); clearTimeout(levelMatchTimer); worker?.terminate(); analysisInsights?.dispose(); });
