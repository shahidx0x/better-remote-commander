import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {realpathSync} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomUUID,createHash} from 'node:crypto';
const scratch=await fs.mkdtemp(path.join(realpathSync.native(os.tmpdir()),'brc-hot-paths-'));
const root=path.join(scratch,'project');
await fs.mkdir(root);
process.env.BRC_HOME=path.join(scratch,'agent');
process.env.BRC_LOG_LEVEL='silent';
process.env.BRC_LOG_FILE='0';
process.env.BRC_ERROR_LOG='0';
delete process.env.BRC_LIGHT_READ_PREFLIGHT;
const {configManager}=await import('../dist/core/config-manager.js');
await configManager.setValue('allowedDirectories',[root]);
const {callTool}=await import('../dist/dispatcher.js');
const {codeGraph}=await import('../dist/runtime/code-graph.js');
const {projectIndex}=await import('../dist/runtime/project-index.js');
const {sha256}=await import('../dist/runtime/file-safety.js');
const {BoundedLocalStore,harnessStateStore}=await import('../dist/runtime/bounded-local-store.js');
const {beginDurableExecution,durablePrepareStep,durableSettleStep,finishDurableExecution}=await import('../dist/runtime/harness-vnext.js');
const {runProjectPreflight,projectPreflightStatus}=await import('../dist/runtime/preflight-self-heal.js');
const {agentPerformanceStatus}=await import('../dist/runtime/agent-performance.js');
const ok=r=>{assert.notEqual(r.isError,true,JSON.stringify(r));return r.structuredContent;};
after(async()=>{codeGraph.clear();projectIndex.close();await configManager.close();await fs.rm(scratch,{recursive:true,force:true,maxRetries:8,retryDelay:100});});

test('cold ordinary read preflight starts no command probes and concurrent requests share readiness',async()=>{
 const dir=path.join(root,'preflight');
 await fs.mkdir(dir);
 await fs.writeFile(path.join(dir,'package.json'),'{"packageManager":"npm@10.0.0"}');
 const old=projectPreflightStatus();
 const t=performance.now();
 const reads=await Promise.all(Array.from({length:8},()=>runProjectPreflight(dir,'read')));
 const lightMs=performance.now()-t,now=projectPreflightStatus();
 assert.ok(reads.every(x=>x.ok&&x.checkMode==='light-read'&&x.git.checked===false));
 assert.ok(reads.every(x=>!x.safeToMutate&&!x.safeForHeavy));
 assert.equal(now.lightRuns-old.lightRuns,1);
 assert.equal(now.joined-old.joined,7);
 assert.equal(now.commandProbes-old.commandProbes,0);
 const fullStart=performance.now();
 const full=await runProjectPreflight(dir,'mutation');
 const fullMs=performance.now()-fullStart,afterFull=projectPreflightStatus();
 assert.equal(full.checkMode,'full');assert.equal(full.git.checked,true);
 assert.equal(full.packageManager,'npm');assert.equal(afterFull.fullRuns-now.fullRuns,1);
 assert.ok(afterFull.commandProbes>now.commandProbes);
 const cached=await runProjectPreflight(dir,'mutation');
 assert.equal(cached.checkedAt,full.checkedAt);
 const missing=await runProjectPreflight(path.join(dir,'missing'),'read');
 assert.equal(missing.ok,false);
 console.log('BENCH preflight: 8 concurrent cold reads -> 1 check, 0 external command probes; light '+lightMs.toFixed(2)+'ms, full '+fullMs.toFixed(2)+'ms (different scope)');
});

test('durable keyed lookup skips unrelated new executions and retains legacy and uncertain mutation recovery',async()=>{
 for(let i=0;i<18;i++){
  const {execution,trace}=await beginDurableExecution('return '+i+';','unrelated-'+i);
  await finishDurableExecution(execution,'completed',i,trace);
 }
 const source='return "target";',key='target-invocation';
 const {execution,trace}=await beginDurableExecution(source,key);
 const step=await durablePrepareStep(execution,'edit_block',{file_path:'fixture.ts'},false,trace);
 await durableSettleStep(execution,step.index,{ok:true,value:{changed:true}},1,trace);
 const before=harnessStateStore.telemetry();
 const resumed=await beginDurableExecution(source,key);
 const after=harnessStateStore.telemetry();
 assert.equal(resumed.resumed,true);assert.equal(resumed.execution.id,execution.id);
 assert.ok(after.recordReads-before.recordReads<=2,JSON.stringify({before,after}));
 const replay=await durablePrepareStep(resumed.execution,'edit_block',{file_path:'fixture.ts'},false,resumed.trace);
 assert.equal(replay.replay.ok,true);
 await finishDurableExecution(resumed.execution,'completed',{},resumed.trace);
 const fresh=await beginDurableExecution(source,key);
 assert.equal(fresh.resumed,false);assert.notEqual(fresh.execution.id,execution.id);
 const unfinished=await durablePrepareStep(fresh.execution,'edit_block',{file_path:'fixture.ts'},false,fresh.trace);
 const uncertain=await beginDurableExecution(source,key);
 const stopped=await durablePrepareStep(uncertain.execution,'edit_block',{file_path:'fixture.ts'},false,uncertain.trace);
 assert.equal(stopped.mustStop.error.code,'DURABLE_MUTATION_UNCERTAIN');
 await finishDurableExecution(uncertain.execution,'uncertain',{},uncertain.trace);
 // Simulate a pre-upgrade UUID ledger with an explicit invocation key.
 const legacySource='return "legacy";',legacyKey='legacy-invocation',id=randomUUID(),now=Date.now();
 const sourceHash=createHash('sha256').update(legacySource).digest('hex');
 await harnessStateStore.put('execution',id,{version:1,id,invocationKey:legacyKey,sourceHash,source:legacySource,createdAt:now,touchedAt:now,status:'running',traceId:randomUUID(),cursor:0,steps:[],namedSteps:{}});
 const legacy=await beginDurableExecution(legacySource,legacyKey);
 assert.equal(legacy.resumed,true);assert.equal(legacy.execution.id,id);
 await finishDurableExecution(legacy.execution,'completed',{},legacy.trace);
 console.log('BENCH durable lookup: '+(after.recordReads-before.recordReads)+' record bodies read (target execution and trace), 18 unrelated executions skipped');
});

