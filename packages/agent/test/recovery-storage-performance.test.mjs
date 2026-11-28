import {test,after,mock} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const scratch=await fs.mkdtemp(path.join(os.tmpdir(),'brc-recovery-storage-'));
process.env.BRC_HOME=scratch;
const {BoundedLocalStore,harnessStateStore}=await import('../dist/runtime/bounded-local-store.js');
const {checkpointRecoveryCapsule,latestRecoveryCapsule,recoveryCheckpointPerformance,recoveryCapsuleStatus,clearRecoveryMetadataCache}=await import('../dist/runtime/recovery-capsule.js');
const root=path.join(scratch,'projects');
const capsule=(id,project,status='running')=>({id,workflowId:'wf-'+id,executionId:id,status,projects:[project],touchedPaths:[],pendingJobs:[],rollbackSnapshotIds:[],verification:[]});
const recordFile=(id)=>path.join(harnessStateStore.root(),'recovery--'+id+'.json');
after(async()=>{mock.restoreAll();clearRecoveryMetadataCache();await fs.rm(scratch,{recursive:true,force:true,maxRetries:8,retryDelay:100});});

test('combined quota and category retention uses one complete scan and no parsed record bodies',async()=>{
 const store=new BoundedLocalStore('combined-fixture',1024*1024,600*1024);
 for(let i=0;i<5;i++)await store.put('row','id'+i,{body:'x'.repeat(1000),i});
 await store.put('other','preserved',{body:'other'});
 const before=store.telemetry();
 const saved=await store.put('row','new',{body:'new'},{keep:3});
 const after=store.telemetry();
 assert.ok(after.scans-before.scans<=1);
 assert.equal(after.recordReads-before.recordReads,0);
 assert.equal(after.combinedRetentions-before.combinedRetentions,1);
 assert.equal(saved.pruned,3);
 assert.equal((await store.listMetadata('row')).length,3);
 assert.equal((await store.get('row','new')).body,'new');
 assert.equal((await store.get('other','preserved')).body,'other');
 await store.put('row','large1',{body:'a'.repeat(570*1024)},{keep:3});
 await store.put('row','large2',{body:'b'.repeat(570*1024)},{keep:3});
 assert.ok((await store.status()).bytes<=1024*1024);
 assert.equal((await store.get('row','large2')).body.length,570*1024);
 console.log('BENCH combined retention: '+(after.scans-before.scans)+' directory scans, 0 record bodies parsed');
});

test('incomplete enumeration and metadata failure reject before publication and preserve prior record',async()=>{
 const store=new BoundedLocalStore('incomplete-fixture',1024*1024,128*1024);
 await store.put('row','one',{version:1});
 store.clearAccounting();
 const opendir=fs.opendir;
 const extra=Array.from({length:4097},(_,i)=>({name:'noise-'+i,isFile:()=>false,isSymbolicLink:()=>false}));
 const stub=mock.method(fs,'opendir',async(...args)=>{
  const handle=await opendir(...args);
  if(String(args[0])!==store.root())return handle;
  return {async *[Symbol.asyncIterator](){yield* handle;yield* extra;}};
 });
 try{await assert.rejects(store.put('row','one',{version:2},{keep:3}),{code:'LOCAL_STORE_SCAN_INCOMPLETE'});}
 finally{stub.mock.restore();}
 assert.deepEqual(await store.get('row','one'),{version:1});
 store.clearAccounting();
 const lstat=fs.lstat,target=path.join(store.root(),'row--one.json');
 const statStub=mock.method(fs,'lstat',async(...args)=>String(args[0])===target?Promise.reject(Object.assign(Error('denied'),{code:'EACCES'})):lstat(...args));
 try{await assert.rejects(store.put('row','two',{version:2}),{code:'LOCAL_STORE_SCAN_INCOMPLETE'});}
 finally{statStub.mock.restore();}
 assert.deepEqual(await store.get('row','one'),{version:1});
 assert.equal(await store.get('row','two'),null);
 assert.equal(store.telemetry().rejectedIncompleteScans,2);
 assert.ok(!(await fs.readdir(store.root())).some(x=>x.endsWith('.tmp')));
});

test('warm checkpoints validate identity without reading bodies or touching timestamps; critical states still publish',async()=>{
 const input=capsule('warm',path.join(root,'warm'));
 const first=await checkpointRecoveryCapsule(input);
 const stat=await fs.stat(recordFile(input.id)),before=harnessStateStore.telemetry(),perf=recoveryCheckpointPerformance();
 for(let i=0;i<8;i++)assert.deepEqual(await checkpointRecoveryCapsule(input),first);
 const after=harnessStateStore.telemetry(),now=await fs.stat(recordFile(input.id));
 assert.equal(after.recordReads-before.recordReads,0);
 assert.equal(after.recordWrites-before.recordWrites,0);
 assert.equal(after.scans-before.scans,0);
 assert.equal(now.mtimeMs,stat.mtimeMs);
 assert.equal(recoveryCheckpointPerformance().skippedIdentical-perf.skippedIdentical,8);
 const critical={...input,status:'uncertain',uncertainMutation:{index:2,tool:'edit_files'}};
 const a=harnessStateStore.telemetry();
 await checkpointRecoveryCapsule(critical);
 await checkpointRecoveryCapsule(critical);
 const b=harnessStateStore.telemetry();
 assert.equal(b.recordWrites-a.recordWrites,2);
 assert.ok(b.scans-a.scans<=2);
 const row=await latestRecoveryCapsule(input.projects[0]);
 assert.equal(row.status,'uncertain');assert.equal(row.uncertainMutation.tool,'edit_files');
 console.log('BENCH eight identical warm checkpoints: 8 -> 0 body reads, 0 writes, 0 directory scans');
});

