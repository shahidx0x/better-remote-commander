import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {realpathSync} from 'node:fs';
import {createRequire} from 'node:module';
const scratch=await fs.mkdtemp(path.join(realpathSync.native(os.tmpdir()),'brc-final-agent-speed-'));
const root=path.join(scratch,'project');
await fs.mkdir(root);
process.env.BRC_HOME=path.join(scratch,'agent');
process.env.BRC_LOG_LEVEL='silent';
process.env.BRC_LOG_FILE='0';
process.env.BRC_ERROR_LOG='0';
const require=createRequire(import.meta.url);
const excelEntry=require.resolve('exceljs');
const {configManager}=await import('../dist/core/config-manager.js');
await configManager.setValue('allowedDirectories',[root]);
const {callTool}=await import('../dist/dispatcher.js');
const {withCallContext}=await import('../dist/context.js');
const {readOnlyCoalescer,taskFingerprint}=await import('../dist/runtime/read-only-coalescer.js');
const {codeGraph}=await import('../dist/runtime/code-graph.js');
const {projectIndex}=await import('../dist/runtime/project-index.js');
const {semanticSearch,clearSemanticHotIndex}=await import('../dist/runtime/semantic-project-search.js');
const {projectAdaptiveToolResult}=await import('../dist/runtime/adaptive-result-budget.js');
const {jobReuseStatus}=await import('../dist/tools/jobs.js');
const {harnessStateStore,semanticCacheStore}=await import('../dist/runtime/bounded-local-store.js');
const ok=r=>{assert.notEqual(r.isError,true,JSON.stringify(r));return r.structuredContent;};
const write=async(name,body)=>{const f=path.join(root,name);await fs.mkdir(path.dirname(f),{recursive:true});await fs.writeFile(f,body);return f;};
after(async()=>{codeGraph.clear();projectIndex.close();clearSemanticHotIndex();harnessStateStore.clearAccounting();semanticCacheStore.clearAccounting();await configManager.close();await fs.rm(scratch,{recursive:true,force:true,maxRetries:8,retryDelay:100});});

test('ExcelJS is not loaded by dispatcher startup; first spreadsheet operation loads it and round-trips data',async()=>{
 assert.equal(require.cache[excelEntry],undefined,'no spreadsheet library at ordinary agent startup');
 const {ExcelFileHandler}=await import('../dist/core/utils/files/excel.js');
 assert.equal(require.cache[excelEntry],undefined);
 const h=new ExcelFileHandler(),f=path.join(root,'lazy.xlsx');
 await h.write(f,[['name','count'],['fixture',7]]);
 const read=await h.read(f,{sheet:'Sheet1'});
 assert.match(read.content,/fixture/);
 assert.ok(require.cache[excelEntry],'loaded only on workbook use');
});

test('read coalescing is exact, never joins old generation after mutation and skips pre-aborted callers',async()=>{
 assert.notEqual(taskFingerprint(JSON.parse('{"__proto__":{"x":1}}')),taskFingerprint({}));
 const cyclic={};cyclic.self=cyclic;assert.equal(taskFingerprint(cyclic),null);
 const args={path:'fixture.ts',offset:0};
 let calls=0,release;
 const gate=new Promise(r=>{release=r;});
 const invoke=async()=>{calls++;await gate;return 'old';};
 const first=readOnlyCoalescer.run('read_code_file',args,undefined,invoke);
 const joined=readOnlyCoalescer.run('read_code_file',{offset:0,path:'fixture.ts'},undefined,invoke);
 readOnlyCoalescer.beginMutation();
 try{
  const independent=await readOnlyCoalescer.run('read_code_file',args,undefined,async()=>{calls++;return 'during mutation';});
  assert.equal(independent.coalesced,false);
 }finally{readOnlyCoalescer.endMutation();}
 const fresh=await readOnlyCoalescer.run('read_code_file',args,undefined,async()=>{calls++;return 'fresh';});
 assert.equal(fresh.value,'fresh');assert.equal(fresh.coalesced,false);
 release();
 assert.equal((await first).value,'old');assert.equal((await joined).coalesced,true);assert.equal(calls,3);
 const abort=new AbortController();abort.abort(new Error('cancelled before execution'));
 await assert.rejects(readOnlyCoalescer.run('read_code_file',args,abort.signal,async()=>{calls++;return 'bad';}),/cancelled/);
 assert.equal(calls,3);
});

