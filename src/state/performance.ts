const fields=['ttft','decode','prefill','fresh','reused','accepted','proposed','used','total','load','watts','temp'] as const;
export type GenerationSample = { calls:number; limits:number; retries:number; repeats:number; cap:number; output:number; reasoning:number; elapsed:number; stopped:boolean };
export type PerformanceStats=Partial<Record<typeof fields[number],number>>;
export function parseStats(value:unknown):PerformanceStats|undefined {
  if(!value||typeof value!=='object'||Array.isArray(value))return;
  const stats:PerformanceStats={};
  for(const key of fields){
    const v=(value as Record<string,unknown>)[key];
    if(v===undefined)continue;
    if(typeof v!=='number'||!Number.isFinite(v)||v<0||v>1e9)return;
    stats[key]=v;
  }
  if((stats.used??0)>(stats.total??0)||(stats.load??0)>100||(stats.reused??0)>100||(stats.accepted??0)>(stats.proposed??0))return;
  return stats;
}
