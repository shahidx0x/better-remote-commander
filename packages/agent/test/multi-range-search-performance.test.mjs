import {test,after,mock} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {realpathSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {EventEmitter} from 'node:events';
const require=createRequire(import.meta.url);
const scratch=await fs.mkdtemp(path.join(realpathSync.native(os.tmpdir()),'brc-ranges-fast-'));
const root=path.join(scratch,'project');await fs.mkdir(root);
process.env.BRC_HOME=path.join(scratch,'home');
process.env.BRC_LOG_LEVEL='silent';process.env.BRC_LOG_FILE='0';process.env.BRC_ERROR_LOG='0';
const {configManager}=await import('../dist/core/config-manager.js');
await configManager.setValue('allowedDirectories',[root]);
const {callTool}=await import('../dist/dispatcher.js');
const {streamSourceRanges,sourceExtractionStatus}=await import('../dist/runtime/source-window.js');
const {buildLineReplacement}=await import('../dist/runtime/exact-edit.js');
const {sourceByteAdmission}=await import('../dist/runtime/memory-admission.js');
const {inferProjectAffinity,projectAffinityStatus,invalidateProjectAffinity}=await import('../dist/runtime/project-affinity.js');
const {readOnlyCoalescer}=await import('../dist/runtime/read-only-coalescer.js');
const {atomicWrite}=await import('../dist/runtime/file-safety.js');
const {withCallContext}=await import('../dist/context.js');
const {SearchManager,searchManager}=await import('../dist/core/search-manager.js');
const {codeGraph}=await import('../dist/runtime/code-graph.js');
const {projectIndex}=await import('../dist/runtime/project-index.js');
const {clearCodeCache}=await import('../dist/runtime/code-structure.js');
const sha=s=>createHash('sha256').update(s).digest('hex');
const ok=r=>{assert.notEqual(r.isError,true,JSON.stringify(r));return r.structuredContent;};
const ctx={id:'fixture',remote:false,client:null};
after(async()=>{mock.restoreAll();clearCodeCache();codeGraph.clear();projectIndex.close();await configManager.close();await fs.rm(scratch,{recursive:true,force:true,maxRetries:8,retryDelay:100});});

test('large overlapping out-of-order ranges share one full hash and preserve the global character budget',async()=>{
 const file=path.join(root,'large.ts'),source='x'.repeat(131071)+'😀\r\n'+('line\r\n'.repeat(1000000))+'tail';
 await fs.writeFile(file,source);
 const ranges=[{startLine:900000,endLine:900003},{startLine:1,endLine:2},{startLine:2,endLine:5},{startLine:1000002,endLine:1000005}];
 let remaining=1000;
 const lines=source.split('\n'),expected=ranges.map(r=>{const s=lines.slice(r.startLine-1,r.endLine).join('\n'),text=s.slice(0,remaining);remaining-=text.length;return {text,truncated:text.length<s.length};});
 const before=sourceExtractionStatus();
 const result=await streamSourceRanges(file,ranges,1000);
 assert.deepEqual(result.ranges,expected);assert.equal(result.sha256,sha(source));assert.equal(result.totalLines,lines.length);
 assert.equal(sourceExtractionStatus().reads-before.reads,1);
 const beforeTool=sourceExtractionStatus();
 const tool=ok(await callTool('read_code_ranges',{files:[{path:file,ranges:[ranges[0]]},{path:file,ranges:[ranges[1]]},{path:file,ranges:ranges.slice(2)}],maxChars:1000}));
 assert.equal(sourceExtractionStatus().reads-beforeTool.reads,1);
 assert.equal(tool.files.length,2);
 assert.deepEqual(tool.files.flatMap(f=>f.ranges).map(({text,truncated})=>({text,truncated})),expected.slice(0,2));
 console.log('BENCH multiple ranges: 3 requests share 1 full source pass; '+Buffer.byteLength(source)+' bytes, 128 KiB chunk, 1000-character output');
});
test('multi-range output matches split/slice for EOF, CRLF, BOM and cross-chunk overlaps',async()=>{
 const file=path.join(root,'small.ts');
 for(const source of ['','\n','\ufeffa\r\n😀\nlast','a\nb\n','\n\n\n','x'.repeat(140000)+'\nend\n','😀\n'.repeat(50000)]){
  await fs.writeFile(file,source);
  const ranges=[{startLine:3,endLine:5},{startLine:1,endLine:1},{startLine:2,endLine:3},{startLine:1,endLine:4},{startLine:999999,endLine:1000000}];
  for(const cap of [0,1,3,1000,128000]){
   let remaining=cap;const lines=source.split('\n'),expected=ranges.map(r=>{const s=lines.slice(r.startLine-1,r.endLine).join('\n'),text=s.slice(0,remaining);remaining-=text.length;return {text,truncated:text.length<s.length};});
   assert.deepEqual((await streamSourceRanges(file,ranges,cap)).ranges,expected);
  }
 }
 await fs.writeFile(file,Buffer.concat([Buffer.from('a\n'),Buffer.from([0xff])]));
 await assert.rejects(streamSourceRanges(file,[{startLine:1,endLine:1}],100),{code:'UNSUPPORTED_ENCODING'});
 assert.equal(sourceByteAdmission.status().estimatedBytes,0);
});
test('line editing allocates only requested boundary offsets and preserves old EOL/BOM semantics',async()=>{
 const file=path.join(root,'edit.ts'),source='\ufeffhead\r\n'+('line\r\n'.repeat(200000))+'tail';
 const edits=[{startLine:2,endLine:2,text:'new\nline'},{startLine:200002,endLine:200002,text:'end'}];
 const built=buildLineReplacement(source,edits);
 try{
  assert.equal(built.boundaries,3); // two boundaries for first edit, one for final line
  const expected='\ufeffhead\r\nnew\r\nline\r\n'+('line\r\n'.repeat(199999))+'end';
  assert.equal(sha(built.text),sha(expected));await fs.writeFile(file,source);
  const preview=ok(await callTool('edit_code_ranges',{path:file,expected_sha256:sha(source),edits,dryRun:true}));
  assert.equal(preview.afterSha256,sha(expected));assert.equal(sha(await fs.readFile(file)),sha(source));
  ok(await callTool('edit_code_ranges',{path:file,expected_sha256:sha(source),edits,dryRun:false}));
  assert.equal(sha(await fs.readFile(file)),sha(expected));
 }finally{built.release();}
 assert.throws(()=>buildLineReplacement('a\n',[{startLine:2,endLine:2,text:'b'}]),{code:'INVALID_RANGE'});
 assert.throws(()=>buildLineReplacement('x',[{startLine:1,endLine:1,text:'y'.repeat(1000)}],10),{code:'FILE_TOO_LARGE'});
 assert.equal(sourceByteAdmission.status().estimatedBytes,0);
});
test('affinity fallback does not alias markerless siblings; marker cache refreshes on creation and removal',async()=>{
 // Keep the full nine-level lookup inside the disposable test tree.
 const base=path.join(root,...Array.from({length:10},(_,i)=>'level'+i),'affinity'),a=path.join(base,'a'),b=path.join(base,'b');await fs.mkdir(a,{recursive:true});await fs.mkdir(b,{recursive:true});
 invalidateProjectAffinity();
 const norm=x=>process.platform==='win32'?x.toLowerCase():x;
 assert.equal(await inferProjectAffinity({path:a}),norm(a));
 assert.equal(await inferProjectAffinity({path:b}),norm(b));
 const before=projectAffinityStatus();
 await Promise.all(Array.from({length:10},()=>inferProjectAffinity({path:a})));
 const after=projectAffinityStatus();
 assert.equal(after.joined-before.joined,9);assert.equal(after.markerChecks-before.markerChecks,0);
 await fs.writeFile(path.join(base,'package.json'),'{}');
 invalidateProjectAffinity(path.join(base,'package.json'));
 assert.equal(await inferProjectAffinity({path:a}),norm(base));assert.equal(await inferProjectAffinity({path:b}),norm(base));
 await fs.unlink(path.join(base,'package.json'));
 invalidateProjectAffinity(path.join(base,'package.json'));
 assert.equal(await inferProjectAffinity({path:b}),norm(b));
});
test('scoped coalescing keeps disjoint reads reusable, invalidates overlap, and global mutations retain the barrier',async()=>{
 const a=path.join(root,'a.ts'),b=path.join(root,'b.ts');let release;
 const gate=new Promise(r=>{release=r;});let executions=0;
 const invoke=async()=>{executions++;await gate;return executions;};
 const run=f=>readOnlyCoalescer.run('read_code_file',{path:f},undefined,invoke,'fixture',f);
 const first=run(b);
 const end=readOnlyCoalescer.beginScopedMutation([a]);
 const same=run(b),one=run(a),two=run(a);
 release();
 try{
  const r=await Promise.all([first,same,one,two]);
  assert.equal(r[1].coalesced,true);assert.equal(r[2].coalesced,false);assert.equal(r[3].coalesced,false);assert.equal(executions,3);
 }finally{end();}
 readOnlyCoalescer.beginMutation();
 try{const r=await Promise.all([run(b),run(b)]);assert.ok(r.every(x=>!x.coalesced));}
 finally{readOnlyCoalescer.endMutation();}
 assert.equal(readOnlyCoalescer.status().activeExecutions,0);
 assert.equal(readOnlyCoalescer.status().scopedMutations,0);
 await fs.writeFile(a,'a');await fs.writeFile(b,'b');
 await assert.rejects(withCallContext({...ctx,atomicMutationPaths:[a]},()=>atomicWrite(b,'no',sha('b'))),{code:'PATH_CHANGED'});
 assert.equal(await fs.readFile(b,'utf8'),'b');
});
test('completion wait wakes on close and error, cleans listeners on cancellation, no polling',async()=>{
 const manager=new SearchManager(),id='fixture-search',process=new EventEmitter();
 const session={process,isComplete:false};
 manager.sessions.set(id,session);
 const first=manager.waitForCompletion(id,5000);
 assert.equal(manager.completionStatus().pending,1);
 session.isComplete=true;process.emit('close',0);await first;
 assert.equal(manager.completionStatus().pending,0);
 session.isComplete=false;
 const abort=new AbortController(),pending=withCallContext({...ctx,signal:abort.signal},()=>manager.waitForCompletion(id,5000));
 abort.abort(new Error('fixture cancelled'));await assert.rejects(pending,/fixture cancelled/);
 assert.equal(process.listenerCount('close'),0);assert.equal(process.listenerCount('error'),0);assert.equal(manager.completionStatus().pending,0);
 assert.equal(manager.completionStatus().pollingIntervals,0);
 const err=manager.waitForCompletion(id,5000);process.emit('error',new Error('fixture'));await err;
 assert.equal(manager.completionStatus().pending,0);
});
test('real search context and lexical references use event-driven completion and return source hashes',async()=>{
 const file=path.join(root,'search-fixture.ts'),source='export const uniqueFixtureNeedle = 1;\n// uniqueFixtureNeedle\n';
 await fs.writeFile(file,source);
 const out=ok(await callTool('read_code_context',{path:root,pattern:'uniqueFixtureNeedle',filePattern:'search-fixture.ts',contextLines:1}));
 assert.equal(out.files[0].sha256,sha(source));assert.match(out.files[0].snippets[0].text,/uniqueFixtureNeedle/);
 const refs=ok(await callTool('find_references',{path:root,symbol:'uniqueFixtureNeedle',filePattern:'search-fixture.ts'}));
 assert.ok(refs.matches.length>=2);assert.equal(searchManager.completionStatus().pending,0);
});
test('DOCX library stays unloaded until first document operation; lazy DOCX roundtrip works',async()=>{
 const cached=()=>Object.keys(require.cache).some(k=>/[\\/]pizzip[\\/]/.test(k));
 assert.equal(cached(),false);
 assert.equal(Object.keys(require.cache).some(k=>/[\\/]md-to-pdf[\\/]/.test(k)),false);
 const file=path.join(root,'doc.docx');
 const {DocxFileHandler}=await import('../dist/core/utils/files/docx.js');
 const handler=new DocxFileHandler();
 await handler.write(file,'<w:p><w:r><w:t>Fixture text</w:t></w:r></w:p>','rewrite');
 assert.ok(cached());
 const read=await handler.read(file);
 assert.match(JSON.stringify(read),/Fixture text/);
});
