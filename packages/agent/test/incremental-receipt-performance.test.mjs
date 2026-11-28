import {test,after,mock} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {realpathSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const exec=promisify(execFile);
const scratch=await fs.mkdtemp(path.join(realpathSync.native(os.tmpdir()),'brc-receipt-speed-'));
const project=path.join(scratch,'project');
await fs.mkdir(project);
process.env.BRC_HOME=path.join(scratch,'home');
process.env.BRC_LOG_LEVEL='silent';
process.env.BRC_LOG_FILE='0';
process.env.BRC_ERROR_LOG='0';
process.env.BRC_CALL_OUTCOME_RECEIPTS='1';
process.env.BRC_OPERATION_RECEIPTS='1';
const {configManager}=await import('../dist/core/config-manager.js');
await configManager.setValue('allowedDirectories',[project]);
const {callTool}=await import('../dist/dispatcher.js');
const {codeGraph}=await import('../dist/runtime/code-graph.js');
const {projectIndex}=await import('../dist/runtime/project-index.js');
const {beginCallOutcome,settleCallOutcome,linkCallJobs,acknowledgeCallOutcome,lookupCallOutcome}=await import('../dist/runtime/call-outcomes.js');
const {beginMutationReceipt,settleMutationReceipt}=await import('../dist/runtime/operation-receipts.js');
const {callOutcomeStore,mutationReceiptStore,jobSpillStore,jobHistoryStore}=await import('../dist/runtime/bounded-local-store.js');
const {saveJobOutput,readJobOutput}=await import('../dist/runtime/job-output-spill.js');
const {redactSettledJobResult,jobRedactionStatus,clearJobRedactionCache}=await import('../dist/runtime/job-redaction-cache.js');
const {automaticHashReuseStatus}=await import('../dist/runtime/source-observations.js');
const {TerminalManager}=await import('../dist/core/terminal-manager.js');
const {storageIoAdmission,CommandCpuAdmission}=await import('../dist/runtime/resource-admission.js');
const ok=r=>{assert.notEqual(r.isError,true,JSON.stringify(r));return r.structuredContent;};
after(async()=>{mock.restoreAll();codeGraph.clear();projectIndex.close();clearJobRedactionCache();for(const s of [callOutcomeStore,mutationReceiptStore,jobSpillStore,jobHistoryStore])s.clearAccounting();await configManager.close();await fs.rm(scratch,{recursive:true,force:true,maxRetries:8,retryDelay:100});});

test('warm receipt writes and opt-in spills use shared accounting without directory scans',async()=>{
 const run=async(enabled)=>{
  process.env.BRC_INCREMENTAL_STORAGE=enabled?'1':'0';
  mutationReceiptStore.clearAccounting();
  await beginMutationReceipt(randomUUID(),'write_file',[]);
  const a=mutationReceiptStore.telemetry(),start=performance.now();
  for(let i=0;i<12;i++){
   const r=await beginMutationReceipt(randomUUID(),'write_file',[]);
   assert.ok(r);
   assert.ok(await settleMutationReceipt(r,[],'returned_success'));
  }
  const b=mutationReceiptStore.telemetry();
  return {ms:performance.now()-start,scans:b.scans-a.scans,checks:b.metadataChecks-a.metadataChecks,writes:b.recordWrites-a.recordWrites};
 };
 // Populate the legacy-compatible folder so both measurement paths have a
 // representative number of records, without exceeding retention.
 for(let i=0;i<55;i++)assert.ok(await beginMutationReceipt(randomUUID(),'write_file',[]));
 let full,warm;
 try{full=await run(false);warm=await run(true);}finally{delete process.env.BRC_INCREMENTAL_STORAGE;}
 assert.equal(full.scans,24);assert.equal(warm.scans,0,JSON.stringify(warm));
 assert.equal(full.writes,24);assert.equal(warm.writes,24);
 console.log('BENCH 24 mutation-receipt writes: '+full.scans+' -> '+warm.scans+' full scans; '+full.ms.toFixed(1)+' -> '+warm.ms.toFixed(1)+'ms (same new lease protocol)');
 const id=randomUUID(),r=await beginCallOutcome(id,'run_command');
 assert.ok(r);
 const before=callOutcomeStore.telemetry();
 await linkCallJobs(id,['jfixture00001']);await settleCallOutcome(r,{structuredContent:{pending:true}},12);await acknowledgeCallOutcome(id);
 assert.equal(callOutcomeStore.telemetry().scans-before.scans,0);
 const payload='fixture output line\n'.repeat(1500);
 assert.ok(await saveJobOutput('jspillfixture1',0,payload,true));
 const s=jobSpillStore.telemetry();
 const second=await saveJobOutput('jspillfixture1',1,payload,true);
 assert.ok(second);assert.equal(jobSpillStore.telemetry().scans-s.scans,0);
 assert.match((await readJobOutput('jspillfixture1',1,0,500,second.sha256)).text,/fixture output/);
});

test('concurrent call links, settlement and acknowledgement preserve all fields across cooperating processes',{timeout:30000},async()=>{
 const id=randomUUID(),r=await beginCallOutcome(id,'run_command');
 const module=new URL('../dist/runtime/call-outcomes.js',import.meta.url).href;
 const child=await Promise.all([
  exec(process.execPath,['--input-type=module','-e','import {linkCallJobs} from '+JSON.stringify(module)+'; if(!await linkCallJobs('+JSON.stringify(id)+',["jchildfixture1"]))process.exitCode=1;'],{env:process.env,timeout:15000}),
  exec(process.execPath,['--input-type=module','-e','import {acknowledgeCallOutcome} from '+JSON.stringify(module)+'; if(!await acknowledgeCallOutcome('+JSON.stringify(id)+'))process.exitCode=1;'],{env:process.env,timeout:15000}),
  linkCallJobs(id,['jparentfixture1']),
  settleCallOutcome(r,{structuredContent:{pending:true,jobId:'jresultfixture1'}},5)
 ]);
 assert.equal(child[2],true);
 const out=await lookupCallOutcome(id);
 assert.equal(out.outcome,'pending');assert.equal(out.deliveryToRelayConfirmed,true);
 assert.deepEqual(new Set(out.jobIds),new Set(['jchildfixture1','jparentfixture1','jresultfixture1']));
 assert.equal(out.automaticReplay,false);
 await assert.rejects(beginCallOutcome(id,'run_command'),{code:'DUPLICATE_CALL'});
 const before=callOutcomeStore.telemetry();
 assert.ok(await acknowledgeCallOutcome(id));
 assert.ok(await linkCallJobs(id,['jparentfixture1']));
 assert.equal(callOutcomeStore.telemetry().recordWrites-before.recordWrites,0);
});

test('mutation settlement does not overwrite a prior settled record or claim failed disk publication',async()=>{
 const r=await beginMutationReceipt(randomUUID(),'write_file',[]);
 const first=await settleMutationReceipt(r,[],'returned_success');
 assert.ok(first);assert.equal(first.outcome,'returned_success');
 const second=await settleMutationReceipt(r,[],'uncertain');
 assert.equal(second.outcome,'returned_success');
 const unfinished=await beginMutationReceipt(randomUUID(),'write_file',[]);
 const rename=fs.rename;
 const stub=mock.method(fs,'rename',async(...args)=>String(args[1]).endsWith(unfinished.id+'.json')?Promise.reject(Object.assign(Error('blocked'),{code:'EACCES'})):rename(...args));
 try{assert.equal(await settleMutationReceipt(unfinished,[],'returned_success'),null);}
 finally{stub.mock.restore();}
 const snap=await mutationReceiptStore.getSnapshot('receipt',unfinished.id);
 assert.equal(snap.value.outcome,'started');
});

test('settled result redaction is incremental, bounded, and invalidates changed fields',()=>{
 clearJobRedactionCache();
 const rows=Array.from({length:50},(_,i)=>({name:'$ fixture command',output:'token=private-fixture-'+i,ok:true,index:i}));
 const before=jobRedactionStatus();
 for(let n=1;n<=50;n++){
  const snapshots=rows.slice(0,n).map(redactSettledJobResult);
  assert.ok(snapshots.every(s=>!s.output.includes('private-fixture')));
 }
 const after=jobRedactionStatus();
 assert.equal(after.redactions-before.redactions,50);
 assert.equal(after.hits-before.hits,1225);
 assert.ok(after.estimatedBytes<=after.maxBytes);
 rows[0].output='password=new-secret-fixture';
 assert.doesNotMatch(redactSettledJobResult(rows[0]).output,/new-secret-fixture/);
 console.log('BENCH 50-step job: 1275 -> 50 redaction passes, 1225 reused');
});

test('metadata-only history discovery reads zero saved job bodies and never invents status',async()=>{
 const id='jfixturecold123';
 await jobHistoryStore.put('job',id,{id,status:'succeeded',steps:[],results:[{index:0,name:'fixture',output:'DO_NOT_LOAD_RESULT'}],createdAt:1},{keep:100});
 const before=jobHistoryStore.telemetry();
 const r=ok(await callTool('list_jobs',{metadata_only:true}));
 assert.equal(r.metadataOnly,true);
 assert.equal(jobHistoryStore.telemetry().recordReads-before.recordReads,0);
 const row=r.jobs.find(j=>j.id===id);
 assert.equal(row.status,'unknown');assert.equal(row.createdAt,null);
 assert.ok(row.savedAt>0);assert.ok(!JSON.stringify(r).includes('DO_NOT_LOAD_RESULT'));
});

test('automatic rewrite reuses exact observed hash, still refuses explicit stale hash and late source changes',async()=>{
 const f=path.join(project,'source.ts');
 await fs.writeFile(f,'export const value=1;\n');
 const previous=process.env.BRC_REQUIRE_SOURCE_HASH;
 process.env.BRC_REQUIRE_SOURCE_HASH='auto';
 try{
  const base=automaticHashReuseStatus().reusedAutomaticHashes;
  ok(await callTool('write_file',{path:f,mode:'rewrite',content:'export const value=2;\n'}));
  assert.equal(automaticHashReuseStatus().reusedAutomaticHashes-base,1);
  const stale=await callTool('write_file',{path:f,mode:'rewrite',content:'bad',expected_sha256:'0'.repeat(64)});
  assert.equal(stale.isError,true);
  assert.match(await fs.readFile(f,'utf8'),/value=2/);
  // Change the original after its auto observation, while the replacement
  // temp file is being created. The final hash check must reject the write.
  const open=fs.open;
  const stub=mock.method(fs,'open',async(...args)=>{
   if(String(args[0]).includes('.source.ts.brc-')&&args[1]==='wx')await fs.writeFile(f,'export const external=3;\n');
   return open(...args);
  });
  try{const result=await callTool('write_file',{path:f,mode:'rewrite',content:'must not overwrite'});assert.equal(result.isError,true);}
  finally{stub.mock.restore();}
  assert.equal(await fs.readFile(f,'utf8'),'export const external=3;\n');
 }finally{if(previous===undefined)delete process.env.BRC_REQUIRE_SOURCE_HASH;else process.env.BRC_REQUIRE_SOURCE_HASH=previous;}
});

test('terminal wait uses events, independent cursors preserve partial lines, eviction and cancellation remain explicit',async()=>{
 const m=new TerminalManager(),pid=112233;
 const s={pid,sessionId:'fixture-session',outputLines:[],lastReadIndex:0,bufferedChars:0,bufferedBytes:0,evictedLines:0,evictedChars:0};
 m.sessions.set(pid,s);
 const waiting=m.waitForOutput(pid,0,5000);
 assert.equal(m.outputWaitStatus().pending,1);
 m.appendToLineBuffer(s,'part');
 assert.equal(m.readOutputByCursor(pid,0,10).readCount,0);
 m.appendToLineBuffer(s,'ial\nsecond');
 await waiting;
 const one=m.readOutputByCursor(pid,0,10);
 assert.deepEqual(one.lines,['partial']);assert.equal(one.nextCursor,1);
 assert.deepEqual(m.readOutputByCursor(pid,0,10).lines,['partial']);
 const next=m.waitForOutput(pid,1,5000);
 m.appendToLineBuffer(s,' line\n');await next;
 assert.deepEqual(m.readOutputByCursor(pid,one.nextCursor,10).lines,['second line']);
 const c=new AbortController(),cancel=m.waitForOutput(pid,2,5000,c.signal);
 c.abort(new Error('fixture cancelled'));await assert.rejects(cancel,/fixture cancelled/);
 assert.equal(m.outputWaitStatus().pending,0);
 assert.equal(m.outputWaitStatus().pollingIntervals,0);
 s.evictedLines=10;assert.equal(m.readOutputByCursor(pid,0,10).lostOutput,true);
 const exit=m.waitForOutput(pid,99,5000);m.sessions.delete(pid);m.notifyOutput(pid);await exit;
 assert.equal(m.outputWaitStatus().pending,0);
});

test('storage admission can shrink under pressure and receipt sync is opt-in',async()=>{
 let cap=1;
 const lane=new CommandCpuAdmission(()=>true,2,'test storage',4,()=>cap);
 const release=await lane.acquire(),next=lane.acquire(undefined,1000);
 assert.equal(lane.status().queued,1);assert.equal(lane.status().effectiveMaxActive,1);
 cap=2;release();const release2=await next;release2();
 assert.equal(lane.status().active,0);
 assert.ok(storageIoAdmission.status().effectiveMaxActive<=2);
 process.env.BRC_SYNC_RECOVERY_RECEIPTS='1';
 try{assert.ok(await beginCallOutcome(randomUUID(),'write_file'));}
 finally{delete process.env.BRC_SYNC_RECOVERY_RECEIPTS;}
});
