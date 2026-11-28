import {test,after,mock} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {realpathSync} from 'node:fs';
import {createHash} from 'node:crypto';
const scratch=await fs.mkdtemp(path.join(realpathSync.native(os.tmpdir()),'brc-window-fast-'));
const root=path.join(scratch,'project');await fs.mkdir(root);
process.env.BRC_HOME=path.join(scratch,'home');
process.env.BRC_LOG_LEVEL='silent';process.env.BRC_LOG_FILE='0';process.env.BRC_ERROR_LOG='0';
const {configManager}=await import('../dist/core/config-manager.js');
await configManager.setValue('allowedDirectories',[root]);
const {callTool}=await import('../dist/dispatcher.js');
const {snapshot}=await import('../dist/tools/coding-tools.js');
const {SourceWindowCollector,streamSourceWindow,sourceExtractionStatus}=await import('../dist/runtime/source-window.js');
const {countExact,buildExactReplacement,exactEditStatus}=await import('../dist/runtime/exact-edit.js');
const {decodeCode}=await import('../dist/runtime/file-safety.js');
const {parseCode,codeCacheStatus,pruneCodeCache,clearCodeCache}=await import('../dist/runtime/code-structure.js');
const {commandCpuAdmission}=await import('../dist/runtime/resource-admission.js');
const {sourceByteAdmission,storageByteAdmission,recoveryByteAdmission}=await import('../dist/runtime/memory-admission.js');
const {BoundedLocalStore,jobSpillStore}=await import('../dist/runtime/bounded-local-store.js');
const {systemPressureStatus,pressureWorkStarted,pressureWorkFinished}=await import('../dist/runtime/system-pressure.js');
const {observeManagedChild}=await import('../dist/runtime/process-termination.js');
const {compactDuplicatedToolText,resultDeduplicationStatus,sameJsonIgnoringWhitespace}=await import('../dist/runtime/result-presentation.js');
const {withCallContext}=await import('../dist/context.js');
const {codeGraph}=await import('../dist/runtime/code-graph.js');
const {projectIndex}=await import('../dist/runtime/project-index.js');
const {EventEmitter}=await import('node:events');
const sha=s=>createHash('sha256').update(s).digest('hex');
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const eventually=async(fn,ms=5000)=>{const end=Date.now()+ms;while(Date.now()<end){if(fn())return;await delay(10);}throw Error('fixture deadline');};
const ok=r=>{assert.notEqual(r.isError,true,JSON.stringify(r));return r.structuredContent;};
after(async()=>{mock.restoreAll();clearCodeCache();codeGraph.clear();projectIndex.close();await configManager.close();await fs.rm(scratch,{recursive:true,force:true,maxRetries:8,retryDelay:100});});

