import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {realpathSync} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createRequire} from 'node:module';

const scratch=await fs.mkdtemp(path.join(realpathSync.native(os.tmpdir()),'brc-context-reuse-'));
const root=path.join(scratch,'project');
await fs.mkdir(root);
process.env.BRC_HOME=path.join(scratch,'agent');
process.env.BRC_LOG_LEVEL='silent';
process.env.BRC_ERROR_LOG='0';
process.env.BRC_RESULT_TEXT_MODE='compact';
delete process.env.BRC_CODE_MODE_STEP_REPORT;
const {configManager}=await import('../dist/core/config-manager.js');
await configManager.setValue('allowedDirectories',[root]);
const {callTool}=await import('../dist/dispatcher.js');
const {codeGraph}=await import('../dist/runtime/code-graph.js');
const {projectIndex}=await import('../dist/runtime/project-index.js');
const {compactReadStepReport,taskTerms,taskMatch,withContextReceipt}=await import('../dist/runtime/context-reuse.js');
const {projectAdaptiveToolResult}=await import('../dist/runtime/adaptive-result-budget.js');
const requireRelay=createRequire(new URL('../../relay/package.json',import.meta.url));
let countTokens;
try { ({countTokens}=requireRelay('gpt-tokenizer')); } catch {}
const ok=r=>{assert.notEqual(r.isError,true,JSON.stringify(r));return r.structuredContent;};
const write=async(name,text)=>{const file=path.join(root,name);await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,text);return file;};
function measure(label,before,after){
 const a=JSON.stringify(before),b=JSON.stringify(after);
 const from=countTokens?countTokens(a):Buffer.byteLength(a),to=countTokens?countTokens(b):Buffer.byteLength(b);
 console.log('BENCH '+label+': '+from+' -> '+to+' '+(countTokens?'o200k_base tokens':'UTF-8 bytes')+' ('+((1-to/from)*100).toFixed(2)+'% less)');
 return {from,to};
}
after(async()=>{codeGraph.clear();projectIndex.close();await configManager.close();await fs.rm(scratch,{recursive:true,force:true,maxRetries:8,retryDelay:100});});

test('exact source receipt suppresses unchanged payload and detects same-size edits, range changes and revoked path access',async()=>{
 const original=Array.from({length:135},(_,i)=>'export function handler'+i+'(value: number) { return value + '+i+'; } // fixture').join('\n');
 const file=await write('source/large.ts',original),args={path:file,offset:0,length:200};
 const first=await callTool('read_code_file',args),a=ok(first);
 assert.equal(a.text,original);
 assert.match(a.receipt,/^[a-f0-9]{64}$/);
 const second=await callTool('read_code_file',{...args,ifNoneMatch:a.receipt}),b=ok(second);
 assert.equal(b.notModified,true);assert.equal(b.receipt,a.receipt);assert.equal(b.sha256,a.sha256);
 assert.equal(b.text,undefined);
 const tokens=measure('unchanged source page',first,second);
 assert.ok(tokens.to<tokens.from*.2);
 const other=ok(await callTool('read_code_file',{...args,offset:1,ifNoneMatch:a.receipt}));
 assert.notEqual(other.notModified,true);assert.notEqual(other.receipt,a.receipt);
 const stat=await fs.stat(file),edited=original.replace('return value + 0','return value + 9');
 assert.equal(edited.length,original.length);
 await fs.writeFile(file,edited);await fs.utimes(file,stat.atime,stat.mtime);
 const changed=ok(await callTool('read_code_file',{...args,ifNoneMatch:a.receipt}));
 assert.equal(changed.text,edited);assert.notEqual(changed.sha256,a.sha256);assert.notEqual(changed.receipt,a.receipt);
 const char=ok(await callTool('read_code_file',{path:file,charOffset:25,charLength:60}));
 const unchanged=ok(await callTool('read_code_file',{path:file,charOffset:25,charLength:60,ifNoneMatch:char.receipt}));
 assert.equal(unchanged.notModified,true);
 const next=ok(await callTool('read_code_file',{path:file,charOffset:85,charLength:60,ifNoneMatch:char.receipt}));
 assert.notEqual(next.notModified,true);assert.equal(next.text,edited.slice(85,145));
 await configManager.setValue('allowedDirectories',[path.join(root,'other')]);
 try{const denied=await callTool('read_code_file',{...args,ifNoneMatch:changed.receipt});assert.equal(denied.isError,true);}
 finally{await configManager.setValue('allowedDirectories',[root]);}
});

