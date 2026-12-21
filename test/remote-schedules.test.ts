import {it,expect} from 'vitest';
import {timeInput,schedulePatch,scheduleState} from '../services/hub/remote-schedules.js';
const task={title:'Timer',prompt:'Keep these rules\nexactly',minutes:15,mode:'repeat',runAt:undefined};
const values={title:task.title,prompt:task.prompt,minutes:'15',mode:task.mode,at:''};
it('edits rules without resetting time; unchanged first time remains omitted, including past times',()=>{
 expect(schedulePatch(task,{...values,prompt:'New rules'})).toEqual({prompt:'New rules'});
 expect(schedulePatch(task,values)).toEqual({});
 const past=Date.now()-3600000;
 expect(schedulePatch({...task,runAt:past},{...values,at:timeInput(past),title:'New name'})).toEqual({title:'New name'});
});
it('changes/clears exact local time, preserving a minute-rounded untouched timestamp',()=>{
 const now=Date.now(),future=now+3600000,at=timeInput(future);
 expect(schedulePatch(task,{...values,at},now).runAt).toBe(new Date(at).getTime());
 expect(schedulePatch({...task,runAt:future},{...values,at},now)).toEqual({});
 expect(schedulePatch({...task,runAt:future},values,now)).toEqual({runAt:null});
 expect(timeInput(undefined)).toBe('');
});
it('rejects malformed, past, distant times and invalid intervals/rules',()=>{
 for(const patch of [{minutes:'0'},{minutes:'1.5'},{minutes:'10081'},{prompt:''},{title:''},{at:'bad'},{at:timeInput(Date.now()-3600000)},{at:timeInput(Date.now()+9*86400000)}])expect(()=>schedulePatch(task,{...values,...patch})).toThrow();
});
it('distinguishes paused, uncertain, waiting and fired timers without claiming the agent completed',()=>{
 expect(scheduleState({enabled:false,state:'sent'})).toBe('Сработал');
 expect(scheduleState({enabled:false,state:'error'})).toMatch(/паузе.*ошибка/);
 expect(scheduleState({enabled:true,state:'waiting'})).toMatch(/свободного/);
 expect(scheduleState({enabled:true,state:'dispatching'})).toBe('Отправляется');
});
