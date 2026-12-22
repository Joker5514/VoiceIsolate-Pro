const fs=require('fs');const path=require('path');
test('AUD-001 hero Process CTA disabled pre-upload/busy',()=>{
 const s=fs.readFileSync(path.join(__dirname,'../public/app/app.js'),'utf8');
 expect(s).toContain('cta.disabled = !enableProcess || busy');
});
test('AUD-002 WhisperHunter visible touch target CSS',()=>{
 const css=fs.readFileSync(path.join(__dirname,'../public/app/style.css'),'utf8');
 const mob=fs.readFileSync(path.join(__dirname,'../public/app/mobile.css'),'utf8');
 expect(css).toMatch(/#btn-whisper-hunter \{[^}]*display: inline-flex !important/);
 expect(mob).toMatch(/#btn-whisper-hunter \{[^}]*min-height:/);
});
test('AUD-003 DSP-only copy, no ASR claim',()=>{
 const h=fs.readFileSync(path.join(__dirname,'../public/app/index.html'),'utf8');
 expect(h).toContain('does not transcribe speech or run ASR');
});
test('AUD-002 layout guard + AUD-004 compare title + AUD-007 fingerprint',()=>{
 const w=fs.readFileSync(path.join(__dirname,'../public/app/whisper-hunter.js'),'utf8');
 expect(w).toContain('ensureWhisperHunterLayout'); expect(w).toContain('ResizeObserver');
 const i=fs.readFileSync(path.join(__dirname,'../public/index.html'),'utf8');
 expect(i).toMatch(/compareRemovedBtn[^>]*disabled[^>]*title=/);
 const t=fs.readFileSync(path.join(__dirname,'../src/core/DeviceAutoTuner.js'),'utf8');
 expect(t).toContain('diarizerOptIn'); expect(t).toContain('modelId'); expect(t).toContain('JSON.stringify(s.params)');
 expect(t).toMatch(/Math\.min\(preset\.maxWorkers, \(Number\(tuning\.hardwareConcurrency\)\|\|2\) - 1/);
});
test('AUD-005 export progress clamped monotonic source',()=>{
 const o=fs.readFileSync(path.join(__dirname,'../src/pipeline/ExportOrchestrator.js'),'utf8');
 expect(o).toContain('Math.max(0, Math.min(1, data.progress))');
});
