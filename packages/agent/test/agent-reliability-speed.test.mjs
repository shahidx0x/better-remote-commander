import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {realpathSync} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
const scratch=await fs.mkdtemp(path.join(realpathSync.native(os.tmpdir()),'brc-agent-speed-'));
const root=path.join(scratch,'project');
await fs.mkdir(root);
process.env.BRC_HOME=path.join(scratch,'agent');
process.env.BRC_LOG_LEVEL='silent';
process.env.BRC_ERROR_LOG='0';
const {configManager}=await import('../dist/core/config-manager.js');
await configManager.setValue('allowedDirectories',[root]);
const {callTool}=await import('../dist/dispatcher.js');
const {codeGraph}=await import('../dist/runtime/code-graph.js');
const {projectIndex}=await import('../dist/runtime/project-index.js');
const {sha256}=await import('../dist/runtime/file-safety.js');
const {executeCodeMode}=await import('../dist/runtime/code-mode.js');
const {projectAdaptiveToolResult}=await import('../dist/runtime/adaptive-result-budget.js');
const {semanticSearch,semanticSearchStatus,invalidateSemanticProject}=await import('../dist/runtime/semantic-project-search.js');
const {failureReason}=await import('../dist/runtime/failure-log.js');
const hash=s=>sha256(Buffer.from(s));
const ok=r=>{assert.notEqual(r.isError,true,JSON.stringify(r));return r.structuredContent;};
const write=async(name,text)=>{const f=path.join(root,name);await fs.mkdir(path.dirname(f),{recursive:true});await fs.writeFile(f,text);return f;};
after(async()=>{codeGraph.clear();projectIndex.close();await configManager.close();await fs.rm(scratch,{recursive:true,force:true,maxRetries:8,retryDelay:100});});

test('edit mismatch returns exact bounded recovery source, then corrected edit succeeds without fuzzy writes',async()=>{
 const source='export function update(){\n  return "old";\n}\n';
 const file=await write('edit.ts',source);
 const patch=(old_string,new_string,expected_sha256=hash(source))=>callTool('edit_files',{files:[{path:file,expected_sha256,edits:[{old_string,new_string}]}]});
 const failed=await patch('    return "old";','    return "new";');
 assert.equal(failed.isError,true);assert.equal(failed.structuredContent.error.code,'EDIT_MISMATCH');
 assert.equal(failed.structuredContent.currentAnchor,'  return "old";');
 assert.equal(failed.structuredContent.currentSha256,hash(source));
 assert.ok(failed.structuredContent.candidateWindows.some(w=>w.text.includes('  return "old";')));
 assert.equal(await fs.readFile(file,'utf8'),source);
 ok(await patch(failed.structuredContent.currentAnchor,'  return "new";',failed.structuredContent.currentSha256));
 assert.equal(await fs.readFile(file,'utf8'),source.replace('"old"','"new"'));
 const changed=await fs.readFile(file,'utf8');
 const falseRetry=await patch('never existed','  return "new";',hash(changed));
 assert.equal(falseRetry.isError,true,'fresh hash with absent anchor must not be falsely reported as applied');
 const missingDelete=await patch('never existed','',hash(source));
 assert.equal(missingDelete.isError,true,'absent delete must not be guessed');
});

test('exact EOL normalization works in both directions and does not alter original LF style',async()=>{
 const s='const one = 1;\nconst two = 2;\n';
 const file=await write('eol.ts',s);
 const data=ok(await callTool('edit_files',{files:[{path:file,expected_sha256:hash(s),edits:[{old_string:s.replaceAll('\n','\r\n'),new_string:s.replace('= 2','= 9').replaceAll('\n','\r\n')}]}]}));
 assert.equal(data.files[0].changed,true);
 assert.equal(await fs.readFile(file,'utf8'),s.replace('= 2','= 9'));
});

test('parallel eligibility is discoverable and invalid plans do not execute tools',async()=>{
 const catalog=['read_file','write_file','start_search','run_parallel'].map(name=>({name,description:name,inputSchema:{type:'object'},annotations:{readOnlyHint:['read_file','start_search'].includes(name)}}));
 let invoked=0;
 const out=await executeCodeMode({source:'const read=await tools.describe("read_file");const write=await tools.describe("write_file");const safe=await tools.parallelSafe([{tool:"read_file",args:{path:"example"}}],{preflight:true});const denied=await tools.parallelSafe([{tool:"write_file",args:{}}],{preflight:true});const streaming=await tools.parallelSafe([{tool:"start_search",args:{wait:false}}],{preflight:true});return {read:read.parallelSafe,write:write.parallelSafe,safe,denied,streaming};',max_runtime_ms:10000,max_calls:8},catalog,async()=>{invoked++;throw Error('must not execute')});
 const r=ok(out).result;
 assert.equal(invoked,0);
 assert.equal(r.read.eligible,true);assert.equal(r.write.eligible,false);
 assert.equal(r.safe.eligible,true);assert.equal(r.safe.noCallsStarted,true);
 assert.equal(r.denied.eligible,false);assert.equal(r.denied.denied.tool,'write_file');
 assert.equal(r.streaming.denied.code,'PARALLEL_SAFE_TOOL_DENIED');
 const scriptError=await executeCodeMode({source:'const x=undefined;return x.missing;',max_runtime_ms:10000,max_calls:2},catalog,async()=>{throw Error('must not execute')});
 assert.equal(scriptError.isError,true);
 assert.equal(scriptError.structuredContent.scriptDiagnostic,'GUEST_MISSING_FIELD');
 assert.match(scriptError.structuredContent.recovery.suggestion,/resultUnavailable/);
 assert.match(failureReason('code_mode','CODE_MODE_SCRIPT_FAILED','GUEST_MISSING_FIELD'),/missing or truncated/);
});

