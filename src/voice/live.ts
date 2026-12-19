import {defaultAsr, transcribeAudio, type AsrSettings} from './asr';
import {seamWave} from './refinement';

export const liveKey = 'enki.giga-preview.v1';
export function supportsLive(settings:AsrSettings) {
    return settings.endpoint === defaultAsr.endpoint && settings.model === defaultAsr.model && settings.language === 'ru';
}
export async function liveAvailable() {
    if (!('__TAURI_INTERNALS__' in window)) return false;
    try {
        const {invoke}=await import('@tauri-apps/api/core');
        return await invoke<boolean>('giga_preview_available');
    } catch { return false; }
}
export async function useLiveCapture(settings:AsrSettings) {
    try { return supportsLive(settings) && localStorage.getItem(liveKey)==='1' && await liveAvailable(); }
    catch { return false; }
}

// Only whole spoken terms, never identifiers, literal paths or ambiguous «экспресс».
const terms:Record<string,string>={
    'эмсипи':'MCP','эм си пи':'MCP','эм си пи сервер':'MCP-сервер',
    'си ай си ди':'CI/CD','cicd':'CI/CD','пи си ай экспресс':'PCI Express',
    'пи си ай экспрес':'PCI Express','фри кад':'FreeCAD','джейсон':'JSON',
    'гитхаб':'GitHub','докер компоуз':'Docker Compose','docker compose':'Docker Compose','джи пи ю':'GPU',
    'си пи ю':'CPU','эй пи ай':'API','эс эс аш':'SSH',
};
const term=new RegExp('(?<![\\p{L}\\p{N}_./@:\\\\-])(?:'+Object.keys(terms).sort((a,b)=>b.length-a.length).join('|')+')(?![\\p{L}\\p{N}_/@:\\\\-]|\\.[\\p{L}\\p{N}_/])','giu');
export function technicalSpeech(text:string) {
    return text.split(/(`[^`\n]*`|«[^»\n]*»|"[^"\n]*")/).map((part,i)=>i%2?part:part.replace(term,s=>terms[s.toLowerCase()]??s)).join('');
}

const endpoint='http://192.168.31.59:18089/v1/audio/transcriptions';
const rate=16000;
// The six-second window eventually moves past the first word. Keep its
// prefix only with an unambiguous multi-word match; never commit a hypothesis.
export function rollingPreview(previous:string, next:string) {
    const tokens=(s:string)=>[...s.matchAll(/[\p{L}\p{N}]+/gu)];
    const a=tokens(previous), b=tokens(next);
    const anchors=new Set<number>();
    for(let j=0;j<=2;j++) for(let i=0;i<=Math.min(10,a.length-3);i++) {
        if(b.length-j<3)continue;
        if([0,1,2].every(k=>a[i+k][0].toLowerCase()===b[j+k][0].toLowerCase())) anchors.add(i-j);
    }
    if(anchors.size!==1)return next;
    const [at]=anchors;
    return at>0 ? previous.slice(0,a[at].index)+next : next;
}
export type Preview = {id:string; text:string};
export class LivePreview {
    private controller=new AbortController();
    private node?:ScriptProcessorNode;
    private source?:MediaStreamAudioSourceNode;
    private buffer=new Float32Array(rate*6);
    private offset=0;
    private sum=0;
    private size=0;
    private count=0;
    private next=rate/2;
    private busy=false;
    private pending?:{wav:Blob;id:string;rolling:boolean};
    private voiced=false;
    private id='';
    private failures=0;
    private previous='';
    constructor(private show:(value:Preview)=>void,private transcribe=transcribeAudio) {}
    attach(context:AudioContext,stream:MediaStream) {
        // A muted parallel tap: the journal's MediaRecorder stays authoritative.
        this.node=context.createScriptProcessor(4096,1,1);
        this.source=context.createMediaStreamSource(stream);
        this.node.onaudioprocess=e=>this.feed(e.inputBuffer.getChannelData(0),e.inputBuffer.sampleRate);
        this.source.connect(this.node);
        this.node.connect(context.destination);
    }
    begin(id:string) { this.pending=undefined;this.voiced=false;this.previous=''; this.id=id; this.offset=this.sum=this.size=this.count=0; this.next=rate/2; }
    feed(samples:Float32Array, hz:number) {
        if (!this.id || this.controller.signal.aborted || this.failures>=3 || hz<rate || !Number.isFinite(hz)) return;
        for (const value of samples) {
            if(Math.abs(value)>.008)this.voiced=true;
            this.sum+=value; this.size++; this.offset+=rate;
            if (this.offset<hz) continue;
            this.buffer[this.count++%this.buffer.length]=this.sum/this.size;
            this.offset-=hz; this.sum=this.size=0;
        }
        if(this.count<this.next) return;
        this.next=this.count+rate/2;
        if(!this.voiced)return;
        this.voiced=false;
        const length=Math.min(this.count,this.buffer.length);
        const audio=new Float32Array(Math.max(rate,length));
        for(let i=0;i<length;i++) audio[audio.length-length+i]=this.buffer[(this.count-length+i)%this.buffer.length];
        const half=Math.floor(audio.length/2);
        const wav=seamWave(audio.subarray(0,half),audio.subarray(half),0);
        if(!wav)return;
        // One in flight plus one replaceable snapshot. Silence must not evict speech.
        this.pending={wav,id:this.id,rolling:this.count>this.buffer.length};
        this.pump();
    }
    private pump(){
        if(this.busy || !this.pending || this.controller.signal.aborted || this.failures>=3)return;
        const {wav,id,rolling}=this.pending;
        this.pending=undefined;
        this.busy=true;
        void this.transcribe(wav,{endpoint,model:'gigaam-v4-preview',language:'ru'},this.controller.signal,{allowEmpty:true}).then(text=>{
            this.failures=0;
            if(text && this.id===id && !this.controller.signal.aborted){
                const next=technicalSpeech(text);
                this.previous=rolling?rollingPreview(this.previous,next):next;
                this.show({id,text:this.previous});
            }
        }).catch(()=>{if(this.id===id)this.failures++;}).finally(()=>{this.busy=false;this.pump();});
    }
    close() {
        this.pending=undefined;
        this.controller.abort();
        if(this.node)this.node.onaudioprocess=null;
        try { this.source?.disconnect();this.node?.disconnect(); } catch { /* already detached */ }
        this.buffer.fill(0);
    }
}
