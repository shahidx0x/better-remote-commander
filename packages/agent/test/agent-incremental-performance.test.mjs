import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {realpathSync} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
const scratch=await fs.mkdtemp(path.join(realpathSync.native(os.tmpdir()),'brc-agent-incremental-'));
const root=path.join(scratch,'project');
await fs.mkdir(root);
process.env.BRC_HOME=path.join(scratch,'agent');
process.env.BRC_LOG_LEVEL='silent';
process.env.BRC_ERROR_LOG='0';
delete process.env.BRC_SOURCE_PAGE_CACHE;
delete process.env.BRC_READ_CHECKPOINT_BATCH;
const {configManager}=await import('../dist/core/config-manager.js');
await configManager.setValue('allowedDirectories',[root]);
const {callTool}=await import('../dist/dispatcher.js');
const {codeGraph}=await import('../dist/runtime/code-graph.js');
const {projectIndex}=await import('../dist/runtime/project-index.js');
const {sha256}=await import('../dist/runtime/file-safety.js');
const {SourceObservationLedger}=await import('../dist/runtime/stale-source-guard.js');
const {sourcePageCacheStatus,clearSourcePageCache}=await import('../dist/runtime/source-page-cache.js');
const {harnessStateStore}=await import('../dist/runtime/bounded-local-store.js');
const {beginDurableExecution,durablePrepareStep,durableSettleStep,finishDurableExecution}=await import('../dist/runtime/harness-vnext.js');
const {semanticSearch,invalidateSemanticProject}=await import('../dist/runtime/semantic-project-search.js');
const {WorkflowResultMemo,maybePutResultHandle,dropResultHandle,readResultHandle}=await import('../dist/runtime/roundtrip-accelerator.js');
const {compactModelState}=await import('../dist/runtime/model-state-compression.js');
const ok=r=>{assert.notEqual(r.isError,true,JSON.stringify(r));return r.structuredContent;};
const write=async(name,text)=>{const f=path.join(root,name);await fs.mkdir(path.dirname(f),{recursive:true});await fs.writeFile(f,text);return f;};
after(async()=>{clearSourcePageCache();codeGraph.clear();projectIndex.close();await configManager.close();await fs.rm(scratch,{recursive:true,force:true,maxRetries:8,retryDelay:100});});

test('verified source page cache returns full exact page, detects same-size edits and never bypasses access',async()=>{
 const original=Array.from({length:350},(_,i)=>'export const item'+i+' = '+i+';').join('\n');
 const file=await write('cache/source.ts',original);
 clearSourcePageCache();
 const args={path:file,offset:30,length:100},first=ok(await callTool('read_code_file',args));
 const before=sourcePageCacheStatus();
 const repeated=ok(await callTool('read_code_file',args));
 assert.deepEqual(repeated,first);
 const after=sourcePageCacheStatus();
 if(after.effectiveMaxBytes>0){assert.equal(after.hits,before.hits+1);assert.ok(after.entries<=128);assert.ok(after.estimatedBytes<=8*1024*1024);}
 const stat=await fs.stat(file),edited=original.replace('item35 = 35','item35 = 99');
 await fs.writeFile(file,edited);await fs.utimes(file,stat.atime,stat.mtime);
 const changed=ok(await callTool('read_code_file',args));
 assert.notEqual(changed.sha256,first.sha256);assert.match(changed.text,/item35 = 99/);
 await configManager.setValue('allowedDirectories',[path.join(root,'elsewhere')]);
 try{assert.equal((await callTool('read_code_file',args)).isError,true);}
 finally{await configManager.setValue('allowedDirectories',[root]);}
 console.log('BENCH source page: '+(after.hits-before.hits)+' warm projection hit; fresh file hash and permission checked');
});