test('complete small Code Mode read projections preserve all structured fields',()=>{
 const meta={path:'fixture',text:'exact',files:[{path:'fixture',text:'exact'}],customField:{value:1}};
 for(const tool of ['read_file','read_multiple_files','read_code_ranges']){
  const r=projectAdaptiveToolResult(tool,{content:[],structuredContent:meta},'exact',false);
  assert.deepEqual(r.structuredContent,meta);
 }
});

test('Docker engine unavailable has explicit nonzero failure classification and no automatic retry',async()=>{
 const message='failed to connect to the docker API at npipe:////./pipe/dockerDesktopLinuxEngine; The system cannot find the file specified.';
 const r=await callTool('run_command',{cwd:root,program:process.execPath,args:['-e','console.error('+JSON.stringify(message)+');process.exit(1)']});
 assert.equal(r.isError,true,JSON.stringify(r));
 assert.equal(r.structuredContent.exitCode,1);
 assert.equal(r.structuredContent.commandFailureKind,'DOCKER_DAEMON_UNAVAILABLE');
 assert.equal(r.structuredContent.recovery.automaticRetry,false);
 assert.match(failureReason('run_command','COMMAND_FAILED','DOCKER_DAEMON_UNAVAILABLE'),/Docker engine unavailable/);
});

test('warm inverted search retains useful source ranking and invalidates all roots after mutation',{timeout:60000},async()=>{
 const a=path.join(root,'index-a'),b=path.join(root,'index-b');
 await fs.mkdir(a);await fs.mkdir(b);
 for(let i=0;i<80;i++)await fs.writeFile(path.join(a,'module'+i+'.ts'),Array.from({length:64},(_,j)=>'export const item'+i+'_'+j+' = '+j+'; // common service').join('\n'));
 await fs.writeFile(path.join(a,'session.ts'),'export function validateAuthorizationToken(token: string){ return token.length > 8; }\n');
 const bf=path.join(b,'other.ts');
 await fs.writeFile(bf,'export const secondaryMarker = "before";\n');
 const start=performance.now();
 const first=await semanticSearch({path:a,query:'authorization token',refresh:true,limit:5});
 const cold=performance.now()-start;
 assert.equal(first.index.ranking,'inverted-idf');
 assert.ok(first.results.some(x=>x.path==='session.ts'));
 const before=await semanticSearchStatus();
 const t=performance.now();
 for(const query of ['authorization token','validate authorization','token','session','validate token']){
  const r=await semanticSearch({path:a,query,limit:5});
  assert.equal(r.index.ramHit,true);
  assert.equal(r.index.ranking,'inverted-idf');
  assert.ok(r.results.some(x=>x.path==='session.ts'));
 }
 const warm=(performance.now()-t)/5;
 const afterStatus=await semanticSearchStatus();
 assert.equal(afterStatus.hotIndex.diskLoads,before.hotIndex.diskLoads);
 assert.equal(afterStatus.hotIndex.hits-before.hotIndex.hits,5);
 assert.ok(afterStatus.hotIndex.retainedRecordBytes<=4*1024*1024);
 assert.ok(afterStatus.hotIndex.rankerEstimatedBytes<=3*1024*1024);
 console.log('BENCH semantic fixture: cold build/search '+cold.toFixed(1)+'ms; warm query mean '+warm.toFixed(1)+'ms; 5 warm queries, 0 disk index reloads');
 const second=await semanticSearch({path:b,query:'secondary marker',refresh:true});
 assert.ok(second.results[0].preview.includes('before'));
 await fs.writeFile(bf,'export const secondaryMarker = "after";\n');
 invalidateSemanticProject();
 await semanticSearch({path:a,query:'authorization token'});
 const rebuiltB=await semanticSearch({path:b,query:'secondary marker'});
 assert.equal(rebuiltB.index.rebuilt,true,'global invalidation must not clear after root A rebuild');
 assert.ok(rebuiltB.results[0].preview.includes('after'));
});
