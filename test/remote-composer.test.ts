import {expect,it} from 'vitest';
import {composerPresentation,sameComposerIntent} from '../services/hub/remote-composer.js';

const base={running:false,hasDraft:false,online:true,stale:false,canQueue:true,canSteer:true,blocked:false,hasModel:true};
it('uses one primary send/stop/queue action based on draft and running state',()=>{
  expect(composerPresentation(base)).toMatchObject({action:'send',disabled:true,correction:false});
  expect(composerPresentation({...base,hasDraft:true})).toMatchObject({action:'send',disabled:false,correction:false});
  expect(composerPresentation({...base,running:true,hasModel:false})).toMatchObject({action:'stop',disabled:false,correction:false});
  expect(composerPresentation({...base,running:true,hasDraft:true})).toMatchObject({action:'queue',disabled:false,correction:true});
  expect(composerPresentation({...base,running:true,hasDraft:false})).toMatchObject({action:'stop',disabled:false,correction:false});
});
it('offers correction only for a current turn that supports it',()=>{
  expect(composerPresentation({...base,running:true,hasDraft:true,canSteer:false})).toMatchObject({action:'queue',correction:false});
  expect(composerPresentation({...base,running:true,hasDraft:true,stale:true})).toMatchObject({disabled:true,correctionDisabled:true});
  expect(composerPresentation({...base,running:true,hasDraft:true,canQueue:false})).toMatchObject({disabled:true,correctionDisabled:true});
});
it('keeps stop available without model selection or a fresh history, but not without connection',()=>{
  expect(composerPresentation({...base,running:true,stale:true,hasModel:false})).toMatchObject({action:'stop',disabled:false});
  expect(composerPresentation({...base,running:true,online:false})).toMatchObject({action:'stop',disabled:true});
  expect(composerPresentation({...base,running:true,blocked:true})).toMatchObject({action:'stop',disabled:true});
});
it('fences action identity against pointer-down/click changes',()=>{
  const intent={device:'a',session:'chat',action:'stop',turn:'turn-1'};
  expect(sameComposerIntent(intent,{...intent})).toBe(true);
  for(const patch of [{device:'b'},{session:'other'},{action:'queue'},{turn:'turn-2'}])expect(sameComposerIntent(intent,{...intent,...patch})).toBe(false);
});
