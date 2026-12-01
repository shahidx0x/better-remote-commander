// Same-machine local handler benchmark; only disposable synthetic files.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {realpathSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
const tmp=await fs.mkdtemp(path.join(realpathSync.native(os.tmpdir()),'brc-edit-bench-'));
const root=path.join(tmp,'project');await fs.mkdir(root);
const hash=s=>createHash('sha256').update(s).digest('hex');
const oldHome=os.homedir();
const dcDir=process.argv.slice(2).find(x=>!x.startsWith('--'));
process.env.BRC_HOME=path.join(tmp,'brc');
process.env.BRC_LOG_LEVEL='silent';
process.env.BRC_LOG_FILE='0';process.env.BRC_ERROR_LOG='0';
const hashed=process.argv.includes('--hash')||process.argv.includes('--durable');
process.env.BRC_NATIVE_ONLY=hashed?'0':'1';
process.env.BRC_REQUIRE_SOURCE_HASH=hashed?'1':'0';
process.env.BRC_SYNC_FILE_WRITES='0';
process.env.BRC_DURABLE_CODING=process.argv.includes('--durable')?'1':'0';
process.env.BRC_OPERATION_RECEIPTS=process.argv.includes('--durable')?'1':'0';
process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY='true';
process.env.USERPROFILE=tmp;process.env.HOME=tmp;
const {configManager}=await import('../packages/agent/dist/core/config-manager.js');
await configManager.setValue('allowedDirectories',[root]);
const {callTool}=await import('../packages/agent/dist/dispatcher.js');
const {projectIndex}=await import('../packages/agent/dist/runtime/project-index.js');
const {codeGraph}=await import('../packages/agent/dist/runtime/code-graph.js');
const {agentPerformanceStatus}=await import('../packages/agent/dist/runtime/agent-performance.js');
const {projectPreflightStatus}=await import('../packages/agent/dist/runtime/preflight-self-heal.js');
const {mutationChainStatus}=await import('../packages/agent/dist/runtime/mutation-chain.js');
const {handleEditBlock}=await import('../packages/agent/dist/core/tools/edit.js');
const stats=a=>({n:a.length,p50Ms:+a.slice().sort((a,b)=>a-b)[Math.floor(a.length/2)].toFixed(2),p95Ms:+a.slice().sort((a,b)=>a-b)[Math.floor(a.length*.95)].toFixed(2),totalMs:+a.reduce((s,n)=>s+n,0).toFixed(2)});
const lines=Array.from({length:1200},(_,i)=>'export const fixture'+i+' = '+i+';').join('\r\n')+'\r\n';
const f=path.join(root,'source.ts');await fs.writeFile(f,lines);await fs.writeFile(path.join(root,'package.json'),'{"packageManager":"npm@10.0.0"}');
const time=async(fn)=>{const t=performance.now();const r=await fn();assert.notEqual(r?.isError,true,JSON.stringify(r));return performance.now()-t};
try{
 const edits=[],core=[],reads=[],writes=[];
 let s=lines;
 for(let i=0;i<64;i++){const from='export const fixture'+i+' = '+i+';',to='export const fixture'+i+' = '+(i+2000)+';';
 edits.push(await time(()=>callTool('edit_block',{file_path:f,old_string:from,new_string:to,...(hashed?{expected_sha256:hash(s)}:{})})));s=s.replace(from,to);}
 assert.equal(await fs.readFile(f,'utf8'),s);
 for(let i=64;i<84;i++){const from='export const fixture'+i+' = '+i+';',to='export const fixture'+i+' = '+(i+2000)+';';core.push(await time(()=>handleEditBlock({file_path:f,old_string:from,new_string:to})));s=s.replace(from,to);}
 assert.equal(await fs.readFile(f,'utf8'),s);
 for(let i=0;i<30;i++)reads.push(await time(()=>callTool(hashed?'read_code_file':'read_file',{path:f,offset:400,length:100})));
 for(let i=0;i<30;i++)writes.push(await time(()=>callTool('write_file',{path:path.join(root,'write-bench.ts'),mode:'rewrite',content:lines.slice(0,20000)})));
 const chain=await mutationChainStatus(root);
 console.log(JSON.stringify({brcDispatcherEditFirst16:stats(edits.slice(0,16)),brcDispatcherEditLast16:stats(edits.slice(-16)),brcCoreEdit:stats(core),brcRead:stats(reads),brcWrite:stats(writes),hashMode:hashed,preflight:projectPreflightStatus(),chainRecords:chain.store.records,chainTelemetry:chain.telemetry??null,phases:agentPerformanceStatus().phases},null,2));
 const batch=[];
 for(let i=104;i<168;i++){const from='export const fixture'+i+' = '+i+';',to='export const fixture'+i+' = '+(i+2000)+';';batch.push({old_string:from,new_string:to});}
 const batched=await time(()=>callTool('edit_block',{file_path:f,edits:batch,...(hashed?{expected_sha256:hash(s)}:{})}));
 for(const item of batch)s=s.replace(item.old_string,item.new_string);
 assert.equal(await fs.readFile(f,'utf8'),s);
 console.log(JSON.stringify({singleEdits64:stats(edits),groupedEdits64:{n:64,calls:1,totalMs:+batched.toFixed(2)}},null,2));
 if(dcDir){
  assert.notEqual(os.homedir(),oldHome,'Desktop Commander home must be disposable');
  const dc=async p=>import(pathToFileURL(path.join(dcDir,p)).href);
  const {configManager:cfg}=await dc('config-manager.js');await cfg.setValue('allowedDirectories',[root]);await cfg.setValue('telemetryEnabled',false);
  const {handleEditBlock:edit}=await dc('tools/edit.js');
  const {readFile,writeFile}=await dc('tools/filesystem.js');
  const de=[],dr=[],dw=[];
  for(let i=84;i<104;i++){const from='export const fixture'+i+' = '+i+';',to='export const fixture'+i+' = '+(i+2000)+';';de.push(await time(()=>edit({file_path:f,old_string:from,new_string:to})));s=s.replace(from,to);}
  assert.equal(await fs.readFile(f,'utf8'),s);
  for(let i=0;i<30;i++)dr.push(await time(()=>readFile(f,{offset:400,length:100})));
  for(let i=0;i<30;i++)dw.push(await time(()=>writeFile(path.join(root,'dc-write.ts'),lines.slice(0,20000),'rewrite')));
  console.log(JSON.stringify({desktopCommanderHandlerEdit:stats(de),desktopCommanderHandlerRead:stats(dr),desktopCommanderHandlerWrite:stats(dw)},null,2));
 }
}finally{codeGraph.clear();projectIndex.close();await configManager.close();await fs.rm(tmp,{recursive:true,force:true,maxRetries:8,retryDelay:100});}
process.exit(0);

