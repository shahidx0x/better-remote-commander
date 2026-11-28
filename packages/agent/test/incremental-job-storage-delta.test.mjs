import {test,after,mock} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {realpathSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
const scratch=await fs.mkdtemp(path.join(realpathSync.native(os.tmpdir()),'brc-delta-storage-'));
const root=path.join(scratch,'project');
await fs.mkdir(root);
process.env.BRC_HOME=path.join(scratch,'agent');
process.env.BRC_LOG_LEVEL='silent';
process.env.BRC_LOG_FILE='0';
process.env.BRC_ERROR_LOG='0';
const {configManager}=await import('../dist/core/config-manager.js');
await configManager.setValue('allowedDirectories',[root]);
const {callTool}=await import('../dist/dispatcher.js');
const {BoundedLocalStore,jobHistoryStore,harnessStateStore,semanticCacheStore,processMayBeAlive}=await import('../dist/runtime/bounded-local-store.js');
const {codeGraph}=await import('../dist/runtime/code-graph.js');
const {projectIndex}=await import('../dist/runtime/project-index.js');
const {readOnlyCoalescer}=await import('../dist/runtime/read-only-coalescer.js');
const {beginDurableExecution,durablePrepareStep,durableSettleStep,finishDurableExecution}=await import('../dist/runtime/harness-vnext.js');
const ok=r=>{assert.notEqual(r.isError,true,JSON.stringify(r));return r.structuredContent;};
const text=r=>r.content.map(c=>c.text??'').join('\n');
const write=async(name,body)=>{const f=path.join(root,name);await fs.mkdir(path.dirname(f),{recursive:true});await fs.writeFile(f,body);return f;};
after(async()=>{mock.restoreAll();codeGraph.clear();projectIndex.close();jobHistoryStore.clearAccounting();harnessStateStore.clearAccounting();semanticCacheStore.clearAccounting();await configManager.close();await fs.rm(scratch,{recursive:true,force:true,maxRetries:8,retryDelay:100});});

test('one storage lease publishes a batch, preserves quota, prevalidates all compare-and-swap revisions',async()=>{
 const s=new BoundedLocalStore('batch-fixture',2*1024*1024,256*1024);
 const items=Array.from({length:12},(_,i)=>({category:'row',id:'r'+i,value:{data:'x'.repeat(500),i}}));
 process.env.BRC_INCREMENTAL_STORAGE='0';
 try{
  const base=s.telemetry(),start=performance.now();
  for(const item of items)await s.put(item.category,item.id,item.value);
  const singleMs=performance.now()-start,first=s.telemetry(),batchStart=performance.now();
  await s.putBatch(items.map(x=>({...x,value:{...x.value,i:x.value.i+12}})));
  const batchMs=performance.now()-batchStart,last=s.telemetry();
  assert.equal(first.transactions-base.transactions,12);assert.equal(last.transactions-first.transactions,1);
  assert.equal(first.scans-base.scans,12);assert.equal(last.scans-first.scans,1);
  assert.equal(last.accounting.markerWrites-first.accounting.markerWrites,1);
  assert.equal(last.recordWrites-first.recordWrites,12);
  console.log('BENCH 12 publications: transactions 12 -> 1, full scans 12 -> 1, generation writes 12 -> 1, elapsed '+singleMs.toFixed(1)+' -> '+batchMs.toFixed(1)+'ms (full-scan fallback enabled)');
 }finally{delete process.env.BRC_INCREMENTAL_STORAGE;}
 const old=await s.getSnapshot('row','r1'),other=await s.getSnapshot('row','r0');
 await s.put('row','r1',{changed:true},{expectedRevision:old.metadata.signature});
 await assert.rejects(s.putBatch([
  {category:'row',id:'r0',value:{mustNotPublish:true},options:{expectedRevision:other.metadata.signature}},
  {category:'row',id:'r1',value:{stale:true},options:{expectedRevision:old.metadata.signature}}
 ]),{code:'LOCAL_STORE_REVISION_CONFLICT'});
 assert.deepEqual((await s.getSnapshot('row','r0')).value,other.value);
 assert.deepEqual((await s.getSnapshot('row','r1')).value,{changed:true});
 assert.ok((await s.status()).bytes<=s.maxBytes);
});

test('partial batch publication preserves previous target and leaves individually complete records',async()=>{
 const s=new BoundedLocalStore('partial-fixture',1024*1024,128*1024);
 await s.putBatch([{category:'row',id:'a',value:{v:1}},{category:'row',id:'b',value:{v:1}}]);
 const rename=fs.rename;
 const stub=mock.method(fs,'rename',async(...args)=>String(args[1]).endsWith('row--b.json')?Promise.reject(Object.assign(Error('blocked'),{code:'EACCES'})):rename(...args));
 try{await assert.rejects(s.putBatch([{category:'row',id:'a',value:{v:2}},{category:'row',id:'b',value:{v:2}}]),{code:'EACCES'});}
 finally{stub.mock.restore();}
 assert.deepEqual(await s.get('row','a'),{v:2});
 assert.deepEqual(await s.get('row','b'),{v:1});
 assert.ok(!(await fs.readdir(s.root())).some(n=>n.endsWith('.tmp')));
 await s.put('row','b',{v:3});assert.deepEqual(await s.get('row','b'),{v:3});
});

test('durable execution and trace publish together before/after mutation, with one lease per boundary',async()=>{
 const before=harnessStateStore.telemetry();
 const {execution,trace}=await beginDurableExecution('return "batch fixture";','batch-fixture');
 const initial=harnessStateStore.telemetry();
 assert.equal(initial.transactions-before.transactions,1);
 const prepared=await durablePrepareStep(execution,'edit_block',{file_path:'fixture.ts'},false,trace);
 const started=harnessStateStore.telemetry();
 assert.equal(started.transactions-initial.transactions,1);
 assert.equal((await harnessStateStore.getSnapshot('execution',execution.id)).value.steps[prepared.index].state,'started');
 await durableSettleStep(execution,prepared.index,{ok:true,value:{changed:true}},1,trace);
 const settled=harnessStateStore.telemetry();
 assert.equal(settled.transactions-started.transactions,1);
 assert.equal((await harnessStateStore.getSnapshot('execution',execution.id)).value.steps[prepared.index].state,'settled');
 await finishDurableExecution(execution,'completed',{},trace);
 const final=harnessStateStore.telemetry();
 assert.equal(final.transactions-settled.transactions,1);
 assert.equal((await harnessStateStore.getSnapshot('execution',execution.id)).value.status,'completed');
 assert.equal((await harnessStateStore.getSnapshot('trace',execution.traceId)).value.status,'completed');
 console.log('BENCH paired durable lifecycle: 8 separate leases -> 4 batched leases');
});

test('legacy jobs use incremental accounting, protect active owner, and keep job history format',async()=>{
 const dir=jobHistoryStore.root();await fs.mkdir(dir,{recursive:true});
 const now=Date.now(),oldId='jlegacyactive1',record=(id,status,ownerPid)=>({id,status,ownerPid,steps:[{tool:'read_file',args:{}}],results:[],currentStep:0,createdAt:now-1000,reported:true,continueOnError:false,timeoutMs:1000});
 await fs.writeFile(path.join(dir,oldId+'.json'),JSON.stringify(record(oldId,'running',process.pid)));
 const past=new Date(now-8*60*60_000);
 await fs.utimes(path.join(dir,oldId+'.json'),past,past);
 await fs.writeFile(path.join(dir,'foreign-note.json'),'keep me');
 for(let i=0;i<7;i++){
  const id='jlegacydone'+i;await fs.writeFile(path.join(dir,id+'.json'),JSON.stringify(record(id,'succeeded',undefined)));
 }
 jobHistoryStore.clearAccounting();
 await jobHistoryStore.put('job','jnewdone111',record('jnewdone111','succeeded',process.pid),{keep:3});
 const kept=await jobHistoryStore.listMetadata('job',100);
 assert.equal(kept.length,3);assert.ok(kept.some(x=>x.id===oldId));
 assert.equal(await fs.readFile(path.join(dir,'foreign-note.json'),'utf8'),'keep me');
 const base=jobHistoryStore.telemetry();
 for(let i=0;i<5;i++)await jobHistoryStore.put('job','jnewdone111',{...record('jnewdone111','succeeded',process.pid),revision:i},{keep:3});
 const final=jobHistoryStore.telemetry();
 assert.equal(final.scans-base.scans,0);assert.ok(final.protectedJobRecords>=1);
 assert.equal(JSON.parse(await fs.readFile(path.join(dir,'jnewdone111.json'),'utf8')).revision,4);
 console.log('BENCH warm job history: 5 updates, zero full directory scans');
});

test('job output cursors return only new settled results and preserve full historical paging', {timeout:30000},async()=>{
 const files=await Promise.all([1,2,3].map(i=>write('step'+i+'.ts','export const UNIQUE_STEP_'+i+' = '+i+';\n')));
 const spawned=ok(await callTool('spawn_job',{steps:files.map(f=>({tool:'read_code_file',args:{path:f}})),timeout_ms:15000}));
 await callTool('wait_jobs',{ids:[spawned.jobId],timeout_ms:15000});
 let cursor='start',chars=0;
 for(let i=1;i<=3;i++){
  const result=await callTool('get_job',{id:spawned.jobId,output_cursor:cursor,step_limit:1});
  const meta=ok(result),body=text(result);
  assert.equal(meta.newResults,1);assert.match(body,new RegExp('UNIQUE_STEP_'+i));
  for(let n=1;n<i;n++)assert.doesNotMatch(body,new RegExp('UNIQUE_STEP_'+n));
  chars+=body.length;cursor=meta.nextCursor;
 }
 const empty=await callTool('get_job',{id:spawned.jobId,output_cursor:cursor});
 assert.equal(ok(empty).newResults,0);assert.equal(ok(empty).unchanged,true);assert.doesNotMatch(text(empty),/UNIQUE_STEP_/);
 const whole=await callTool('get_job',{id:spawned.jobId});ok(whole);
 assert.match(text(whole),/UNIQUE_STEP_1/);assert.match(text(whole),/UNIQUE_STEP_3/);
 assert.equal((await callTool('get_job',{id:spawned.jobId,output_cursor:'v1:jwrongjob99:1'})).structuredContent.error.code,'JOB_OUTPUT_CURSOR_INVALID');
 const before=jobHistoryStore.telemetry();
 const parallel=await callTool('run_parallel',{calls:files.map(f=>({tool:'read_code_file',args:{path:f}})),timeout_ms:15000});
 assert.notEqual(parallel.isError,true);
 assert.ok(jobHistoryStore.telemetry().batchRecords-before.batchRecords>=3);
 console.log('BENCH cursor: 3 settled results delivered once; subsequent poll returned zero result bodies; 3 parallel identities batched');
});

test('graph resolves only changed import sources when provider topology is unchanged', {timeout:30000},async()=>{
 const base=path.join(root,'graph');
 await write('graph/a.ts','export const a=1;\n');await write('graph/b.ts','export const b=2;\n');
 const f=await write('graph/consumer.ts','import {a} from "./a.js";\nexport const c=a;\n');
 for(let i=0;i<10;i++)await write('graph/filler'+i+'.ts','export const x'+i+'='+i+';\n');
 const graph=await codeGraph.get(base,30,undefined,true);
 assert.equal(graph.connectionMode,'full');assert.equal(graph.connectionSources,13);
 // This benchmark exercises the deterministic resolver; a watcher event
 // arriving during a build intentionally triggers the conservative full path.
 // Watcher-driven invalidation has its own integration coverage.
 graph.watcher?.close();graph.watcher=undefined;
 await new Promise(resolve=>setImmediate(resolve));
 const rev=graph.graphRevision;
 await fs.writeFile(f,'import {b} from "./b.js";\nexport const c=b;\n');
 await new Promise(r=>setTimeout(r,75));codeGraph.invalidate(f);
 const changed=await codeGraph.get(base,30);
 assert.equal(changed.connectionMode,'incremental');assert.equal(changed.connectionSources,1);assert.ok(changed.graphRevision>rev);
 assert.ok(changed.edges.some(e=>e.from==='consumer.ts'&&e.to==='b.ts'));
 assert.ok(!changed.edges.some(e=>e.from==='consumer.ts'&&e.to==='a.ts'));
 await fs.writeFile(f,'import {b} from "./b.js";\nexport const c=b+1;\n');
 await new Promise(r=>setTimeout(r,75));codeGraph.invalidate(f);
 const body=await codeGraph.get(base,30);assert.equal(body.connectionSources,0);
 await write('graph/new.ts','export const newFile=1;\n');await new Promise(r=>setTimeout(r,75));codeGraph.invalidate(base);
 const full=await codeGraph.get(base,30);assert.equal(full.connectionMode,'full');
 console.log('BENCH graph import resolution: 13 -> 1 source; body-only edit -> 0 sources');
});

test('direct duplicate source reads share native execution and permission is rechecked before delivery', {timeout:15000},async()=>{
 const f=await write('direct.ts','export const direct_secret_fixture=1;\n');
 const open=fs.open;let release,opened=0;
 const gate=new Promise(r=>{release=r;});
 const stub=mock.method(fs,'open',async(...args)=>{if(String(args[0]).toLowerCase()===f.toLowerCase()){opened++;await gate;}return open(...args);});
 const before=readOnlyCoalescer.status();
 let one,two;
 try{
  one=callTool('read_code_file',{path:f});
  for(let i=0;i<100&&!opened;i++)await new Promise(r=>setTimeout(r,10));
  assert.ok(opened>0);
  two=callTool('read_code_file',{path:f});
  for(let i=0;i<100&&readOnlyCoalescer.status().joined===before.joined;i++)await new Promise(r=>setTimeout(r,10));
  assert.equal(readOnlyCoalescer.status().joined-before.joined,1);
  await configManager.setValue('allowedDirectories',[path.join(root,'other')]);
  release();
  const replies=await Promise.all([one,two]);
  assert.ok(replies.every(r=>r.isError===true));assert.ok(replies.every(r=>!JSON.stringify(r).includes('direct_secret_fixture')));
  assert.equal(opened,1);
 }finally{release();await Promise.allSettled([one,two]);stub.mock.restore();await configManager.setValue('allowedDirectories',[root]);}
 assert.match(ok(await callTool('read_code_file',{path:f})).text,/direct_secret_fixture/);
});

test('old owned temporary records are reclaimed, live and unrelated files remain',async(t)=>{
 const child=spawnSync(process.execPath,['-e','process.exit(0)']);
 if(!child.pid||processMayBeAlive(child.pid)){t.skip('Cannot confirm exited child PID on this platform');return;}
 const s=new BoundedLocalStore('temp-fixture',1024*1024,128*1024);
 await s.put('row','keep',{value:1});
 const orphan=path.join(s.root(),'row--keep.json.'+child.pid+'.0123456789.tmp');
 const live=path.join(s.root(),'row--keep.json.'+process.pid+'.0123456789.tmp');
 const foreign=path.join(s.root(),'unrelated.'+child.pid+'.0123456789.tmp');
 const young=path.join(s.root(),'row--young.json.'+child.pid+'.0123456789.tmp');
 for(const file of [orphan,live,foreign,young])await fs.writeFile(file,'fixture');
 const past=new Date(Date.now()-3*60*60_000);for(const file of [orphan,live,foreign])await fs.utimes(file,past,past);
 await s.pruneExisting();
 assert.equal(await fs.stat(orphan).catch(()=>null),null);
 for(const file of [live,foreign,young])assert.ok(await fs.stat(file));
 assert.equal(s.telemetry().orphanTempsRemoved,1);
});
