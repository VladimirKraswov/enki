import {it,expect} from 'vitest';
import {queueExpected,queueAllowed} from '../services/hub/remote-queue.js';
const item={id:'q',text:'Запрос',model:{providerID:'p',modelID:'m'},state:'ready',attachments:[{id:'a',name:'photo.png'}]};
const context={connected:true,online:true,stale:false,busy:false,capable:true,canSteer:true};
it('shows correction only when the live turn accepts it and never acts while stale/offline/busy',()=>{
  expect(queueAllowed(context,item)).toEqual({edit:true,remove:true,steer:true});
  for(const patch of [{stale:true},{online:false},{connected:false},{busy:true},{capable:false}])expect(queueAllowed({...context,...patch},item)).toEqual({edit:false,remove:false,steer:false});
  expect(queueAllowed({...context,canSteer:false},item)).toEqual({edit:true,remove:true,steer:false});
});
it('guards sending/uncertain/held items and versions text, model and attachment identities',()=>{
  expect(queueAllowed(context,{...item,state:'sending'})).toEqual({edit:false,remove:false,steer:false});
  expect(queueAllowed(context,{...item,state:'uncertain'})).toEqual({edit:false,remove:true,steer:false});
  expect(queueAllowed(context,{...item,held:true})).toEqual({edit:true,remove:false,steer:false});
  expect(queueExpected(item)).toEqual([item.text,item.model,item.attachments]);
  expect(queueExpected({...item,held:true})).toEqual(queueExpected(item));
});
