import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {realpathSync} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
const scratch=await fs.mkdtemp(path.join(realpathSync.native(os.tmpdir()),'brc-overhead-'));
const root=path.join(scratch,'project');
await fs.mkdir(root);
process.env.BRC_HOME=path.join(scratch,'agent');
process.env.BRC_LOG_LEVEL='silent';
process.env.BRC_LOG_FILE='0';
process.env.BRC_ERROR_LOG='0';
process.env.BRC_RESULT_TEXT_MODE='compact';
const {configManager}=await import('../dist/core/config-manager.js');
await configManager.setValue('allowedDirectories',[root]);
const {callTool}=await import('../dist/dispatcher.js');
const {codeGraph}=await import('../dist/runtime/code-graph.js');
const {projectIndex}=await import('../dist/runtime/project-index.js');
const {BoundedLocalStore,harnessStateStore}=await import('../dist/runtime/bounded-local-store.js');
const {checkpointRecoveryCapsule,recoveryCheckpointPerformance}=await import('../dist/runtime/recovery-capsule.js');
const {recordProjectMutation,recordProjectVerification,getVerificationEvidence,verificationPerformanceStatus,completedVerification}=await import('../dist/runtime/verification-evidence.js');
const {autoSaveSuccessfulWorkflow,saveSnippet,selectSavedWorkflow}=await import('../dist/runtime/harness-vnext.js');
const {openProjectSession,observeProjectSessionBatch}=await import('../dist/runtime/roundtrip-accelerator.js');
const {compactDuplicatedToolText}=await import('../dist/runtime/result-presentation.js');
const ok=r=>{assert.notEqual(r.isError,true,JSON.stringify(r));return r.structuredContent;};
const write=async(name,body)=>{const f=path.join(root,name);await fs.mkdir(path.dirname(f),{recursive:true});await fs.writeFile(f,body);return f;};
after(async()=>{codeGraph.clear();projectIndex.close();await configManager.close();await fs.rm(scratch,{recursive:true,force:true,maxRetries:8,retryDelay:100});});

test('count retention parses zero payloads, enforces category cap, preserves other categories and byte quota',async()=>{
 const store=new BoundedLocalStore('overhead-fixture',1024*1024,128*1024);
 for(let i=0;i<12;i++)await store.put('row','id'+i,{text:'x'.repeat(5000),i});
 await store.put('other','keep',{kept:true});
 const before=store.telemetry();
 assert.equal(await store.trimCategory('row',5),7);
 const after=store.telemetry();
 assert.equal(after.recordReads-before.recordReads,0);
 assert.equal((await store.list('row')).length,5);
 assert.deepEqual(await store.get('other','keep'),{kept:true});
 assert.ok((await store.status()).bytes<=1024*1024);
 console.log('BENCH retention: 12 record bodies -> 0 parsed; 7 safely removed');
});

test('ordinary identical checkpoints skip writes, while uncertain markers and terminal states persist',async()=>{
 const row={id:'fixture-recovery',workflowId:'workflow',executionId:'fixture-recovery',status:'running',
  projects:[root],touchedPaths:[],pendingJobs:[],rollbackSnapshotIds:[],verification:[]};
 const before=harnessStateStore.telemetry(),skipped=recoveryCheckpointPerformance().skippedIdentical;
 await checkpointRecoveryCapsule(row);
 for(let i=0;i<7;i++)await checkpointRecoveryCapsule(row);
 const after=harnessStateStore.telemetry();
 assert.equal(after.recordWrites-before.recordWrites,1);
 assert.equal(recoveryCheckpointPerformance().skippedIdentical-skipped,7);
 assert.equal(after.recordReads-before.recordReads,0,'validated warm fingerprints skip existing body reads as well as retention parsing');
 const uncertain={...row,uncertainMutation:{index:1,tool:'edit_block'}};
 await checkpointRecoveryCapsule(uncertain);
 await checkpointRecoveryCapsule(uncertain);
 assert.equal(harnessStateStore.telemetry().recordWrites-after.recordWrites,2);
 await checkpointRecoveryCapsule({...row,status:'completed'});
 assert.equal((await harnessStateStore.get('recovery',row.id)).status,'completed');
 console.log('BENCH identical running checkpoints: 8 -> 1 publication; mutation boundaries not skipped');
});