test('source ledger uses original native hash without a second read and rejects intervening changes',async()=>{
 const file=await write('observation.ts','export const x=1;\n');
 const response=await callTool('read_code_file',{path:file});
 assert.equal(ok(response).sha256,sha256(Buffer.from('export const x=1;\n')));
 await fs.writeFile(file,'export const x=2;\n');
 const ledger=new SourceObservationLedger();
 await ledger.recordRead('read_code_file',{path:file},response);
 assert.equal(ledger.snapshot().reusedHashes,1);
 assert.equal(ledger.snapshot().fallbackReads,0);
 await assert.rejects(ledger.guardMutation('edit_block',{file_path:file}),e=>e.code==='STALE_SOURCE_OBSERVATION');
 const current=await callTool('read_code_file',{path:file});
 await ledger.recordRead('read_code_file',{path:file},current);
 assert.equal((await ledger.guardMutation('edit_block',{file_path:file})).guarded,true);
 const ranges=await callTool('read_code_ranges',{files:[{path:file,ranges:[{startLine:1,endLine:1}]}]});
 await ledger.recordRead('read_code_ranges',{files:[{path:file}]},ranges);
 assert.equal(ledger.snapshot().reusedHashes,3);
 console.log('BENCH source observations: 3 verified snapshots, 0 duplicate ledger file reads');
});

test('read checkpoints batch 8 at a time while mutation starts and outcomes remain durable',async()=>{
 const original=harnessStateStore.put.bind(harnessStateStore),originalBatch=harnessStateStore.putBatch.bind(harnessStateStore);
 let writes=0;
 harnessStateStore.put=async(category,...args)=>{if(category==='execution')writes++;return original(category,...args);};
 harnessStateStore.putBatch=async(items)=>{writes+=items.filter(x=>x.category==='execution').length;return originalBatch(items);};
 async function run(batch){
  process.env.BRC_READ_CHECKPOINT_BATCH=batch?'1':'0';
  const {execution,trace}=await beginDurableExecution('return '+(batch?'1':'2')+';');
  writes=0;
  for(let i=0;i<16;i++){
   const p=await durablePrepareStep(execution,'read_code_file',{path:'example.ts',offset:i},true,trace);
   await durableSettleStep(execution,p.index,{ok:true,value:{text:'example'.repeat(30)}},1,trace);
  }
  const readWrites=writes;
  const mutation=await durablePrepareStep(execution,'edit_block',{file_path:'example.ts'},false,trace);
  const saved=await harnessStateStore.get('execution',execution.id);
  assert.equal(saved.steps.length,17);assert.equal(saved.steps[16].state,'started');
  await durableSettleStep(execution,mutation.index,{ok:true,value:{changed:true}},1,trace);
  assert.equal((await harnessStateStore.get('execution',execution.id)).steps[16].state,'settled');
  await finishDurableExecution(execution,'completed',{},trace);
  assert.equal((await harnessStateStore.get('execution',execution.id)).status,'completed');
  return readWrites;
 }
 try{
  const before=await run(false),after=await run(true);
  assert.equal(before,32);assert.equal(after,2);
  console.log('BENCH 16 reads: '+before+' -> '+after+' durable execution writes (93.75% fewer)');
 }finally{harnessStateStore.put=original;harnessStateStore.putBatch=originalBatch;delete process.env.BRC_READ_CHECKPOINT_BATCH;}
});