function legacy(content,w){
 if(w.charOffset!==undefined){
  const text=content.slice(w.charOffset,w.charOffset+Math.min(w.charLength,w.maxChars??w.charLength));
  return {text,totalChars:content.length,charLength:text.length,truncated:w.charOffset+text.length<content.length};
 }
 const lines=content.split('\n'),selected=lines.slice(w.offset,w.offset+w.length).join('\n'),text=selected.slice(0,w.maxChars??12000);
 let startCharOffset=0;
 for(let i=0;i<Math.min(w.offset,lines.length);i++)startCharOffset+=lines[i].length+1;
 return {text,totalChars:content.length,totalLines:lines.length,startCharOffset,length:Math.min(w.length,Math.max(0,lines.length-w.offset)),
  truncated:selected.length>text.length||w.offset+w.length<lines.length,moreLines:w.offset+w.length<lines.length,
  ...(selected.length>text.length?{nextCharOffset:startCharOffset+text.length,characterTruncated:true}:{})};
}
function parity(actual,expected){for(const [k,v]of Object.entries(expected))assert.equal(actual[k],v,k);if(!('characterTruncated'in expected))assert.equal(actual.characterTruncated,undefined);}
test('bounded extractor preserves legacy UTF-16 pagination for empty, CRLF, BOM, Unicode, long lines and EOF',()=>{
 const inputs=['','\n','\ufeffone\r\n🙂 two\nlast','a\nb\n','\n\n\n','a'.repeat(300)+'\nlast','😀\r\n\n👋','x\r\n'.repeat(20)];
 for(const content of inputs){
  for(const offset of [0,1,2,7,99])for(const length of [1,2,5,200])for(const maxChars of [1,7,1000]){
   const w={offset,length,maxChars,charLength:12000},collector=new SourceWindowCollector(w);
   for(let i=0;i<content.length;i+=3)collector.push(content.slice(i,i+3));
   parity(collector.finish('fixture',sha(content),Buffer.byteLength(content)),legacy(content,w));
  }
  for(const charOffset of [0,1,4,99,999])for(const charLength of [1,2,5,1000]){
   const w={offset:0,length:200,charOffset,charLength},collector=new SourceWindowCollector(w);
   for(let i=0;i<content.length;i+=3)collector.push(content.slice(i,i+3));
   parity(collector.finish('fixture',sha(content),Buffer.byteLength(content)),legacy(content,w));
  }
 }
});
test('large actual source read keeps full hash and only requested page, with UTF-8 chunk boundary',async()=>{
 const f=path.join(root,'large.ts');
 const content='x'.repeat(128*1024-1)+'🙂\r\n'+('line\r\n'.repeat(1200000))+'tail';
 const bytes=Buffer.from(content);assert.ok(bytes.length<8*1024*1024);
 await fs.writeFile(f,bytes);
 const w={offset:1000000,length:20,charLength:12000,maxChars:1000};
 const oldStart=performance.now(),expected=legacy(decodeCode(bytes),w),oldMs=performance.now()-oldStart;
 const base=sourceExtractionStatus(),start=performance.now();
 const actual=await snapshot(f,w.offset,w.length,undefined,w.charLength,w.maxChars);
 const elapsed=performance.now()-start,end=sourceExtractionStatus();
 parity(actual,expected);assert.equal(actual.sha256,sha(bytes));assert.equal(actual.sizeBytes,bytes.length);
 assert.equal(end.bytesRead-base.bytesRead,bytes.length);assert.equal(end.largestBuffer,128*1024);
 assert.ok(end.largestRetainedChars<=1000);
 const read=ok(await callTool('read_code_file',{path:f,offset:w.offset,length:w.length,maxChars:w.maxChars}));
 parity(read,expected);assert.equal(read.sha256,actual.sha256);
 const receipt=ok(await callTool('read_code_file',{path:f,offset:w.offset,length:w.length,maxChars:w.maxChars,ifNoneMatch:read.receipt}));
 assert.equal(receipt.notModified,true);
 const chars=await snapshot(f,0,200,128*1024-1,10,1000);
 parity(chars,legacy(content,{offset:0,length:200,charOffset:128*1024-1,charLength:10,maxChars:1000}));
 console.log('BENCH source: '+bytes.length+' bytes, '+expected.totalLines+' lines, 131072-byte read buffer, '+actual.text.length+' retained page chars. In-memory decode/split fixture '+oldMs.toFixed(1)+'ms; streaming read+hash+validation '+elapsed.toFixed(1)+'ms (different scope, not a speed ratio).');
});
test('streaming refuses invalid UTF-8 outside selected page, concurrent growth, revocation and cancellation',async()=>{
 const f=path.join(root,'bad.ts');
 await fs.writeFile(f,Buffer.concat([Buffer.from('safe\n'+'x'.repeat(200000)),Buffer.from([0xf0,0x9f])]));
 await assert.rejects(snapshot(f,0,1),{code:'UNSUPPORTED_ENCODING'});
 await fs.writeFile(f,Buffer.concat([Buffer.from('safe\n'+'x'.repeat(200000)),Buffer.from([0])]));
 await assert.rejects(snapshot(f,0,1),{code:'UNSUPPORTED_ENCODING'});
 await fs.writeFile(f,'x'.repeat(300000));
 const open=fs.open;let changed=false;
 const stub=mock.method(fs,'open',async(...args)=>{
  const h=await open(...args);
  if(String(args[0]).toLowerCase()===f.toLowerCase()&&args[1]==='r'){
   const read=h.read.bind(h);h.read=async(...r)=>{const result=await read(...r);if(!changed){changed=true;await fs.appendFile(f,'!');}return result;};
  }
  return h;
 });
 try{await assert.rejects(snapshot(f,0,1),{code:'FILE_CHANGED'});}finally{stub.mock.restore();}
 const c=new AbortController(),cancel=mock.method(fs,'open',async(...args)=>{
  const h=await open(...args);if(String(args[0]).toLowerCase()===f.toLowerCase()&&args[1]==='r'){
   const read=h.read.bind(h);h.read=async(...r)=>{const result=await read(...r);c.abort(new Error('fixture cancel'));return result;};}return h;
 });
 try{await assert.rejects(withCallContext({id:'fixture-cancel',remote:false,client:null,signal:c.signal},()=>snapshot(f,0,1)),/fixture cancel/);}finally{cancel.mock.restore();}
 assert.equal(sourceByteAdmission.status().estimatedBytes,0);
});
test('exact match counts do not allocate per match beyond expected count; replacement byte limit precedes materialization',()=>{
 const source='a'.repeat(2000000),before=exactEditStatus();
 const found=countExact(source,'a',1);
 assert.equal(found.count,2000000);assert.equal(found.positions.length,1);
 const inputs=[['a😀b😀','😀','🙂'],['aaaa','aa','x'],['ab\r\nab','ab','a'],['😀😀','\ud83d',''],['\ud83dx\ude00','x',''],['a','a','']];
 for(const [text,old,next]of inputs){
  const matches=countExact(text,old,100),out=buildExactReplacement(text,old,next,matches.positions);
  try{assert.equal(out.text,text.split(old).join(next));assert.equal(out.bytes,Buffer.byteLength(out.text));}
  finally{out.release();}
 }
 const n=countExact('x'.repeat(10000),'x',10000),prior=exactEditStatus();
 assert.throws(()=>buildExactReplacement('x'.repeat(10000),'x','b'.repeat(1000),n.positions),{code:'FILE_TOO_LARGE'});
 assert.equal(exactEditStatus().materialized,prior.materialized);assert.equal(exactEditStatus().oversizeRejected,prior.oversizeRejected+1);
 assert.equal(sourceByteAdmission.status().estimatedBytes,0);
 console.log('BENCH 2,000,000 exact occurrences: 1 retained match position for expected count 1; no full split array.');
});
test('native edit preflight and commit preserve exact matches, UTF-8 size and reservation lifetime',async()=>{
 const f=path.join(root,'edit.ts'),original='const a = "🙂";\r\nconst b = "🙂";\r\n';
 await fs.writeFile(f,original);
 const args={files:[{path:f,expected_sha256:sha(original),edits:[{old_string:'🙂',new_string:'🚀',expected_replacements:2}]}]};
 const preview=ok(await callTool('edit_files',{...args,dryRun:true}));assert.equal(preview.files[0].changed,true);
 assert.equal(await fs.readFile(f,'utf8'),original);
 const commit=ok(await callTool('edit_files',args));assert.equal(commit.files[0].changed,true);
 const after=original.replaceAll('🙂','🚀');assert.equal(await fs.readFile(f,'utf8'),after);
 const repeated=ok(await callTool('edit_files',args));assert.equal(repeated.files[0].alreadyApplied,true);
 const mismatch=await callTool('edit_files',{files:[{path:f,expected_sha256:sha(after),edits:[{old_string:'🚀',new_string:'x',expected_replacements:1}]}]});
 assert.equal(mismatch.isError,true);assert.equal(mismatch.structuredContent.actualReplacements,2);assert.equal(await fs.readFile(f,'utf8'),after);
 assert.equal(sourceByteAdmission.status().estimatedBytes,0);
});
test('identical authorized parser snapshots share actual parsing; cached byte size measured once',async()=>{
 clearCodeCache();
 const f=path.join(root,'shared.ts');await fs.writeFile(f,'export function fixture(){return 1;}\n');
 const release=await commandCpuAdmission.acquire(),base=codeCacheStatus();
 let one,two;const c=new AbortController();
 const ctx={remote:false,client:null};
 try{
  one=withCallContext({...ctx,id:'parser-first',signal:c.signal},()=>parseCode(f));
  await eventually(()=>commandCpuAdmission.status().queued>0);
  two=withCallContext({...ctx,id:'parser-second'},()=>parseCode(f));
  // Both have independently read and hashed the file, but only one parser
  // execution may wait for the held CPU permit.
  await eventually(()=>codeCacheStatus().misses-base.misses>=2);
  await delay(30);
  c.abort(new Error('first subscriber cancelled'));
  await assert.rejects(one,/first subscriber cancelled/);
  release();
  const p=await two;assert.ok(p.symbols.some(s=>s.name==='fixture'));
 }finally{release();await Promise.allSettled([one,two]);}
 const end=codeCacheStatus();
 assert.equal(end.actualParses-base.actualParses,1);assert.equal(end.sharedParses-base.sharedParses,1);
 assert.equal(end.sizeMeasurements-base.sizeMeasurements,1);
 const p=await parseCode(f);assert.equal(p.sha256,sha(await fs.readFile(f)));
 const measured=codeCacheStatus().sizeMeasurements;
 assert.ok(pruneCodeCache(Date.now()+360000)>0);assert.equal(codeCacheStatus().sizeMeasurements,measured);assert.equal(codeCacheStatus().bytes,0);
 assert.equal(sourceByteAdmission.status().estimatedBytes,0);
 console.log('BENCH concurrent same-snapshot parser calls: 2 -> 1 actual parse; eviction reuses measured size.');
});
test('pretty JSON duplicate is proven without decoding; malformed or independent JSON never compacted',()=>{
 const data={n:12,description:'space "quote" \\\\ newline\n'+('example '.repeat(400))};
 const original=JSON.stringify(data,null,2),before=resultDeduplicationStatus();
 const out=compactDuplicatedToolText({content:[{type:'text',text:original}],structuredContent:data});
 assert.ok(out.content[0].text.length<original.length);assert.deepEqual(out.structuredContent,data);
 const after=resultDeduplicationStatus();
 assert.equal(after.whitespaceMatches-before.whitespaceMatches,1);assert.equal(after.parseFallbacks-before.parseFallbacks,0);
 const malformed=original.replace('"n": 12','"n": 1 2');
 assert.equal(sameJsonIgnoringWhitespace(malformed,JSON.stringify(data)),false);
 const independent=compactDuplicatedToolText({content:[{type:'text',text:malformed}],structuredContent:data});
 assert.equal(independent.content[0].text,malformed);
 assert.equal(sameJsonIgnoringWhitespace(JSON.stringify({...data,description:data.description+' '}),JSON.stringify(data)),false);
});
test('storage encoder admits before toJSON and releases reservation on rejected serialization',async()=>{
 const s=new BoundedLocalStore('encoder-fixture',1024*1024,128*1024);
 const hold=recoveryByteAdmission.reserve(recoveryByteAdmission.status().effectiveMaxBytes);
 let encodes=0;
 try{await assert.rejects(s.put('row','blocked',{toJSON(){encodes++;return {v:1};}}),{code:'RESOURCE_MEMORY_BUSY'});assert.equal(encodes,0);}
 finally{hold();}
 await s.put('row','ok',{toJSON(){encodes++;return {v:1};}});
 assert.equal(encodes,1);
 await assert.rejects(s.put('row','bad',{toJSON(){throw Error('fixture encode fail');}}),/fixture encode fail/);
 assert.equal(recoveryByteAdmission.status().estimatedBytes,0);
 const bulk=storageByteAdmission.reserve(storageByteAdmission.status().effectiveMaxBytes);
 try{await assert.rejects(jobSpillStore.put('spill','jfixture123.0',Buffer.from('x')),{code:'RESOURCE_MEMORY_BUSY'});}
 finally{bulk();}
 assert.equal(storageByteAdmission.status().estimatedBytes,0);
});
test('pressure activity accounts for active tools and managed children idempotently',()=>{
 const base=systemPressureStatus().sampling.activeWork;
 pressureWorkStarted();assert.equal(systemPressureStatus().sampling.activeWork,base+1);
 const child=new EventEmitter();child.pid=12345;
 observeManagedChild(child);observeManagedChild(child);
 assert.equal(systemPressureStatus().sampling.activeWork,base+2);
 child.emit('close',0);child.emit('close',0);
 assert.equal(systemPressureStatus().sampling.activeWork,base+1);
 pressureWorkFinished();assert.equal(systemPressureStatus().sampling.activeWork,base);
});