test('store still enforces full quota and skips irrelevant category metadata and unnecessary sorts',async()=>{
 const store=new BoundedLocalStore('hot-path-fixture',1024*1024,700*1024);
 for(let i=0;i<10;i++)await store.put('noise','id'+i,{text:'x'.repeat(100)});
 await store.put('target','match',{text:'test'});
 const before=store.telemetry();
 assert.equal(before.quotaSorts,0);
 const selected=await store.list('target',10);
 const after=store.telemetry();
 assert.equal(selected.length,1);assert.equal(selected[0].id,'match');
 assert.equal(after.metadataChecks-before.metadataChecks,1);
 assert.equal(after.recordReads-before.recordReads,1);
 await store.put('target','big1',{text:'x'.repeat(600*1024)});
 await store.put('target','big2',{text:'y'.repeat(600*1024)});
 const status=await store.status();
 assert.ok(status.bytes<=1024*1024);assert.ok(store.telemetry().quotaSorts>0);
 assert.ok(await store.get('target','big2'));
 console.log('BENCH category list: 11 -> 1 metadata checks for selected category; quota verified after every write');
});

test('confirmed file edit preserves unrelated filename index and config edit falls back globally',async()=>{
 const a=path.join(root,'index-a'),b=path.join(root,'index-b');
 await fs.mkdir(a);await fs.mkdir(b);
 const af=path.join(a,'source.ts'),bf=path.join(b,'other.ts'),config=path.join(a,'package.json');
 await fs.writeFile(af,'export const a=1;\n');await fs.writeFile(bf,'export const b=1;\n');await fs.writeFile(config,'{"name":"a"}');
 await projectIndex.manage(a,'enable','',false,100);
 await projectIndex.manage(b,'enable','',false,100);
 const graphA=await codeGraph.get(a,30);
 const graphB=await codeGraph.get(b,30);
 const oldB=graphB.version;
 ok(await callTool('edit_files',{files:[{path:af,expected_sha256:sha256(Buffer.from('export const a=1;\n')),edits:[{old_string:'a=1',new_string:'a=2'}]}]}));
 const rows=projectIndex.status();
 assert.equal(rows.find(x=>x.root===a).dirty,true);
 assert.equal(rows.find(x=>x.root===b).dirty,false);
 assert.equal(graphA.dirty,true);
 assert.equal(graphB.version,oldB);
 ok(await callTool('edit_files',{files:[{path:config,expected_sha256:sha256(Buffer.from('{"name":"a"}')),edits:[{old_string:'"a"',new_string:'"changed"'}]}]}));
 assert.equal(projectIndex.status().find(x=>x.root===b).dirty,true);
 assert.ok(graphB.version>oldB);
});

test('repeated ranges reuse one source snapshot, preserve output order, fresh calls see edits and access stays enforced',async()=>{
 const file=path.join(root,'ranges.ts'),text='first\nsecond\nthird\nfourth\n';
 await fs.writeFile(file,text);
 const baseline=agentPerformanceStatus();
 const args={files:[{path:file,ranges:[{startLine:1,endLine:1}]},{path:file,ranges:[{startLine:3,endLine:4}]},{path:file,ranges:[{startLine:2,endLine:2}]}]};
 const r=ok(await callTool('read_code_ranges',args));
 assert.equal(r.files.length,3);
 assert.deepEqual(r.files.map(f=>f.ranges[0].text),['first','third\nfourth','second']);
 assert.ok(r.files.every(f=>f.sha256===sha256(Buffer.from(text))));
 const now=agentPerformanceStatus();
 const count=(s)=>s.phases.find(x=>x.phase==='rangeSourceRead')?.count??0;
 assert.equal(count(now)-count(baseline),1);assert.equal(now.rangeReuses-baseline.rangeReuses,2);
 await fs.writeFile(file,text.replace('first','fifth'));
 assert.equal(ok(await callTool('read_code_ranges',args)).files[0].ranges[0].text,'fifth');
 await configManager.setValue('allowedDirectories',[path.join(root,'unavailable')]);
 try{assert.equal((await callTool('read_code_ranges',args)).isError,true);}
 finally{await configManager.setValue('allowedDirectories',[root]);}
 console.log('BENCH repeated ranges: 3 -> 1 full source reads/hashes in one call');
});

test('lightweight performance status exposes counters without scanning durable records',async()=>{
 const before=harnessStateStore.telemetry();
 const r=ok(await callTool('agent_status',{performanceOnly:true}));
 const after=harnessStateStore.telemetry();
 assert.ok(r.performance.phases.some(x=>x.phase==='rangeSourceRead'));
 assert.equal(r.storage.harness.scans,before.scans);
 assert.equal(after.scans,before.scans);
 assert.equal(r.preflight.lightReadEnabled,true);
});
