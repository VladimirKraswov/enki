export interface MotionClip {
 motion:'idle'|'walk'|'run'|'jump'|'fall'|'land'; size:number; frames:number; fps:number; loop:boolean; anchor:number[]; warnings:string[];
}
export interface PosePoint {x:number;y:number;score:number;valid:boolean;name:string;source:string}
export interface GeneratedImage {pose?:{points:PosePoint[]};name:string;url:string;width?:number;height?:number;alpha?:boolean;matte?:{warning?:string|null};clip?:MotionClip}
export function motionClip(image:GeneratedImage) {
 const c=image.clip;
 if(!c || !['idle','walk','run','jump','fall','land'].includes(c.motion) || !Number.isInteger(c.size) || c.size<32 || c.size>256
   || !Number.isInteger(c.frames)||c.frames<4||c.frames>12||c.frames*c.size>2048||image.width!==c.frames*c.size||image.height!==c.size
   || !Number.isInteger(c.fps)||c.fps<2||c.fps>30||typeof c.loop!=='boolean'||!Array.isArray(c.anchor)||c.anchor.length!==2
   || !c.anchor.every(n=>Number.isFinite(n)&&n>=0&&n<=c.size)||!Array.isArray(c.warnings)||c.warnings.length>8
   || !c.warnings.every(w=>typeof w==='string'&&w.length<=160))return undefined;
 return c;
}
export interface ImageResult {
 enkiImages:1;status:string;images:GeneratedImage[];
 review?:{attempt:number; images_supplied:number; correction_reason?:string; previous_id?:string};
}
export function correctionPair(results:readonly ImageResult[]) {
 if (results.length !== 2) return false;
 const review=results[1].review;
 return results[0].review?.attempt===1 && review?.attempt===2 && typeof review.correction_reason==='string' && !!review.correction_reason.trim()
  && typeof review.previous_id==='string' && /^[a-f0-9-]{36}$/.test(review.previous_id)
  && results[0].images[0]?.url.includes('/'+review.previous_id+'/') === true;
}
const generated=/\/\.enki\/generated-images\/[a-f0-9-]{36}\/image-\d{2}\.png$/;
export function generatedFileUrl(value:unknown):value is string{
 if(typeof value!=='string'||value.length>8192)return false;
 try{const u=new URL(value);return u.protocol==='file:'&&!u.host&&!u.search&&!u.hash&&generated.test(decodeURIComponent(u.pathname))}catch{return false}
}
export function imageResult(output:unknown):ImageResult|null{
 if(typeof output!=='string'||output.length>32768||!output.includes('"enkiImages"'))return null;
 // SDK history projects Vision blocks as these exact trailing markers. Keep
 // the original size/path limits and reject every other non-JSON suffix.
 const json=output.replace(/(?:\n\[изображение\]){1,8}$/u,'');
 try{const r=JSON.parse(json);if(r.enkiImages!==1||typeof r.status!=='string'||!Array.isArray(r.images)||r.images.length>8||!r.images.every((i:GeneratedImage)=>i&&typeof i.name==='string'&&/^image-\d{2}\.png$/.test(i.name)&&generatedFileUrl(i.url)))return null;return r}catch{return null}
}

// A streamed turn re-renders on every delta: parse each tool output once. The
// reducer replaces a changed part object, so identity is an exact cache key.
const parsed=new WeakMap<object,ImageResult|null>();
function partImageResult(part:{state?:{output?:string}}):ImageResult|null{
 const state=part.state;if(!state)return null;
 if(parsed.has(state))return parsed.get(state)!;
 const result=imageResult(state.output);parsed.set(state,result);return result;
}
/** Keep completed assets visible when work details are folded; repeated retrievals do not duplicate cards. */
export function turnImageResults(parts:readonly {state?:{output?:string}}[]):ImageResult[]{
 const seen=new Set<string>(),out:ImageResult[]=[];
 for(const p of parts){if(out.length>=16)break;const r=partImageResult(p);if(!r)continue;const images=r.images.filter(i=>{if(seen.has(i.url))return false;seen.add(i.url);return true});if(images.length)out.push({...r,images})}
 return out;
}