test('verification captures hashes once, stale revision requires no rehash, concurrent changes are recorded and explicit reads stay fresh',async()=>{
 const dir=path.join(root,'verification');
 const files=await Promise.all([1,2,3].map(i=>write('verification/file'+i+'.ts','export const value='+i+';\n')));
 await Promise.all(files.map(f=>recordProjectMutation(dir,'write_file',{path:f})));
 const unverified=await getVerificationEvidence(dir);
 assert.equal(unverified.revision,3);assert.equal(unverified.changedPaths.length,3);
 const before=verificationPerformanceStatus();
 const v=await recordProjectVerification(dir,'verify_project',true);
 const after=verificationPerformanceStatus();
 assert.equal(v.state,'current');assert.equal(v.hashCheck,'captured');
 assert.equal(after.hashReads-before.hashReads,3);
 await fs.writeFile(files[0],'export const value=9;\n');
 const stale=await getVerificationEvidence(dir);
 assert.equal(stale.state,'stale');assert.equal(stale.hashCheck,'fresh');
 assert.ok(stale.changedSinceVerification.includes(files[0]));
 const base=verificationPerformanceStatus();
 const mutated=await recordProjectMutation(dir,'write_file',{path:files[0]});
 assert.equal(mutated.state,'stale');assert.equal(mutated.hashCheck,'deferred-stale');
 assert.equal(verificationPerformanceStatus().hashReads-base.hashReads,0);
 assert.equal(mutated.currentRevision,4);
 console.log('BENCH verification capture: 6 -> 3 file hashes; mutation invalidation: 3 -> 0 hashes');
});

test('preview and pending work never count as completed verification',async()=>{
 const dir=path.join(root,'preview');
 await write('preview/package.json','{"name":"fixture","scripts":{"test":"node -e \"process.exit(0)\""}}'.replace('node -e "process.exit(0)"','node -v'));
 await write('preview/index.ts','export const preview=1;\n');
 const r=ok(await callTool('run_project_checks',{path:dir,scripts:['test'],execute:false}));
 assert.equal(r.execute,false);
 assert.equal((await getVerificationEvidence(dir)).state,'unverified');
 assert.equal(completedVerification('verify_project',{}, {passed:true,pending:true}),false);
 assert.equal(completedVerification('verify_project',{}, {passed:true}),true);
 assert.equal(completedVerification('run_project_checks',{}, {passed:true,executed:false}),false);
 assert.equal(completedVerification('run_project_checks',{}, {passed:true,executed:true}),true);
});

test('duplicate workflow autosave avoids writes; automatic scripts need exact selection; built-in procedures use fresh inputs',async()=>{
 const source='return "fixture unique workflow";';
 const before=harnessStateStore.telemetry();
 const [first,concurrent]=await Promise.all([
   autoSaveSuccessfulWorkflow(source,['read_file','read_code_file']),
   autoSaveSuccessfulWorkflow(source,['read_file','read_code_file'])
 ]);
 assert.equal(first.id,concurrent.id);
 const after=harnessStateStore.telemetry();
 assert.equal(after.recordWrites-before.recordWrites,1);
 const again=await autoSaveSuccessfulWorkflow(source,['read_file','read_code_file']);
 assert.equal(first.id,again.id);
 assert.equal(harnessStateStore.telemetry().recordWrites,after.recordWrites);
 const manualSource='return "manual collision";';
 const name='auto-'+createHash('sha256').update(manualSource).digest('hex').slice(0,16);
 await saveSnippet({name,source:'return "user-owned";',description:'manual'});
 const collision=await autoSaveSuccessfulWorkflow(manualSource,['read_file','read_code_file']);
 assert.equal(collision.skipped,'manual-snippet-preserved');
 assert.equal((await selectSavedWorkflow(name)).source,'return "user-owned";');
 await saveSnippet({name:'auto-uniqueword778',description:'uniqueword778',source:'return 1;',automatic:true});
 assert.equal(await selectSavedWorkflow('uniqueword778'),null);
 const exactBefore=harnessStateStore.telemetry();
 assert.equal((await selectSavedWorkflow('auto-uniqueword778')).source,'return 1;');
 assert.equal(harnessStateStore.telemetry().recordReads-exactBefore.recordReads,1);
 const f=await write('template.ts','const initial=1;\n');
 const run=async()=>ok(await callTool('code_mode',{source:'return await tools.workflows.run("brc:read-ranges",{files:[{path:'+JSON.stringify(f)+',ranges:[{startLine:1,endLine:1}]}]});',max_calls:3,max_runtime_ms:20000})).result;
 const result=await run();
 assert.equal(result.matched,true);assert.match(result.value.structuredContent.files[0].ranges[0].text,/initial=1/);
 await fs.writeFile(f,'const initial=2;\n');
 assert.match((await run()).value.structuredContent.files[0].ranges[0].text,/initial=2/);
 const match=await selectSavedWorkflow('brc:locate-code');
 assert.equal(match.builtIn,true);assert.ok(match.source.includes('context.query'));
 console.log('BENCH autosave: 2 identical saves -> 1 publication; templates read fresh inputs');
});

