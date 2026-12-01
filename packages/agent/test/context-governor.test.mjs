import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {realpathSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {WebSocketServer} from 'ws';
import {BRC_PROTOCOL_VERSION} from 'brc-shared';
const scratch=await fs.mkdtemp(path.join(realpathSync.native(os.tmpdir()),'brc-context-final-'));
const root=path.join(scratch,'project');await fs.mkdir(root);
process.env.BRC_HOME=path.join(scratch,'home');process.env.BRC_LOG_LEVEL='silent';process.env.BRC_LOG_FILE='0';process.env.BRC_ERROR_LOG='0';
const {configManager}=await import('../dist/core/config-manager.js');
await configManager.setValue('allowedDirectories',[root]);
const {governResultJson,modelContextBudget,governedInputArgs,contextGovernorStatus}=await import('../dist/runtime/context-governor.js');
const {retainContextPreview,getContextPreview,clearContextPreviews,pruneContextPreviews,contextPreviewStatus}=await import('../dist/runtime/context-preview.js');
const {readResultHandle,dropResultHandle}=await import('../dist/runtime/roundtrip-accelerator.js');
const {executeCodeMode,CodeModeArgsSchema,normalizeCodeModeSource}=await import('../dist/runtime/code-mode.js');
const {callTool}=await import('../dist/dispatcher.js');
const {WsClient}=await import('../dist/transport/ws-client.js');
const {codeGraph}=await import('../dist/runtime/code-graph.js');
const {projectIndex}=await import('../dist/runtime/project-index.js');
const {clearCodeCache}=await import('../dist/runtime/code-structure.js');
const {harnessStateStore}=await import('../dist/runtime/bounded-local-store.js');
const sha=s=>createHash('sha256').update(s).digest('hex');
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const eventually=async(fn,ms=10000)=>{const end=Date.now()+ms;while(Date.now()<end){const r=fn();if(r)return r;await delay(10);}throw Error('fixture wait expired');};
const project=(tool,original,args={})=>JSON.parse(governResultJson(tool,args,original));
const bytes=v=>Buffer.byteLength(JSON.stringify(v),'utf8');
const result=v=>({content:[{type:'text',text:JSON.stringify(v)}],structuredContent:v});
const ok=r=>{assert.notEqual(r.isError,true,JSON.stringify(r));return r.structuredContent;};
after(async()=>{clearContextPreviews();clearCodeCache();codeGraph.clear();projectIndex.close();await configManager.close();await fs.rm(scratch,{recursive:true,force:true,maxRetries:8,retryDelay:100});});

test('defaults, explicit larger pages and scripts have separate budgets',()=>{
 for(const [tool,n]of Object.entries({write_file:1500,agent_status:2000,run_command:4000,start_search:5000,read_code_file:6000,read_multiple_files:16000,code_mode:20000}))assert.equal(modelContextBudget(tool),n);
 const a={source:'return '+JSON.stringify('x'.repeat(45000))+';',max_calls:48};assert.strictEqual(governedInputArgs('code_mode',a),a);
 assert.deepEqual(governedInputArgs('read_code_file',{path:'fixture'}),{path:'fixture'});
 process.env.BRC_SMALL_READ_PAGES='1';try{assert.deepEqual(governedInputArgs('read_code_file',{path:'fixture'}),{path:'fixture',maxChars:4000});}finally{delete process.env.BRC_SMALL_READ_PAGES;}
 const explicit={path:'fixture',maxChars:50000};assert.strictEqual(governedInputArgs('read_code_file',explicit),explicit);assert.ok(modelContextBudget('read_code_file',explicit)>6000);
 process.env.BRC_CONTEXT_MAX_BYTES='3000';try{assert.equal(modelContextBudget('code_mode',{report:'full'}),3000);}finally{delete process.env.BRC_CONTEXT_MAX_BYTES;}
 process.env.BRC_CONTEXT_BUDGET='0';try{const large=result({text:'x'.repeat(25000)});assert.deepEqual(project('read_file',large),large);}finally{delete process.env.BRC_CONTEXT_BUDGET;}
});
test('combined UTF-8 budget preserves exact contiguous UTF-16 source cursor and full hash',async()=>{
 clearContextPreviews();
 const text='🙂'.repeat(10000),digest=sha(text),receipt='b'.repeat(64);
 const original={content:[{type:'text',text:'duplicate preview '+text}],structuredContent:{path:path.join(root,'large.ts'),mode:'characters',charOffset:500,charLength:text.length,totalChars:500+text.length+1000,sha256:digest,receipt,text,truncated:true,nextCharOffset:500+text.length,next:{tool:'read_code_file',args:{path:path.join(root,'large.ts'),charOffset:500+text.length,charLength:12000}}}};
 assert.deepEqual(project('read_code_file',original),original,'native pages must not be silently shrunk');
 process.env.BRC_SMALL_READ_PAGES='1';const compact=project('read_code_file',original),m=compact.structuredContent;delete process.env.BRC_SMALL_READ_PAGES;
 assert.ok(bytes(compact)<=6000,bytes(compact));assert.equal(m.sha256,digest);assert.ok(m.text.length>0&&m.text.length<text.length);
 assert.equal(m.text,text.slice(0,m.text.length));assert.equal(m.nextCharOffset,500+m.text.length);assert.equal(m.next.args.charOffset,500+m.text.length);assert.equal(m.charLength,m.text.length);assert.equal(m.receipt,undefined);assert.equal(m.text.length%2,0);
 const saved=await readResultHandle({id:m.contextBudget.previewId,offset:0,length:1000});assert.equal(saved.volatile,true);assert.ok(saved.hasMore);
 console.log('BENCH source response: '+bytes(original)+' -> '+bytes(compact)+' bytes; exact offset preserved');
});
test('mutation outcome, rollback ID, hashes and pending/error workflow evidence survive projection',()=>{
 const file=path.join(root,'edit.ts'),digest='a'.repeat(64);
 const original={content:[{type:'text',text:'Changed file. '+('readback line\n'.repeat(6000))}],structuredContent:{changed:true,files:[{path:file,changed:true,beforeSha256:'b'.repeat(64),afterSha256:digest,preview:'x'.repeat(24000)}],rollbackSnapshotIds:['rollback-fixture'],writeCommitted:true},_meta:{executionOutcome:{state:'completed',tool:'edit_files',automaticRetry:false},mutationReceipt:{id:'receipt-fixture'}}};
 const compact=project('edit_files',original),m=compact.structuredContent;
 assert.equal(m.writeCommitted,true);assert.equal(m.outputTruncated,true);assert.equal(m.files[0].afterSha256,digest);assert.equal(compact._meta.executionOutcome.state,'completed');assert.deepEqual(m.rollbackSnapshotIds,['rollback-fixture']);assert.ok(bytes(compact)<=1500||m.contextBudget.criticalSafetyOverride===true);
 console.log('BENCH mutation response: '+bytes(original)+' -> '+bytes(compact)+' bytes');
 const steps=Array.from({length:48},(_,i)=>({tool:'read_code_file',outcome:i===30?'error':'ok',...(i===30?{errorCode:'FILE_CONFLICT'}:{}),durationMs:i,extra:'x'.repeat(1000)}));
 const workflow={isError:true,content:[{type:'text',text:'start\n'+'verbose '.repeat(10000)+'\nERROR FILE_CONFLICT\nexit 1'}],structuredContent:{status:'completed_with_step_errors',allCallsSucceeded:false,pending:true,pendingJobs:['jfixture123'],executionId:'execution-fixture',traceId:'trace-fixture',workflowId:'workflow-fixture',steps,error:{code:'FILE_CONFLICT',message:'Source changed'},recovery:{automaticRetry:false,suggestion:'Read fresh source before retrying.'},result:{payload:'x'.repeat(80000)}},_meta:{executionOutcome:{state:'uncertain',automaticRetry:false}}};
 const c=project('code_mode',workflow),s=c.structuredContent;
 assert.equal(c.isError,true);assert.equal(s.outputTruncated,true);assert.equal(s.allCallsSucceeded,false);assert.deepEqual(s.pendingJobs,['jfixture123']);assert.equal(s.steps[30].errorCode,'FILE_CONFLICT');assert.equal(s.error.code,'FILE_CONFLICT');assert.equal(s.recovery.automaticRetry,false);assert.equal(c._meta.executionOutcome.state,'uncertain');assert.ok(bytes(c)<=20000||s.contextBudget.criticalSafetyOverride===true);
 console.log('BENCH workflow response: '+bytes(workflow)+' -> '+bytes(c)+' bytes');
});
test('overflow handles are RAM-only, redacted, bounded, pageable and expirable',async()=>{
 clearContextPreviews();const before=harnessStateStore.telemetry().recordWrites;
 const original={content:[{type:'text',text:'needle token=private-secret-fixture\n'+'line '.repeat(12000)}],structuredContent:{password:'do-not-retain',nested:{apiKey:'hidden-fixture'},status:'succeeded'}};
 const compact=project('run_command',original),id=compact.structuredContent.contextBudget.previewId;
 const saved=getContextPreview(id);assert.equal(saved.redacted,true);assert.doesNotMatch(saved.text,/private-secret-fixture|do-not-retain|hidden-fixture/);
 const page=await readResultHandle({id,offset:0,length:1000}),find=await readResultHandle({id,query:'needle',length:1000});assert.equal(page.volatile,true);assert.equal(page.partial,true);assert.ok(find.hits.length);assert.equal(harnessStateStore.telemetry().recordWrites,before);
 await dropResultHandle(id);await assert.rejects(readResultHandle({id}),{code:'RESULT_HANDLE_NOT_FOUND'});
 for(let i=0;i<40;i++)assert.ok(retainContextPreview({output:'x'.repeat(120000),id:i},'fixture',120000));
 const status=contextPreviewStatus();assert.ok(status.entries<=status.maxEntries);assert.ok(status.estimatedBytes<=status.maxBytes);
 pruneContextPreviews(Date.now()+status.ttlMs+1);assert.equal(contextPreviewStatus().entries,0);
});
test('small results serialize once; UI/media remain unchanged',()=>{
 let n=0;const out={content:[{type:'text',text:'small'}],toJSON(){n++;return {content:this.content};}};assert.deepEqual(project('run_command',out),{content:out.content});assert.equal(n,1);
 const media={content:[{type:'image',data:'x'.repeat(100000),mimeType:'image/png'}]};assert.deepEqual(project('read_file',media),media);
 const ui=result({text:'x'.repeat(40000)});assert.deepEqual(project('read_file',ui,{origin:'ui'}),ui);
});
test('complete fenced JavaScript and 49k inline scripts run intact',async()=>{
 const fence='\x60\x60\x60javascript\nconst value=21;return value*2;\n\x60\x60\x60';
 assert.equal(normalizeCodeModeSource(fence),'const value=21;return value*2;');const malformed='prose\n'+fence;assert.equal(normalizeCodeModeSource(malformed),malformed);
 const run=source=>executeCodeMode(CodeModeArgsSchema.parse({source}),[],async()=>{throw Error('unexpected tool');});
 assert.equal(ok(await run(fence)).result,42);const large='/*'+'a'.repeat(49000)+'*/\nreturn {ok:true,n:42};';assert.deepEqual(ok(await run(large)).result,{ok:true,n:42});
});
test('hash-pinned 200k script file runs inside existing guest; stale hash, outside path, forbidden tools and oversize are denied',async()=>{
 const file=path.join(root,'workflow.js'),script='/*'+'x'.repeat(200000)+'*/\nreturn {answer:context.n*2,node:typeof process,require:typeof require,fetch:typeof fetch};';await fs.writeFile(file,script);
 const args={path:file,expected_sha256:sha(script),context:{n:21}};
 const run=a=>callTool('code_mode',{source:'return await tools.scripts.run('+JSON.stringify(a)+');'});
 assert.deepEqual(ok(await run(args)).result,{answer:42,node:'undefined',require:'undefined',fetch:'undefined'});
 const wrong=await run({...args,expected_sha256:'0'.repeat(64)});assert.equal(wrong.isError,true);assert.match(JSON.stringify(wrong),/FILE_CONFLICT/);
 const outside=path.join(scratch,'outside.js');await fs.writeFile(outside,'return 1;');
 const denied=await run({path:outside,expected_sha256:sha('return 1;')});assert.equal(denied.isError,true);assert.match(JSON.stringify(denied),/PATH_NOT_ALLOWED/);
 const forbidden='return await tools.call("set_config_value",{key:"allowedDirectories",value:[]});';await fs.writeFile(file,forbidden);
 const blocked=await run({...args,expected_sha256:sha(forbidden)});assert.equal(blocked.isError,true);assert.match(JSON.stringify(blocked),/CODE_MODE_TOOL_DENIED/);
 const large='/*'+'x'.repeat(270000)+'*/return 1;';await fs.writeFile(file,large);const oversize=await run({...args,expected_sha256:sha(large)});assert.equal(oversize.isError,true);assert.match(JSON.stringify(oversize),/FILE_TOO_LARGE/);
 console.log('BENCH script file: '+Buffer.byteLength(script)+' verified input bytes executed inside QuickJS; inline schema unchanged');
});
test('real loopback delivery governs whole response and retrieves overflow without re-executing mutation',{timeout:30000},async()=>{
 const server=new WebSocketServer({host:'127.0.0.1',port:0});await once(server,'listening');let socket,executions=0;const frames=[];
 server.on('connection',ws=>{socket=ws;ws.on('message',raw=>{const m=JSON.parse(String(raw));frames.push(m);if(m.type==='hello')ws.send(JSON.stringify({type:'welcome',protocol:BRC_PROTOCOL_VERSION,relayVersion:'fixture'}));});});
 const client=new WsClient({relayUrl:'http://127.0.0.1:'+server.address().port,token:'fixture-token',deviceId:randomUUID(),name:'Fixture',agentVersion:'1',coreVersion:'1',tools:[{name:'run_command',description:'fixture',inputSchema:{type:'object'},annotations:{readOnlyHint:false}},{name:'code_mode',description:'fixture',inputSchema:{type:'object'},annotations:{readOnlyHint:false}}],callTool:async(name,args)=>{
  if(name==='code_mode')return callTool(name,args);executions++;return {content:[{type:'text',text:'START\n'+'noise\n'.repeat(20000)+'\nUNIQUE FINAL NEEDLE'}],structuredContent:{exitCode:0,status:'succeeded',completed:true}};
 }});
 client.start();const send=async(tool,args,durable=false)=>{const id=randomUUID();socket.send(JSON.stringify({type:'call',id,tool,args,durable,timeoutMs:15000}));return {id,result:(await eventually(()=>frames.find(f=>f.type==='result'&&f.id===id))).result};};
 try{
  await eventually(()=>client.status().online);const first=await send('run_command',{},true),r=first.result;
  assert.ok(bytes(r)<=4000);assert.equal(r.structuredContent.exitCode,0);assert.equal(executions,1);
  const handle=r.structuredContent.contextBudget.previewId;
  const follow=await send('code_mode',{source:'return await tools.results.search('+JSON.stringify(handle)+',"UNIQUE FINAL NEEDLE",{length:1000});'});assert.notEqual(follow.result.isError,true);assert.match(JSON.stringify(follow.result),/UNIQUE FINAL NEEDLE/);assert.equal(executions,1);
  const workflow=await send('code_mode',{source:'return Array.from({length:30},(_,i)=>({index:i,text:"x".repeat(1000)}));'});assert.ok(bytes(workflow.result)<=20000);assert.equal(workflow.result.structuredContent.status,'completed');assert.equal(workflow.result.structuredContent.outputTruncated,true);
  socket.send(JSON.stringify({type:'result_request',id:first.id}));const replay=await eventually(()=>frames.find(f=>f.type==='result_replay'&&f.id===first.id));assert.deepEqual(replay.result,r);assert.equal(executions,1);assert.ok(contextGovernorStatus().avoidedBytes>0);
 }finally{client.stop();for(const c of server.clients)c.terminate();await new Promise(r=>server.close(r));}
});
