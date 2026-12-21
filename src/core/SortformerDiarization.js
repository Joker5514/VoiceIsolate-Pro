'use strict';
/**
 * NVIDIA Sortformer (opt-in) — pure activity→segments/stems adapter.
 * Model: nvidia/diar_streaming_sortformer_4spk-v2, ONNX export
 * OpenVoiceOS-Model-Exports/sortformer-onnx (CC-BY-4.0, attribution NVIDIA).
 * 492MB step graph is NOT bundled; mel front-end + streaming cache loop
 * (speakeronnx) must supply activity [frames][4] at 80ms/frame, 16kHz mono.
 * Max 4 speakers; extra voices merge into those four.
 */
export const SORTFORMER = Object.freeze({
  id:'sortformer-4spk-v2', maxSpeakers:4, frameSeconds:0.08, sampleRate:16000,
  file:'diar_streaming_sortformer_4spk-v2.onnx',
  sha256:'712ec6645b2ff88bfc74969a4ea8964a673759e92ee38205c49c86253e7f7b63',
  sizeBytes:492000000, license:'CC-BY-4.0',
  source:'https://huggingface.co/OpenVoiceOS-Model-Exports/sortformer-onnx',
  optInKey:'vip-sortformer-diarization',
});
export function sortformerEnabled(env=globalThis){
  if(env.VIP_SORTFORMER_DIARIZATION===true) return true;
  try{return env.localStorage?.getItem?.(SORTFORMER.optInKey)==='1';}catch{return false;}
}
/** activity: array-like frames x 4 probabilities -> non-overlapping segments (argmax over threshold) */
export function sortformerActivityToSegments(activity,{frameSeconds=SORTFORMER.frameSeconds,threshold=0.5,minSegmentSec=0.24}={}){
  const segs=[]; let cur=null;
  const flush=(endFrame)=>{ if(cur && (endFrame-cur.startFrame)*frameSeconds>=minSegmentSec)
    segs.push({speakerId:`S${cur.speaker+1}`,label:`Speaker ${cur.speaker+1}`,start:+(cur.startFrame*frameSeconds).toFixed(3),end:+(endFrame*frameSeconds).toFixed(3),confidence:+(cur.sum/Math.max(1,endFrame-cur.startFrame)).toFixed(3),method:'sortformer'}); cur=null; };
  for(let f=0;f<activity.length;f++){
    const row=activity[f]; let best=-1,bv=threshold;
    for(let s=0;s<Math.min(4,row.length);s++) if(row[s]>bv){bv=row[s];best=s;}
    if(best<0){flush(f);continue;}
    if(!cur||cur.speaker!==best){flush(f);cur={speaker:best,startFrame:f,sum:bv};}
    else cur.sum+=bv;
  }
  flush(activity.length); return segs;
}
/** Gate clean stem per speaker: returns {S1:Float32Array,...} copies, others zeroed, 10ms fades. */
export function sortformerSpeakerStems(clean,segments,sampleRate){
  const out={};
  for(const seg of segments){
    out[seg.speakerId]??=new Float32Array(clean.length);
    const a=Math.max(0,Math.floor(seg.start*sampleRate)), b=Math.min(clean.length,Math.ceil(seg.end*sampleRate));
    const fade=Math.min(Math.floor(0.01*sampleRate),Math.max(1,(b-a)>>1));
    for(let i=a;i<b;i++){const g=Math.min(1,(i-a)/fade,(b-1-i)/fade);out[seg.speakerId][i]=clean[i]*Math.max(0,g);}
  }
  return out;
}
export default SORTFORMER;