test('project observations deduplicate no-op writes without losing new metadata',async()=>{
 const record=await openProjectSession({name:'fixture-session',root,state:{preserve:true}});
 const first=[{tool:'read_code_file',args:{path:path.join(root,'template.ts')}}];
 await observeProjectSessionBatch(record.id,first);
 const before=harnessStateStore.telemetry();
 for(let i=0;i<5;i++)await observeProjectSessionBatch(record.id,first);
 assert.equal(harnessStateStore.telemetry().recordWrites,before.recordWrites);
 await observeProjectSessionBatch(record.id,[{tool:'get_job',args:{},meta:{jobId:'jfixture'}}]);
 const saved=await harnessStateStore.get('session',record.id);
 assert.ok(saved.jobIds.includes('jfixture'));assert.deepEqual(saved.state,{preserve:true});
});

test('exact duplicate result projection serializes source only once and keeps independent text intact',()=>{
 let serializations=0;
 const source={text:'payload '.repeat(1000),toJSON(){serializations++;return {text:this.text};}};
 const original=JSON.stringify(source);serializations=0;
 const compact=compactDuplicatedToolText({content:[{type:'text',text:original}],structuredContent:source});
 assert.equal(serializations,1);
 assert.equal(compact.structuredContent,source);
 assert.ok(compact.content[0].text.length<original.length);
 const independent={content:[{type:'text',text:'independent text'}],structuredContent:{text:'source'}};
 assert.equal(compactDuplicatedToolText(independent),independent);
});

test('active job discovery returns live structured IDs without starting or replaying work',async()=>{
 const group='brc-overhead-fixture';
 const before=ok(await callTool('list_jobs',{status:'active',group}));
 assert.equal(before.total,0);
 const job=ok(await callTool('spawn_job',{group,label:'short local fixture',steps:[{tool:'run_command',args:{program:process.execPath,args:['-e','setTimeout(()=>{},2000)'],cwd:root}}],timeout_ms:15000}));
 try{
  const active=ok(await callTool('list_jobs',{status:'active',group}));
  assert.ok(active.jobs.some(j=>j.id===job.jobId),JSON.stringify({job,active}));
  assert.equal(active.liveOnly,true);
  const local=ok(await callTool('code_mode',{source:'return await tools.workflows.run("brc:active-jobs",{group:'+JSON.stringify(group)+'});',max_calls:3,max_runtime_ms:10000})).result;
  assert.equal(local.matched,true);assert.ok(local.value.structuredContent.jobs.some(j=>j.id===job.jobId));
  assert.ok(!JSON.stringify(active).includes('setTimeout'));
 }finally{await callTool('wait_jobs',{ids:[job.jobId],timeout_ms:15000});}
 const end=ok(await callTool('list_jobs',{status:'active',group}));
 assert.equal(end.total,0);
});