test('task words rank matching files before the graph limit and context receipts ignore volatile counters', {timeout:60000},async()=>{
 const base=path.join(root,'graph');
 for(let i=0;i<38;i++)await write('graph/aaa'+String(i).padStart(2,'0')+'.ts','export const unrelated'+i+' = '+i+';\n');
 const file=await write('graph/zzz-user-session-token.ts','export function validateUserSessionToken(token: string) { return token.length > 5; }\n');
 const query='please find user session token validation';
 const args={path:base,query,mode:'outline',maxFiles:100,maxChars:8000};
 const first=await callTool('context_pack',args),a=ok(first);
 assert.equal(a.graph.files[0][0],'zzz-user-session-token.ts');
 assert.ok(a.graph.declarations.some(d=>d[1].includes('validateUserSessionToken')));
 assert.ok(!JSON.stringify(a).includes('return token.length'));
 const repeat=await callTool('context_pack',{...args,ifNoneMatch:a.receipt}),b=ok(repeat);
 assert.equal(b.notModified,true,JSON.stringify(b).slice(0,1000));
 measure('unchanged graph context pack',first,repeat);
 const balanced={...args,mode:'balanced',maxChars:12000};
 const full=await callTool('context_pack',balanced),c=ok(full);
 assert.equal(c.files[0].file,'zzz-user-session-token.ts');
 assert.match(c.files[0].text,/return token.length > 5/);
 const warm=await callTool('context_pack',{...balanced,ifNoneMatch:c.receipt});
 assert.equal(ok(warm).notModified,true);
 measure('unchanged balanced context pack',full,warm);
 await fs.writeFile(file,'export function validateUserSessionToken(token: string) { return token.length > 9; }\n');
 const updated=ok(await callTool('context_pack',{...balanced,ifNoneMatch:c.receipt}));
 assert.notEqual(updated.notModified,true);
 assert.match(updated.files[0].text,/return token.length > 9/);
 assert.ok(taskMatch('validateUserSessionToken',taskTerms(query))>taskMatch('unrelated',taskTerms(query)));
 const stale={root:base,graph:{stale:true,cache:{durationMs:1}}};
 const receipt=withContextReceipt('context_pack',stale).receipt;
 assert.notEqual(withContextReceipt('context_pack',stale,receipt).notModified,true);
});

test('adaptive projection never exposes a receipt for source it truncated',()=>{
 const data={path:'file.ts',text:'x'.repeat(15000),sha256:'a'.repeat(64),receipt:'b'.repeat(64),mode:'characters',charOffset:0};
 const projected=projectAdaptiveToolResult('read_code_file',{content:[],structuredContent:data},'',true);
 assert.equal(projected.structuredContent.text.length,12000);
 assert.equal(projected.structuredContent.receipt,undefined);
 assert.equal(projected.structuredContent.nextCharOffset,12000);
 const reply={path:'file.ts',sha256:data.sha256,receipt:data.receipt,notModified:true,note:'Reuse previous page'};
 const p=projectAdaptiveToolResult('read_code_file',{content:[],structuredContent:reply},'NOT MODIFIED',false);
 assert.equal(p.structuredContent.notModified,true);
 assert.equal(p.structuredContent.receipt,data.receipt);
});

test('compact reports preserve failures, mutations, pending jobs, retries and exact original indexes',()=>{
 const simple=()=>({tool:'read_code_file',outcome:'ok',durationMs:2});
 const steps=[...Array.from({length:12},simple),{...simple(),attempts:2},{...simple(),outcome:'error',errorCode:'ENOENT'},{tool:'edit_block',outcome:'ok',durationMs:1},{tool:'get_job',outcome:'pending',jobId:'j',durationMs:1},{...simple(),outputTruncated:true}];
 const compact=compactReadStepReport(steps);
 assert.equal(compact.stepReport.omittedSuccessfulReads,11);
 assert.deepEqual(compact.steps.map(s=>s.index),[0,12,13,14,15,16]);
 assert.deepEqual(compactReadStepReport(steps,true).steps,steps);
 assert.equal(steps.length,17);
});

test('real Code Mode reuses receipts and compacts repeated reports and duplicate final payload; full mode is compatible',{timeout:60000},async()=>{
 const file=await write('mode/fixture.ts','export const value=42;\n');
 const source='let receipt;let same=0;for(let i=0;i<10;i++){const args={path:'+JSON.stringify(file)+',offset:0,length:10};if(receipt)args.ifNoneMatch=receipt;const r=await tools.call("read_code_file",args);if(r.isError)throw new Error(r.text);const p=r.structuredContent;if(p.notModified)same++;receipt=p.receipt;}return {same,payload:"result-data-".repeat(350)};';
 const args={source,max_calls:16,max_runtime_ms:40000};
 const compact=await callTool('code_mode',args),a=ok(compact);
 assert.equal(a.result.same,9);
 assert.equal(a.result.payload.length,4200);
 assert.equal(a.completedCalls,10);
 assert.equal(a.modelState.progress.calls,10);
 assert.ok(a.stepReport.omittedSuccessfulReads>0,JSON.stringify(a.steps));
 assert.ok(!compact.content[0].text.includes('result-data-'));
 assert.match(compact.content[0].text,/structuredContent.result/);
 const full=await callTool('code_mode',{...args,report:'full'}),b=ok(full);
 assert.deepEqual(b.result,a.result);
 assert.equal(b.steps.length,10);
 assert.match(full.content[0].text,/result-data-/);
 measure('Code Mode compact vs full workflow',full,compact);
});
