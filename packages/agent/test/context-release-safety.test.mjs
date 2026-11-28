import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {realpathSync} from 'node:fs';
const scratch=await fs.mkdtemp(path.join(realpathSync.native(os.tmpdir()),'brc-release-safety-'));
const root=path.join(scratch,'project'),other=path.join(scratch,'other');await fs.mkdir(root);await fs.mkdir(other);
process.env.BRC_HOME=path.join(scratch,'home');process.env.BRC_LOG_LEVEL='silent';process.env.BRC_LOG_FILE='0';process.env.BRC_ERROR_LOG='0';
const {configManager}=await import('../dist/core/config-manager.js');
await configManager.setValue('allowedDirectories',[root]);
const {governResultJson,contextGovernorStatus}=await import('../dist/runtime/context-governor.js');
const {retainContextPreview,clearContextPreviews}=await import('../dist/runtime/context-preview.js');
const {putResultHandle,readResultHandle,dropResultHandle}=await import('../dist/runtime/roundtrip-accelerator.js');
const {withCallContext}=await import('../dist/context.js');
const {executeCodeMode,CodeModeArgsSchema}=await import('../dist/runtime/code-mode.js');
const {projectAdaptiveToolResult,compactStructured}=await import('../dist/runtime/adaptive-result-budget.js');
const {codeGraph}=await import('../dist/runtime/code-graph.js');
const {projectIndex}=await import('../dist/runtime/project-index.js');
const {clearCodeCache}=await import('../dist/runtime/code-structure.js');
const project=(tool,result)=>JSON.parse(governResultJson(tool,{},result));
const context=(connection,stamp=configManager.resultAccessStamp())=>({id:'fixture',remote:true,client:{name:'fixture'},resultConnection:connection,resultAccessStamp:stamp});
const run=(source)=>executeCodeMode(CodeModeArgsSchema.parse({source}),[],async()=>{throw Error('unexpected nested tool');});
const blocked={code:'RESULT_HANDLE_NOT_FOUND'};
after(async()=>{clearContextPreviews();clearCodeCache();codeGraph.clear();projectIndex.close();await configManager.close();await fs.rm(scratch,{recursive:true,force:true,maxRetries:8,retryDelay:100});});
test('native text pages and batch continuations are never shortened independently at wire boundary',()=>{
 const body='line \u{1f680} with escapes \\\\ "\n'.repeat(900);
 const page={content:[{type:'text',text:body}],structuredContent:{read:{path:'fixture',offset:50,returnedLines:900,next:{tool:'read_file',args:{path:'fixture',offset:950}}}}};
 const batch={content:[{type:'text',text:body}],structuredContent:{batch:{continuations:[{path:'fixture',next:{tool:'read_file',args:{offset:950}}}]}}};
 const before=contextGovernorStatus().pageSafetyOverrides;
 assert.deepEqual(project('read_file',page),page);assert.deepEqual(project('read_multiple_files',batch),batch);
 assert.equal(contextGovernorStatus().pageSafetyOverrides-before,2);
});
test('Code Mode blocks unsafe page advancement when truncation removes original content',()=>{
 const text='x'.repeat(50000),r={content:[{type:'text',text}],structuredContent:{read:{returnedLines:100,next:{tool:'read_file',args:{offset:100}}}}};
 const p=projectAdaptiveToolResult('read_file',r,text,false);
 assert.equal(p.structuredContent.pageContinuationBlocked,true);assert.equal(p.structuredContent.read.next,null);assert.equal(p.structuredContent.read.returnedLines,0);
 const source='a'.repeat(11999)+'\u{1f680}'+ 'b'.repeat(1000);
 const s=compactStructured({text:source,sha256:'a'.repeat(64),mode:'characters',charOffset:80,charLength:source.length,path:'fixture',nextCharOffset:80+source.length},'read_code_file');
 assert.equal(s.text,source.slice(0,11999));assert.equal(s.nextCharOffset,12079);assert.equal(s.charLength,11999);
});
test('overflow pages reconstruct exactly and never split a surrogate pair at a generated cursor',async()=>{
 const data={text:'a'.repeat(197)+'\u{1f680}'.repeat(1500)+'\n\\\\ "'};
 const h=retainContextPreview(data,'unicode',Buffer.byteLength(JSON.stringify(data)));assert.ok(h);
 let offset=0,joined='',more=true;
 while(more){const page=await readResultHandle({id:h.id,offset,length:207});assert.ok(page.nextOffset>offset);assert.ok(!/[\uD800-\uDBFF]$/.test(page.text));joined+=page.text;offset=page.nextOffset;more=page.hasMore;}
 assert.deepEqual(JSON.parse(joined),data);
});
test('remote result handles are scoped to originating connection, and policy revocation invalidates both storage types',async()=>{
 const initial=context('connection-A');
 const {volatile,persisted}=await withCallContext(initial,async()=>({volatile:retainContextPreview({text:'private fixture'},'source',32),persisted:await putResultHandle({text:'private fixture'},'source')}));
 assert.ok(volatile);assert.match((await withCallContext(initial,()=>readResultHandle({id:volatile.id}))).text,/private fixture/);
 const foreign=context('connection-B');
 for(const id of [volatile.id,persisted.id]){
  await assert.rejects(withCallContext(foreign,()=>readResultHandle({id})),blocked);
  assert.equal((await withCallContext(foreign,()=>dropResultHandle(id))).removed,false);
 }
 await configManager.setValue('allowedDirectories',[other]);
 for(const id of [volatile.id,persisted.id])await assert.rejects(withCallContext(context('connection-A'),()=>readResultHandle({id})),blocked);
 await configManager.setValue('allowedDirectories',[root]);
 for(const id of [volatile.id,persisted.id])await assert.rejects(withCallContext(context('connection-A'),()=>readResultHandle({id})),blocked);
 assert.equal(withCallContext(initial,()=>retainContextPreview({text:'old operation'},'source',32)),null);
});
test('external saved-policy edit is detected before watcher delivery and old handles remain invalid after restore',async()=>{
 const {CONFIG_FILE}=await import('../dist/core/config.js');
 const h=await putResultHandle({text:'policy fixture'},'source');
 const original=await fs.readFile(CONFIG_FILE,'utf8');const changed=JSON.parse(original);changed.allowedDirectories=[other];
 try{
  await fs.writeFile(CONFIG_FILE,JSON.stringify(changed),'utf8');
  await assert.rejects(readResultHandle({id:h.id}),blocked);
 }finally{await fs.writeFile(CONFIG_FILE,original,'utf8');await configManager.setValue('allowedDirectories',[root]);}
 await assert.rejects(readResultHandle({id:h.id}),blocked);
});
test('script syntax failure is classified before execution, runtime diagnostics identify the inline phase',async()=>{
 const compile=await run('const x = ;\nreturn 1;');
 assert.equal(compile.isError,true);assert.equal(compile.structuredContent.scriptDiagnostic,'GUEST_SYNTAX');assert.equal(compile.structuredContent.scriptPhase,'compile');assert.equal(compile.structuredContent.noCallsStarted,true);
 const runtime=await run('const value = 1;\nthrow new Error("fixture runtime");');
 assert.equal(runtime.isError,true);assert.equal(runtime.structuredContent.scriptPhase,'runtime');assert.match(JSON.stringify(runtime),/fixture runtime/);
 if(runtime.structuredContent.scriptLocation)assert.equal(runtime.structuredContent.scriptLocation.line,2);
 assert.equal(runtime.structuredContent.noCallsStarted,undefined);
});
