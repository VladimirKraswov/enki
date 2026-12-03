import { beforeEach,expect,it,vi } from 'vitest';
const m=vi.hoisted(()=>({state:{directory:'/mac-a',prefs:{workspaceKey:'local',endpoint:''}},request:vi.fn(),page:vi.fn(),write:vi.fn(),get:vi.fn(),config:vi.fn()}));
vi.mock('../src/state/store',()=>{const backend={client:{request:m.request}};return {store:{getSnapshot:()=>m.state,maybeBackend:()=>backend}};});
vi.mock('../src/hub/client',()=>({config:m.config}));
vi.mock('../src/memory/client',()=>({digest:async(x:string)=>'hash:'+x,hubIdentity:async()=>'hub',memoryPage:m.page,memoryWrite:m.write}));
vi.mock('../src/memory/projects',async original=>({...await original<typeof import('../src/memory/projects')>(),projects:{get:m.get}}));
import {setStandardSharing,standardSince,syncStandardLessons} from '../src/memory/lessonSync';
import {lessonFromOutcome} from '../src-tauri/resources/agent/src/skills/standard-lessons';
const scope={hub:'hub',server:'local',directory:'/mac-a'}, project=crypto.randomUUID();
beforeEach(()=>{vi.clearAllMocks();localStorage.clear();m.state.directory='/mac-a';m.get.mockResolvedValue({projectID:project});m.config.mockResolvedValue({enabled:true,shareText:true});m.page.mockResolvedValue({entries:[]});});
it('sends only new stock advice to its bound project; reconciles a lost receipt before another write',async()=>{
 await syncStandardLessons();expect(m.request).not.toHaveBeenCalled();setStandardSharing(scope,project,true);const since=standardSince(scope,project),id=crypto.randomUUID(),text=lessonFromOutcome({state:'failed',reason:'length'});
 m.request.mockResolvedValue([{id,text,created:since+1},{id:crypto.randomUUID(),text,created:since},{id:crypto.randomUUID(),text:'private arbitrary advice',created:since+1}]);m.write.mockRejectedValueOnce(Error('lost receipt'));
 await expect(syncStandardLessons()).rejects.toThrow('lost receipt');expect(m.write).toHaveBeenCalledTimes(1);expect(m.write.mock.calls[0][1]).toMatchObject({expected:null,action:'save',entry:{project,id,text}});expect(JSON.stringify(m.write.mock.calls[0][1])).not.toContain('/mac-a');
 m.page.mockResolvedValue({entries:[{id,source:{anchor:'hash:lesson:'+id}}]});await syncStandardLessons();expect(m.write).toHaveBeenCalledTimes(1);
});
it('does not transfer after rebinding, opt-out or revocation of text consent',async()=>{
 setStandardSharing(scope,project,true);m.get.mockResolvedValue({projectID:crypto.randomUUID()});await syncStandardLessons();m.get.mockResolvedValue({projectID:project});m.config.mockResolvedValue({enabled:true,shareText:false});await syncStandardLessons();setStandardSharing(scope,project,false);await syncStandardLessons();expect(m.request).not.toHaveBeenCalled();expect(m.write).not.toHaveBeenCalled();});
