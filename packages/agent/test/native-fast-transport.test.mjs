// Real HTTP MCP -> relay -> WebSocket -> compiled agent CLI, using disposable state.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {mkdtempSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createHash,randomUUID} from 'node:crypto';
import {buildRelay} from '../../relay/dist/app.js';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,ms=15000){const start=Date.now();while(Date.now()-start<ms){if(await fn())return;await sleep(30);}throw new Error('Timed out waiting for integration fixture');}

test('native fast profile: real MCP reads, grouped direct writes and AST-grep',{timeout:45000},async t=>{
 // Exercise the default native fast catalog over the actual transport.
 const previousProfile=process.env.BRC_MCP_TOOL_PROFILE;
 process.env.BRC_MCP_TOOL_PROFILE='fast';
 const dir=mkdtempSync(path.join(realpathSync.native(tmpdir()),'brc-transport-test-'));
 const project=path.join(dir,'project'),home=path.join(dir,'agent');await fs.mkdir(project);
 const p=path.join(project,'sample.ts'),source='const sourceSecret = "DO_NOT_LOG_SOURCE_7e164";\nconst value = 1;\n';await fs.writeFile(p,source);
 await fs.writeFile(path.join(project,'package.json'),JSON.stringify({name:'mcp-fixture',packageManager:'pnpm@11.24.0',scripts:{test:'node --check sample.ts'}}));
 await fs.writeFile(path.join(project,'AGENTS.md'),'Keep edits small. Verify before completion.');
 const relay=await buildRelay({port:0,host:'127.0.0.1',publicUrl:'http://127.0.0.1:3210',trustProxy:false,dbFile:path.join(dir,'relay.sqlite'),sessionSecret:'integration-only-stable-strong-test-secret-32-plus-characters',adminUser:'admin',adminPassword:'test-only',relayVersion:'integration'},()=>{});
 await new Promise(r=>relay.http.listen(0,'127.0.0.1',r));
 const url=`http://127.0.0.1:${relay.http.address().port}`,user=relay.store.getUserByName('admin');
 const token=relay.store.issueDeviceToken('integration-pc',user.id,'Test PC','win32'),apiKey=relay.store.createApiKey(user.id,'integration');
 const astBin=path.join(process.env.USERPROFILE??process.env.HOME??'', '.brc','plugins','node','node_modules','@ast-grep','cli-win32-x64-msvc');
 const child=spawn(process.execPath,[path.resolve('packages/agent/dist/cli.js'),'--relay',url,'--device-id','integration-pc','--name','Test PC','--no-browser','--allow-dir',project],{windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,PATH:astBin+path.delimiter+process.env.PATH,BRC_HOME:home,BRC_TOKEN:token,BRC_PLUGINS:'none',BRC_CONSOLE_MODE:'verbose',BRC_LOG_FILE:'1',BRC_LOG_LEVEL:'info',BRC_DEBUG:'0',BRC_ERROR_LOG:'0',BRC_TOOL_HISTORY:'0',BRC_DURABLE_CODING:'0',BRC_OPERATION_RECEIPTS:'0',BRC_SMALL_READ_PAGES:'0',BRC_SOURCE_PAGE_CACHE:'0',BRC_REQUIRE_SOURCE_HASH:'0'}});
 let output='',seq=0;for(const stream of [child.stdout,child.stderr])stream.on('data',b=>{output=(output+b.toString()).slice(-1000000);});
 async function rpc(method,params){
  const r=await fetch(`${url}/mcp`,{method:'POST',headers:{authorization:`Bearer ${apiKey.raw}`,'content-type':'application/json',accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:++seq,method,params}),signal:AbortSignal.timeout(20000)});
  const text=await r.text();assert.equal(r.status,200,text);
  const messages=text.trim().startsWith('{')?[JSON.parse(text)]:text.split('\n').filter(l=>l.startsWith('data: ')).map(l=>JSON.parse(l.slice(6)));
  const answer=messages.find(m=>m.result!==undefined||m.error!==undefined);assert.ok(answer,text);assert.equal(answer.error,undefined,JSON.stringify(answer));return answer.result;
 }
 const tool=(name,args={})=>rpc('tools/call',{name,arguments:args});
 try{
  await until(()=>relay.hub.list().length===1);
  await rpc('initialize',{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'integration-test',version:'1'}});
  const hash=s=>createHash('sha256').update(s).digest('hex');
  const ok=r=>{assert.notEqual(r.isError,true,JSON.stringify(r));return r;};
  const d=await rpc('tools/list',{}),names=d.tools.map(t=>t.name);
  assert.equal(names.length,39);assert.equal(new Set(names).size,39);
  const titles=d.tools.map(t=>t.annotations.title.split(' ')[0]);assert.equal(new Set(titles).size,39);
  assert.ok(titles.every(x=>x.codePointAt(0)>127));
  const cfg=ok(await tool('get_config',{})).structuredContent;
  assert.equal(cfg.range.max,20000);
  ok(await tool('set_config_value',{key:'fileReadLineLimit',value:3}));
  const limitPath=path.join(project,'limit.txt'),limitText=Array.from({length:2500},(_,i)=>'line '+i).join('\n');
  await fs.writeFile(limitPath,limitText);
  const first=ok(await tool('read_file',{path:limitPath}));assert.equal(first.structuredContent.read.returnedLines,3);
  assert.equal(first.structuredContent.read.rangeComplete,true);
  assert.equal(first.structuredContent.read.truncated,false);
  assert.equal(first.structuredContent.read.hasMoreLines,true);
  assert.equal(first.structuredContent.read.fileComplete,false);
  const requested=ok(await tool('read_multiple_files',{files:[{path:limitPath,offset:100,length:8},{path:limitPath,offset:200,length:8}]}));
  assert.equal(requested.structuredContent.batch.truncated,false);
  assert.equal(requested.structuredContent.batch.more,true);
  assert.ok(requested.structuredContent.batch.continuations.every(c=>c.reason.includes('only if needed')));
  assert.match(requested.content.map(c=>c.text).join('\n'),/line 107/);
  ok(await tool('set_config_value',{key:'fileReadLineLimit',value:2500}));
  const largeRead=ok(await tool('read_file',{path:limitPath}));assert.equal(largeRead.structuredContent.read.returnedLines,2500);
  const batchRead=ok(await tool('read_multiple_files',{paths:[limitPath]}));assert.ok(batchRead.content.some(c=>c.text?.includes('line 2499')));
  // Regression: a successful read embedded in parallel execution must not
  // lose its middle to the old 16k history/4k response preview limits.
  const beforeRemote=ok(await tool('agent_status',{})).structuredContent.remoteRequests;
  const wrapped=ok(await tool('run_parallel',{calls:[{tool:'read_multiple_files',args:{paths:[limitPath]}},{tool:'read_file',args:{path:limitPath,offset:5,length:10}}]}));
  const wrappedText=wrapped.content.map(c=>c.text??'').join('\n');
  assert.ok(wrappedText.includes(limitText),'Complete native source text must survive the parallel wrapper');
  assert.equal(wrapped.structuredContent.sourceResults.length,2);
  assert.equal(wrapped.structuredContent.sourceResults[0].wrapperTruncated,false);
  assert.equal(wrapped.structuredContent.sourceResults[0].batch.truncated,false);
  const afterRemote=ok(await tool('agent_status',{})).structuredContent.remoteRequests;
  assert.equal(afterRemote.received-beforeRemote.received,2,'Two outer requests, not nested read operations');
  assert.equal(afterRemote.settled-beforeRemote.settled,2);
  const bounded=ok(await tool('run_parallel',{calls:[{tool:'read_file',args:{path:limitPath}}],output_chars:2000}));
  const boundedSource=bounded.structuredContent.sourceResults[0];
  assert.equal(boundedSource.wrapperTruncated,false);
  assert.equal(boundedSource.read.outputTruncated,true);
  assert.equal(boundedSource.read.rangeComplete,false);
  assert.ok(boundedSource.read.next.args.offset>0);
  const nextPage=ok(await tool(boundedSource.read.next.tool,boundedSource.read.next.args));
  assert.ok(nextPage.content.some(c=>c.text?.includes('line '+boundedSource.read.next.args.offset)));
  console.log('PARALLEL_READ_BENCH '+JSON.stringify({nativeSourceChars:limitText.length,wrappedTextChars:wrappedText.length,wholeSourcePreserved:true,wrapperTruncated:false,remoteRequestsPerParallelCall:1,nestedActions:2}));

  ok(await tool('set_config_value',{key:'fileWriteLineLimit',value:2}));
  const writePath=path.join(project,'write-limit.txt');
  const rejectedWrite=await tool('write_file',{path:writePath,mode:'rewrite',content:'a\nb\nc'});assert.equal(rejectedWrite.isError,true);
  assert.equal(await fs.stat(writePath).then(()=>true,()=>false),false);
  ok(await tool('set_config_value',{key:'fileWriteLineLimit',value:3000}));
  ok(await tool('write_file',{path:writePath,mode:'rewrite',content:limitText}));assert.equal(await fs.readFile(writePath,'utf8'),limitText);
  const denied=await tool('set_config_value',{key:'allowedDirectories',value:[]});assert.equal(denied.isError,true);

  assert.equal(d.tools.find(t=>t.name==='edit_block').inputSchema.properties.expected_sha256,undefined);
  assert.equal(d.tools.find(t=>t.name==='edit_block').inputSchema.properties.operationId,undefined);
  for(const name of ['ast_search','ast_rewrite','edit_block','edit_files','workspace_batch','read_multiple_files'])assert.ok(names.includes(name),name);
  assert.ok(names.includes('run_parallel'));for(const n of ['code_mode','sandbox_run','context_pack','read_code_file','read_code_ranges','recover_operation'])assert.ok(!names.includes(n),n);
  const disabled=await tool('code_mode',{source:'return 1;'});assert.equal(disabled.structuredContent.error.code,'TOOL_DISABLED_IN_NATIVE_PROFILE');
  const astPath=path.join(project,'ast-fixture.ts');
  await fs.writeFile(astPath,'const x = oldApi(1);\n// oldApi(2)\n');
  const astFound=ok(await tool('ast_search',{path:astPath,lang:'ts',pattern:'oldApi($X)'}));
  assert.match(astFound.content.map(c=>c.text).join('\n'),/oldApi\(1\)/);
  const astChanged=ok(await tool('ast_rewrite',{path:astPath,lang:'ts',pattern:'oldApi($X)',rewrite:'newApi($X)',dry_run:false}));
  assert.match(astChanged.content.map(c=>c.text).join('\n'),/direct native writes/);
  assert.equal(await fs.readFile(astPath,'utf8'),'const x = newApi(1);\n// oldApi(2)\n');
  const large=Array.from({length:120},(_,i)=>'const item'+i+' = "'+'a'.repeat(60)+'";').join('\n');
  const largePath=path.join(project,'large.ts');await fs.writeFile(largePath,large);
  const page=ok(await tool('read_file',{path:largePath,length:120,maxChars:24000}));assert.ok(page.content.map(c=>c.text??'').join('\n').includes(large));
  const files=Array.from({length:16},(_,i)=>'file-'+i+'.ts');
  const create=ok(await tool('workspace_batch',{path:project,dryRun:false,changes:files.map(file=>({path:file,mode:'create',content:'const value = 1;\n'})),reads:files.map(file=>({path:file}))}));
  assert.equal(create.structuredContent.changes.length,16);assert.equal(create.structuredContent.reads.length,16);
  assert.equal(create._meta.recoveryMode,'live-only');assert.equal(create._meta.operationId,undefined);
  const begin=performance.now();
  for(const file of files)ok(await tool('edit_block',{file_path:path.join(project,file),old_string:'value = 1',new_string:'value = 2'}));
  const individualMs=performance.now()-begin;
  const start=performance.now();
  const batch=ok(await tool('edit_files',{files:files.map(file=>({path:path.join(project,file),edits:[{old_string:'value = 2',new_string:'value = 3'}]}))}));
  const batchMs=performance.now()-start;
  assert.equal(batch._meta.recoveryMode,'live-only');assert.equal(batch._meta.operationId,undefined);
  for(const file of files)assert.equal(await fs.readFile(path.join(project,file),'utf8'),'const value = 3;\n');
  const invalid=await tool('edit_files',{files:[{path:path.join(project,files[0]),edits:[{old_string:'value = 3',new_string:'value = 4'}]},{path:path.join(project,files[1]),edits:[{old_string:'nonexistent exact anchor',new_string:'value = 4'}]}]});
  assert.equal(invalid.isError,true);assert.equal(await fs.readFile(path.join(project,files[0]),'utf8'),'const value = 3;\n');
  const search=ok(await tool('start_search',{path:project,pattern:'const value',searchType:'content',literalSearch:true,maxResults:30}));
  assert.equal(search.structuredContent.isComplete,true);
  assert.equal(search.structuredContent.sourceContext,undefined);
  assert.equal(typeof search._meta.relayPreDispatchMs,'number');
  const cmdStart=performance.now();
  const cmd=ok(await tool('run_command',{program:process.execPath,args:['-e','setTimeout(()=>console.log("SHORT_COMMAND_OK"),5500)'],cwd:project,timeout_ms:10000}));
  assert.equal(cmd.structuredContent?.pending??false,false);
  assert.match(cmd.content.map(c=>c.text??'').join('\n'),/SHORT_COMMAND_OK/);
  console.log('SHORT_COMMAND_BENCH '+JSON.stringify({wallMs:Math.round(performance.now()-cmdStart),agentMs:cmd._meta.agentTotalMs,relayMs:cmd._meta.relayDurationMs,preDispatchMs:cmd._meta.relayPreDispatchMs,pending:false}));
  const pending=ok(await tool('run_command',{program:process.execPath,args:['-e','setTimeout(()=>console.log("FOLLOWUP_OK"),1000)'],cwd:project,timeout_ms:100}));
  assert.equal(pending.structuredContent.pending,true);
  assert.equal(pending.structuredContent.next.tool,'wait_jobs');
  const settled=ok(await tool('wait_jobs',{ids:[pending.structuredContent.jobId],timeout_ms:10000}));
  assert.match(settled.content.map(c=>c.text??'').join('\n'),/FOLLOWUP_OK/);
    const record=ok(await tool('agent_status',{}));assert.equal(record.structuredContent.persistentWorkflow,false);
  assert.ok(record.structuredContent.recentToolTimings.some(t=>t.tool==='run_command'));
  assert.equal(typeof record.structuredContent.scheduler.maxQueueWaitMs,'number');
  const rejected=await tool('edit_block',{file_path:path.join(project,files[0]),old_string:'value = 3',new_string:'value = 4',operationId:randomUUID()});assert.equal(rejected.isError,true);
  assert.equal(await fs.readFile(path.join(project,files[0]),'utf8'),'const value = 3;\n');
  console.log('FAST_MCP_BENCH '+JSON.stringify({catalog:names.length,nativeSourceChars:large.length,individualCalls:16,individualMs:Math.round(individualMs),batchCalls:1,batchMs:Math.round(batchMs),speedup:Number((individualMs/batchMs).toFixed(2)),liveOnly:true,persistentWorkflow:false}));
 }finally{
  const exited=child.exitCode!==null?Promise.resolve():once(child,'exit');child.kill('SIGTERM');await Promise.race([exited,sleep(2500)]);if(child.exitCode===null){child.kill('SIGKILL');await Promise.race([exited,sleep(1000)]);}
  relay.http.closeAllConnections();await relay.close();await fs.rm(dir,{recursive:true,force:true,maxRetries:8,retryDelay:100});
  if(previousProfile===undefined)delete process.env.BRC_MCP_TOOL_PROFILE;
  else process.env.BRC_MCP_TOOL_PROFILE=previousProfile;
 }
});