test('recovery lookup skips known unrelated records, reads selected candidate from disk, and detects replacement/deletion',async()=>{
 const target=path.join(root,'target');
 await checkpointRecoveryCapsule({...capsule('target',target),lastSafeStep:{index:1,tool:'read_file',outcome:'ok'}});
 // Force a known newer mtime ordering without depending on filesystem tie order.
 const newer=Date.now()+1000;
 for(let i=0;i<30;i++){
  const id='noise'+String(i).padStart(2,'0');
  await checkpointRecoveryCapsule(capsule(id,path.join(root,'noise'+i)));
  await fs.utimes(recordFile(id),new Date(newer+i),new Date(newer+i));
 }
 // Cold startup reads older-format disk records until first match, populating metadata.
 clearRecoveryMetadataCache();
 const before=harnessStateStore.telemetry();
 const first=await latestRecoveryCapsule(target);
 const cold=harnessStateStore.telemetry();
 assert.equal(first.id,'target');
 assert.ok(cold.recordReads-before.recordReads>=30);
 const warm=await latestRecoveryCapsule(target);
 const after=harnessStateStore.telemetry();
 assert.equal(warm.id,'target');assert.equal(after.recordReads-cold.recordReads,1);
 const statusBefore=harnessStateStore.telemetry();
 await recoveryCapsuleStatus();
 assert.equal(harnessStateStore.telemetry().recordReads-statusBefore.recordReads,0);
 const p=recoveryCheckpointPerformance();
 assert.ok(p.cachedEntries<=128);assert.ok(p.estimatedMetadataBytes<=512*1024);
 // External atomic replacement of a known unrelated record must invalidate its metadata.
 const id='noise29',old=await harnessStateStore.get('recovery',id);
 await harnessStateStore.put('recovery',id,{...old,projects:[process.platform==='win32'?target.toLowerCase():target],status:'pending',pendingJobs:['existing-job'],updatedAt:Date.now()});
 await fs.utimes(recordFile(id),new Date(newer+100),new Date(newer+100));
 const changed=await latestRecoveryCapsule(target);
 assert.equal(changed.id,id);assert.deepEqual(changed.pendingJobs,['existing-job']);
 await harnessStateStore.remove('recovery',id);
 assert.equal((await latestRecoveryCapsule(target)).id,'target');
 assert.equal(await latestRecoveryCapsule(target,'target'),null);
 console.log('BENCH recovery lookup: '+(cold.recordReads-before.recordReads)+' cold body reads -> '+(after.recordReads-cold.recordReads)+' warm body read');
});

test('cold legacy checkpoint survives failed publication and concurrent same-ID transitions serialize',async()=>{
 const project=path.join(root,'legacy');
 const id='legacy',now=Date.now()-1000;
 const legacy={...capsule(id,project,'pending'),version:1,createdAt:now,updatedAt:now,projects:[process.platform==='win32'?project.toLowerCase():project],pendingJobs:['old-job']};
 await harnessStateStore.put('recovery',id,legacy);
 clearRecoveryMetadataCache();
 assert.deepEqual((await latestRecoveryCapsule(project)).pendingJobs,['old-job']);
 const rename=fs.rename;
 const stub=mock.method(fs,'rename',async(...args)=>String(args[1])===recordFile(id)?Promise.reject(Object.assign(Error('publication failure'),{code:'EACCES'})):rename(...args));
 try{await assert.rejects(checkpointRecoveryCapsule({...capsule(id,project,'completed')}),{code:'EACCES'});}
 finally{stub.mock.restore();}
 clearRecoveryMetadataCache();
 const unchanged=await latestRecoveryCapsule(project);
 assert.equal(unchanged.status,'pending');assert.deepEqual(unchanged.pendingJobs,['old-job']);
 const [pending,completed]=await Promise.all([
  checkpointRecoveryCapsule({...capsule(id,project,'pending'),pendingJobs:['new-job']}),
  checkpointRecoveryCapsule(capsule(id,project,'completed'))
 ]);
 assert.equal(pending.createdAt,now);assert.equal(completed.createdAt,now);
 assert.equal((await harnessStateStore.get('recovery',id)).status,'completed');
 assert.equal(await latestRecoveryCapsule(project),null);
});
