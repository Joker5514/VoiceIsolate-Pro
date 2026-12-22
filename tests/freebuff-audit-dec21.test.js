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