test('explicit reuse key returns one job within one invocation, refuses different inputs and isolates separate invocations',{timeout:30000},async()=>{
 const args={reuse_key:'fixture-build-key',group:'fixture-reuse',steps:[{tool:'run_command',args:{program:process.execPath,args:['-e','setTimeout(()=>console.log("fixture"),500)'],cwd:root}}],timeout_ms:15000};
 const context=id=>({id,client:null,remote:false});
 const before=jobReuseStatus();
 const [one,two]=await withCallContext(context('reuse-invocation-one'),()=>Promise.all([callTool('spawn_job',args),callTool('spawn_job',args)]));
 const a=ok(one),b=ok(two);
 assert.equal(a.jobId,b.jobId);assert.ok(a.reused||b.reused);
 try{
  const conflict=await withCallContext(context('reuse-invocation-one'),()=>callTool('spawn_job',{...args,group:'different'}));
  assert.equal(conflict.isError,true);assert.equal(conflict.structuredContent.error.code,'JOB_REUSE_CONFLICT');
  const another=ok(await withCallContext(context('reuse-invocation-two'),()=>callTool('spawn_job',args)));
  assert.notEqual(another.jobId,a.jobId);
  await callTool('wait_jobs',{ids:[a.jobId,another.jobId],timeout_ms:15000});
  const done=ok(await withCallContext(context('reuse-invocation-one'),()=>callTool('spawn_job',args)));
  assert.equal(done.jobId,a.jobId);assert.equal(done.reused,true);assert.equal(done.pending,false);
 }finally{await callTool('wait_jobs',{group:'fixture-reuse',timeout_ms:15000});}
 assert.ok(jobReuseStatus().reusedJobs-before.reusedJobs>=2);
});

test('test impact follows bounded reverse imports and keeps normal required checks',async()=>{
 const base=path.join(root,'impact');
 await write('impact/package.json','{"name":"impact-fixture","scripts":{"test":"node --test","build":"node -v"}}');
 await write('impact/auth.ts','export function login(){return true;}\n');
 await write('impact/service.ts','import {login} from "./auth.js";\nexport function service(){return login();}\n');
 await write('impact/tests/integration.test.ts','import {service} from "../service.js";\nexport const testService=service();\n');
 const r=ok(await callTool('test_impact',{path:base,files:['auth.ts']}));
 assert.equal(r.heuristic,true);assert.equal(r.graph.available,true);
 const detail=r.recommendations[0].candidateDetails.find(x=>x.file==='tests/integration.test.ts');
 assert.equal(detail?.distance,2,JSON.stringify(r));
 assert.ok(r.projectChecks.length>0);
});

test('existing project graph watcher invalidates semantic discovery on external source changes',{timeout:20000},async(t)=>{
 const base=path.join(root,'watch');
 const file=await write('watch/auth.ts','export function authMarker(){return "first";}\n');
 const graph=await codeGraph.get(base,20);
 if(!graph.watcher){t.skip('recursive file watcher unavailable on this platform');return;}
 const first=await semanticSearch({path:base,query:'auth marker',refresh:true});
 assert.match(first.results[0].preview,/first/);
 const version=graph.version;
 await fs.writeFile(file,'export function authMarker(){return "second";}\n');
 for(let i=0;i<50&&graph.version===version;i++)await new Promise(r=>setTimeout(r,20));
 assert.ok(graph.version>version,'existing watcher emitted change');
 const after=await semanticSearch({path:base,query:'auth marker'});
 assert.equal(after.index.rebuilt,true);assert.match(after.results[0].preview,/second/);
});

test('adaptive diagnostic compression keeps errors and tail even with huge first line, avoids invented result handle',()=>{
 const body='A'.repeat(30000)+'\nERROR: real compiler diagnostic\n'+('noise\n'.repeat(3000))+'FINAL EXIT STATUS: failed';
 const view=projectAdaptiveToolResult('run_command',{isError:true,content:[],structuredContent:{exitCode:1}},body,false);
 assert.ok(view.text.length<=12000);
 assert.match(view.text,/real compiler diagnostic/);
 assert.match(view.text,/FINAL EXIT STATUS/);
 assert.ok(!view.text.includes('resultHandle'));
 const saved=projectAdaptiveToolResult('run_command',{isError:true,content:[],structuredContent:{exitCode:1}},body,true);
 assert.match(saved.text,/resultHandle/);
});

test('lightweight RAM telemetry reports actual tools, duplicate prevention and accounting without full disk scans',async()=>{
 const before=harnessStateStore.telemetry();
 const status=ok(await callTool('agent_status',{performanceOnly:true}));
 assert.ok(status.performance.topTools.some(x=>x.tool==='spawn_job'));
 assert.ok(status.reuse.readJoined>=1);assert.ok(status.reuse.jobs.reusedJobs>=2);
 assert.equal(status.storage.harness.scans,before.scans);
 assert.ok(status.storage.harness.accounting.maxEntries<=1024);
 assert.ok(!JSON.stringify(status).includes('fixture-build-key'));
});
