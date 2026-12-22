// Allowlisted numeric samples only. Never forward prompts, headers or opaque vendor payloads.
export interface PerformanceSample {
  ttft?:number; decode?:number; prefill?:number; fresh?:number; reused?:number;
  accepted?:number; proposed?:number;
  used?:number; total?:number; load?:number; watts?:number; temp?:number;
}
const obj=(x:unknown):Record<string,unknown>=>x&&typeof x==='object'&&!Array.isArray(x)?x as Record<string,unknown>:{};
const valid=(x:unknown,max=1e8):x is number=>typeof x==='number'&&Number.isFinite(x)&&x>=0&&x<=max;
export function gpuSample(raw:unknown):PerformanceSample|undefined {
  const {used,total,load,watts,temp}=obj(raw);
  if(valid(total,1048576)&&total>0&&valid(used,total)&&valid(load,100)&&valid(watts,3000)&&valid(temp,150))return {used,total,load,watts,temp};
}
export function requestSample(frame:unknown):PerformanceSample|undefined {
  const {usage,metrics}=obj(frame),u=obj(usage),m=obj(metrics),spec=obj(m.speculative_decoding);
  const input=u.prompt_tokens,output=u.completion_tokens,cached=obj(u.prompt_tokens_details).cached_tokens;
  const first=m.time_to_first_token_ms,queue=m.queue_time_ms,gen=m.generation_time_ms;
  if(!valid(input)||!Number.isInteger(input)||!input)return;
  const sample:PerformanceSample={};
  if(valid(first)&&first>0)sample.ttft=first/1000;
  if(valid(gen)&&gen>0&&valid(output)&&Number.isInteger(output)&&output>1)sample.decode=1000*(output-1)/gen;
  if(valid(cached,input)&&Number.isInteger(cached)){
    sample.fresh=input-cached;sample.reused=100*cached/input;
    // Effective prompt throughput: TTFT excluding server queue. Not pure GPU kernel time.
    if(sample.fresh&&valid(first)&&valid(queue)&&first>queue)sample.prefill=sample.fresh*1000/(first-queue);
  }
  const steps=spec.num_spec_steps,n=spec.num_accepted_draft_tokens,k=spec.num_spec_tokens;
  if(valid(steps)&&steps>0&&Number.isInteger(steps)&&valid(k,1024)&&k>0&&Number.isInteger(k)&&valid(n,k*steps)&&Number.isInteger(n)){
    sample.accepted=n/steps;sample.proposed=k;
  }
  return Object.keys(sample).length?sample:undefined;
}
