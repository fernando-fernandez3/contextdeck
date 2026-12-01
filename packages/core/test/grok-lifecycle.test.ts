import fs from 'node:fs/promises';import os from 'node:os';import path from 'node:path';
import {afterEach, expect, it} from 'vitest';
import {ContextDeckStore} from '../src/store.js';
import {saveLocalProject} from '../src/local-projects.js';
import {observeGrokLifecycle} from '../src/lifecycle.js';
const roots:string[]=[];afterEach(async()=>{for(const root of roots.splice(0))await fs.rm(root,{recursive:true,force:true});});
async function fixture(){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'grok-lifecycle-'));roots.push(root);
 const a=path.join(root,'a'),b=path.join(root,'b'),deckDir=path.join(root,'deck'),profile=path.join(root,'.grok');
 for(const dir of [a,b,deckDir,profile])await fs.mkdir(dir,{mode:0o700});
 const env={...process.env,CONTEXTDECK_HOME:path.join(root,'home')},store=new ContextDeckStore({deckDir});
 for(const [projectRoot,board]of [[a,'a'],[b,'b']]){await store.createBoard({slug:board,title:board});await saveLocalProject({projectRoot,board,deckDir,zeroFootprint:true,profiles:[{harness:'grok-build',id:'local',transcriptRoot:profile,lifecycle:{contract:'grok-build-hooks-v1'}}]},{env});}
 const emit=(project:string,event='SessionStart',extra={})=>observeGrokLifecycle('local',event,{hookEventName:event,sessionId:'same-native-id',cwd:project,workspaceRoot:project,...extra},{env});
 return {root,a,b,store,env,emit};
}
it('isolates two enrolled boards in one deck and records activity without acknowledging delivery or retaining prompt/parent claims',async()=>{
 const f=await fixture();await f.emit(f.a,'SessionStart',{prompt:'not retained',parentSessionId:'invented'});await f.emit(f.b);
 const a=(await f.store.listSessions('a'))[0],b=(await f.store.listSessions('b'))[0];expect(a.id).not.toBe(b.id);expect(a.parentSessionId).toBeNull();expect(a.lastSyncedRevision).toBe(0);expect(b.lastSyncedRevision).toBe(0);
 const rev=(await f.store.getSnapshot('a')).config.revision;await f.store.syncSession('a',a.id,{ackRevision:rev});
 const before=await f.store.readSessionCursor(a.id);await f.emit(f.a,'UserPromptSubmit');const after=await f.store.readSessionCursor(a.id);
 expect(after?.syncedRevisions).toEqual(before?.syncedRevisions);expect(after!.lastActiveAt>=before!.lastActiveAt).toBe(true);
 expect((await f.store.getSnapshot('a')).config.revision).toBe(rev);expect(await f.store.listDecisions('a')).toEqual([]);expect(await fs.readdir(f.a)).toEqual([]);
 expect(await fs.readFile(path.join(f.store.sessionsDir,a.id+'.yaml'),'utf8')).not.toMatch(/not retained|invented/);
});
it('rejects mismatched workspace claims, incompatible events, and explicit board rebindings',async()=>{
 const f=await fixture();await expect(f.emit(f.a,'SessionStart',{workspaceRoot:f.b})).rejects.toThrow('same enrolled');
 await expect(f.emit(f.a,'Stop')).rejects.toThrow();await f.emit(f.a);const s=(await f.store.listSessions('a'))[0];await f.store.rebindSession(s.id,'b');await expect(f.emit(f.a)).rejects.toThrow('rebound');
 expect((await f.store.getSession(s.id))?.board).toBe('b');
});
it('permits subdirectories but stops at nested repository boundaries and ignores unknown profiles',async()=>{
 const f=await fixture(),sub=path.join(f.a,'sub');await fs.mkdir(sub);await f.emit(f.a,'UserPromptSubmit',{cwd:sub});expect(await f.store.listSessions('a')).toHaveLength(1);
 await fs.mkdir(path.join(sub,'.git'));await expect(f.emit(f.a,'UserPromptSubmit',{cwd:sub})).rejects.toThrow('same enrolled');
 await observeGrokLifecycle('unknown','SessionStart',{hookEventName:'SessionStart',sessionId:'other',cwd:f.b,workspaceRoot:f.b},{env:f.env});expect(await f.store.listSessions('b')).toHaveLength(0);
});
