import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {randomUUID,createHash} from 'node:crypto';

test('legacy saturated harness recovers with bounded retention without deleting uncertain ledgers',async()=>{
 const scratch=await fs.mkdtemp(path.join(os.tmpdir(),'brc-saturated-'));
 process.env.BRC_HOME=scratch;
 process.env.BRC_LOG_LEVEL='silent';
 process.env.BRC_LOG_FILE='0';
 const {harnessStateStore:store}=await import('../dist/runtime/bounded-local-store.js');
 const {beginDurableExecution,finishDurableExecution,durablePrepareStep}=await import('../dist/runtime/harness-vnext.js');
 const root=store.root(),now=Date.now(),old=now-60*60_000;
 const sha=createHash('sha256').update('return 1;').digest('hex');
 try{
  const pinned=await beginDurableExecution('return 1;','pinned-invocation');
  await durablePrepareStep(pinned.execution,'edit_block',{file_path:'unresolved.ts'},false,pinned.trace);
  const pinnedId=pinned.execution.id;
  // 4098 historical files plus current recovery records, all in disposable storage.
  for(let start=0;start<2049;start+=32){
   await Promise.all(Array.from({length:Math.min(32,2049-start)},async(_,i)=>{
    const n=start+i,id='v2-'+n.toString(16).padStart(32,'0')+'-'+randomUUID(),traceId=randomUUID();
    await fs.writeFile(path.join(root,'execution--'+id+'.json'),JSON.stringify({version:1,id,traceId,sourceHash:sha,source:'return 1;',createdAt:old,touchedAt:old,finishedAt:old,status:'completed',steps:[],cursor:0}));
    await fs.writeFile(path.join(root,'trace--'+traceId+'.json'),JSON.stringify({version:1,id:traceId,executionId:id,sourceHash:sha,touchedAt:old,finishedAt:old,status:'completed',events:[]}));
   }));
  }
  const before=await store.status();
  assert.ok(before.records>4096,before.records);
  assert.equal(before.scanIncomplete,false);
  const t=performance.now();
  const fresh=await beginDurableExecution('return 2;','fresh-invocation');
  await finishDurableExecution(fresh.execution,'completed',2,fresh.trace);
  const elapsed=performance.now()-t;
  const after=await store.status();
  assert.ok(after.records<before.records,JSON.stringify({before,after}));
  assert.ok(before.records-after.records<=128,JSON.stringify({before,after}));
  const saved=await store.getSnapshot('execution',pinnedId);
  assert.equal(saved.value.steps[0].state,'started');
  assert.equal(saved.value.status,'running');
  const again=await beginDurableExecution('return 1;','pinned-invocation');
  assert.equal(again.resumed,true);
  const stopped=await durablePrepareStep(again.execution,'edit_block',{file_path:'unresolved.ts'},false,again.trace);
  assert.equal(stopped.mustStop.error.code,'DURABLE_MUTATION_UNCERTAIN');
  assert.equal(store.telemetry().rejectedIncompleteScans,0);
  console.log('BENCH saturated harness: '+before.records+' -> '+after.records+' records, workflow completed in '+elapsed.toFixed(1)+'ms; unresolved mutation preserved');
 }finally{await fs.rm(scratch,{recursive:true,force:true,maxRetries:8,retryDelay:100});}
});