test('incremental semantic refresh reindexes changed content and preserves unaffected projects', {timeout:60000},async()=>{
 const a=path.join(root,'index-a'),b=path.join(root,'index-b');
 await fs.mkdir(a);await fs.mkdir(b);
 for(let i=0;i<40;i++)await fs.writeFile(path.join(a,'module'+i+'.ts'),'export function helper'+i+'(){return '+i+';}\n');
 const target=path.join(a,'session.ts'),before='export function sessionMarker(){ return "oldvalue"; }\n';
 await fs.writeFile(target,before);
 await fs.writeFile(path.join(b,'other.ts'),'export const otherProjectMarker="other";\n');
 const base=await semanticSearch({path:a,query:'session marker',refresh:true});
 assert.equal(base.index.refreshStats.sourceReads,41);
 const other=await semanticSearch({path:b,query:'other project marker',refresh:true});
 assert.equal(other.index.rebuilt,true);
 // Make sure the invalidation timestamp is strictly after the earlier build.
 const response=await callTool('edit_files',{files:[{path:target,expected_sha256:sha256(Buffer.from(before)),edits:[{old_string:'oldvalue',new_string:'newvalue'}]}]});
 ok(response);
 const unrelated=await semanticSearch({path:b,query:'other project marker'});
 assert.equal(unrelated.index.rebuilt,false);
 const changed=await semanticSearch({path:a,query:'session marker'});
 const stats=changed.index.refreshStats;
 assert.equal(changed.index.rebuilt,true);
 assert.equal(stats.sourceReads,1,JSON.stringify(stats));
 assert.equal(stats.reusedByMetadata,40,JSON.stringify(stats));
 assert.equal(stats.reindexedFiles,1);
 assert.match(changed.results[0].preview,/newvalue/);
 console.log('BENCH scoped semantic refresh: 41 -> '+stats.sourceReads+' source reads; '+stats.reusedByMetadata+' unchanged files reused');
 const stat=await fs.stat(target);
 await fs.writeFile(target,before.replace('oldvalue','newerVal'));
 await fs.utimes(target,stat.atime,stat.mtime);
 const fresh=await semanticSearch({path:a,query:'session marker',refresh:true});
 assert.equal(fresh.index.refreshStats.sourceReads,41);
 assert.equal(fresh.index.refreshStats.reusedByHash,40);
 assert.match(fresh.results[0].preview,/newerVal/);
 // Unknown writes invalidate every root but still reuse verified digest matches.
 invalidateSemanticProject();
 const unknown=await semanticSearch({path:a,query:'session marker'});
 assert.equal(unknown.index.refreshStats.sourceReads,41);
 assert.equal(unknown.index.refreshStats.reusedByHash,41);
});

test('automatic overflow handles deduplicate identical content only inside the workflow',async()=>{
 const memo=new WorkflowResultMemo(),v={text:'fixture-value '.repeat(3000)};
 const first=await maybePutResultHandle(v,'read',100,memo);
 const second=await maybePutResultHandle(v,'read',100,memo);
 assert.equal(first.id,second.id);assert.equal(memo.hits,1);
 const independent=await maybePutResultHandle(v,'read',100,new WorkflowResultMemo());
 assert.notEqual(independent.id,first.id);
 await dropResultHandle(first.id);
 const restored=await maybePutResultHandle(v,'read',100,memo);
 assert.notEqual(restored.id,first.id);
 assert.match((await readResultHandle({id:restored.id,length:200})).text,/fixture-value/);
 await dropResultHandle(restored.id);await dropResultHandle(independent.id);
});

test('compact model state groups duplicate errors without changing step totals',()=>{
 const steps=[...Array.from({length:7},()=>({tool:'read_file',outcome:'error',errorCode:'ENOENT',durationMs:1})),{tool:'edit_files',outcome:'uncertain',errorCode:'FILE_CONFLICT',durationMs:2}];
 const s=compactModelState({workflowId:'test',status:'failed',steps,pendingJobs:[],retries:0,replayedSteps:0});
 assert.equal(s.progress.errors,8);assert.equal(s.errors.length,2);
 assert.equal(s.errors[0].count,7);assert.equal(s.errors[1].code,'FILE_CONFLICT');
});

test('focused graded context uses a smaller automatic budget and includes bounded second-hop test candidates',async()=>{
 const base=path.join(root,'graded');
 await write('graded/auth.ts','export function login(){return true;}\n');
 await write('graded/service.ts','import {login} from "./auth.js";\nexport function service(){return login();}\n');
 await write('graded/integration.test.ts','import {service} from "./service.js";\nexport const testService=service();\n');
 const data=ok(await callTool('context_pack',{path:base,focus:'auth.ts',query:'login',mode:'graded',maxFiles:30}));
 assert.equal(data.workingSet.length,1);
 assert.ok(JSON.stringify(data).length<=7000);
 assert.ok(data.candidateTests.some(t=>t.file==='integration.test.ts'&&/two-hop/.test(t.reason)),JSON.stringify(data.candidateTests));
 const explicit=ok(await callTool('context_pack',{path:base,focus:'auth.ts',query:'login service',mode:'graded',seedLimit:2,maxChars:10000,maxFiles:30}));
 assert.equal(explicit.workingSet.length,2);
});
