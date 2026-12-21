const {sortformerActivityToSegments,sortformerSpeakerStems,sortformerEnabled,SORTFORMER}=require('../src/core/SortformerDiarization.js');
describe('Sortformer opt-in adapter',()=>{
 test('default off, opt-in key',()=>{expect(sortformerEnabled({localStorage:{getItem:()=>null}})).toBe(false);
  expect(sortformerEnabled({localStorage:{getItem:k=>k==='vip-sortformer-diarization'?'1':null}})).toBe(true);});
 test('activity to segments max 4',()=>{
  const a=[...Array(10)].map(()=>[.9,.1,0,0]).concat([...Array(10)].map(()=>[.1,.85,0,0]),[...Array(5)].map(()=>[0,0,0,0]));
  const s=sortformerActivityToSegments(a); expect(s.map(x=>x.speakerId)).toEqual(['S1','S2']);
  expect(s[0]).toMatchObject({start:0,end:0.8}); expect(s[1].end).toBe(1.6);});
 test('speaker stems gate clean stem',()=>{
  const clean=new Float32Array(16000).fill(0.5);
  const stems=sortformerSpeakerStems(clean,[{speakerId:'S1',start:0,end:.5},{speakerId:'S2',start:.5,end:1}],16000);
  expect(Math.abs(stems.S1[4000])).toBeCloseTo(.5); expect(stems.S1[12000]).toBe(0);
  expect(Math.abs(stems.S2[12000])).toBeCloseTo(.5);});
 test('manifest pinned, not bundled',()=>{expect(SORTFORMER.sha256).toMatch(/^[0-9a-f]{64}$/);expect(SORTFORMER.maxSpeakers).toBe(4);});
});
