import {test,after,mock} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {realpathSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {WebSocketServer} from 'ws';
import {BRC_PROTOCOL_VERSION} from 'brc-shared';
const scratch=await fs.mkdtemp(path.join(realpathSync.native(os.tmpdir()),'brc-resource-budget-'));
const root=path.join(scratch,'project');await fs.mkdir(root);
process.env.BRC_HOME=path.join(scratch,'home');
process.env.BRC_LOG_LEVEL='silent';process.env.BRC_LOG_FILE='0';process.env.BRC_ERROR_LOG='0';
const {configManager}=await import('../dist/core/config-manager.js');
await configManager.setValue('allowedDirectories',[root]);
const {ByteAdmission,inputByteAdmission,controlByteAdmission,sourceByteAdmission,hashByteAdmission,recoveryHashByteAdmission,storageByteAdmission,recoveryByteAdmission,withSourceBufferScope,byteAdmissionStatus}=await import('../dist/runtime/memory-admission.js');
const {hashFileBounded,readBounded,streamingHashStatus}=await import('../dist/runtime/file-safety.js');
const {BoundedLocalStore,jobSpillStore,callOutcomeStore}=await import('../dist/runtime/bounded-local-store.js');
const {CommandCpuAdmission}=await import('../dist/runtime/resource-admission.js');
const {OperationScheduler,schedulerAdmissionStatus}=await import('../dist/runtime/operations.js');
const {withCallContext}=await import('../dist/context.js');
const {callTool}=await import('../dist/dispatcher.js');
const {codeGraph}=await import('../dist/runtime/code-graph.js');
const {projectIndex}=await import('../dist/runtime/project-index.js');
const {WsClient}=await import('../dist/transport/ws-client.js');
const {resourceDiagnostics}=await import('../dist/runtime/resource-diagnostics.js');
const MiB=1024*1024,delay=ms=>new Promise(r=>setTimeout(r,ms));
const ok=r=>{assert.notEqual(r.isError,true,JSON.stringify(r));return r.structuredContent;};
const eventually=async(fn,ms=5000)=>{const end=Date.now()+ms;while(Date.now()<end){const r=fn();if(r)return r;await delay(10);}throw Error('Fixture wait expired');};
after(async()=>{mock.restoreAll();codeGraph.clear();projectIndex.close();await configManager.close();await fs.rm(scratch,{recursive:true,force:true,maxRetries:8,retryDelay:100});});

test('weighted byte admission enforces bytes and entry bounds, idempotent release and shrink without evicting active work',()=>{
 let cap=1024;
 const lane=new ByteAdmission('fixture',1024,2,()=>cap);
 const one=lane.reserve(600),two=lane.reserve(400);
 assert.throws(()=>lane.reserve(1),{code:'RESOURCE_MEMORY_BUSY'});
 assert.equal(lane.status().estimatedBytes,1000);
 cap=500;one();one();
 assert.equal(lane.status().estimatedBytes,400);
 assert.throws(()=>lane.reserve(101),{code:'RESOURCE_MEMORY_BUSY'});
 two();const three=lane.reserve(500);three();
 assert.equal(lane.status().active,0);assert.equal(lane.status().estimatedBytes,0);assert.equal(lane.status().peakEstimatedBytes,1000);
});

test('streaming SHA-256 verifies 32 MiB in 128 KiB chunks without full-file reads',async()=>{
 const f=path.join(root,'large.bin'),data=Buffer.alloc(32*MiB,65),expected=createHash('sha256').update(data).digest('hex');
 await fs.writeFile(f,data);
 const base=streamingHashStatus(),start=performance.now();
 const readFile=fs.readFile;
 const stub=mock.method(fs,'readFile',async(...args)=>{if(String(args[0]).toLowerCase()===f.toLowerCase())throw Error('unexpected full-file read');return readFile(...args);});
 try{assert.equal(await hashFileBounded(f,32*MiB),expected);}
 finally{stub.mock.restore();}
 const end=streamingHashStatus();
 assert.equal(end.hashBytes-base.hashBytes,32*MiB);assert.equal(end.hashChunks-base.hashChunks,256);
 assert.equal(end.largestHashBuffer,128*1024);assert.equal(hashByteAdmission.status().estimatedBytes,0);
 await assert.rejects(hashFileBounded(f,MiB),{code:'FILE_TOO_LARGE'});
 console.log('BENCH 32 MiB hash: 33554432 source bytes, 131072-byte maximum hash buffer (256x smaller than whole-file payload); '+(performance.now()-start).toFixed(1)+'ms including limit test');
});

test('streaming hash rejects changed content and releases chunk reservation on cancellation',async()=>{
 const f=path.join(root,'race.bin');await fs.writeFile(f,Buffer.alloc(2*MiB,1));
 const open=fs.open;
 let changed=false;
 const stub=mock.method(fs,'open',async(...args)=>{
  const h=await open(...args);
  if(String(args[0]).toLowerCase()===f.toLowerCase()&&args[1]==='r'){
   const read=h.read.bind(h);
   h.read=async(...r)=>{const got=await read(...r);if(!changed){changed=true;await fs.appendFile(f,'changed');}return got;};
  }
  return h;
 });
 try{await assert.rejects(hashFileBounded(f,4*MiB),{code:'FILE_CHANGED'});}
 finally{stub.mock.restore();}
 assert.equal(hashByteAdmission.status().estimatedBytes,0);
 const c=new AbortController(),cancelStub=mock.method(fs,'open',async(...args)=>{
  const h=await open(...args);
  if(String(args[0]).toLowerCase()===f.toLowerCase()&&args[1]==='r'){
   const read=h.read.bind(h);h.read=async(...r)=>{const got=await read(...r);c.abort(new Error('hash cancelled fixture'));return got;};
  }
  return h;
 });
 try{await assert.rejects(withCallContext({id:'hash-cancel',remote:false,client:null,signal:c.signal},()=>hashFileBounded(f,4*MiB)),/hash cancelled fixture/);}
 finally{cancelStub.mock.restore();}
 assert.equal(hashByteAdmission.status().estimatedBytes,0);
 // Settlement/rollback checks may explicitly finish after cancellation.
 const held=hashByteAdmission.reserve(hashByteAdmission.status().effectiveMaxBytes);
 try{
  await assert.rejects(hashFileBounded(f,4*MiB),{code:'RESOURCE_MEMORY_BUSY'});
  assert.equal((await withCallContext({id:'hash-settlement',remote:false,client:null,signal:c.signal},()=>hashFileBounded(f,4*MiB,true))).length,64);
 }finally{held();}
 assert.equal(recoveryHashByteAdmission.status().estimatedBytes,0);
});

test('source buffer scopes retain estimates until leaf completion and release on error',async()=>{
 const f=path.join(root,'scoped.ts');await fs.writeFile(f,'export const fixture = 1;\n');
 const before=sourceByteAdmission.status().estimatedBytes;
 await withSourceBufferScope(async()=>{
  const data=await readBounded(f);
  assert.match(data.toString(),/fixture/);
  assert.ok(sourceByteAdmission.status().estimatedBytes>before);
 });
 assert.equal(sourceByteAdmission.status().estimatedBytes,before);
 await assert.rejects(withSourceBufferScope(async()=>{await readBounded(f);throw Error('fixture failure');}),/fixture failure/);
 assert.equal(sourceByteAdmission.status().estimatedBytes,before);
 const cap=sourceByteAdmission.status().effectiveMaxBytes,hold=sourceByteAdmission.reserve(cap);
 try{
  const blocked=await callTool('read_code_file',{path:f});
  assert.equal(blocked.isError,true);
  assert.equal(blocked.structuredContent.error.code,'RESOURCE_MEMORY_BUSY');
 }finally{hold();}
 assert.match(ok(await callTool('read_code_file',{path:f})).text,/fixture/);
 assert.equal(sourceByteAdmission.status().estimatedBytes,0);
});

test('prepared storage buffers are bounded globally and recovery has separate capacity',async()=>{
 const id='jbudgetfixture1.0',bulk=storageByteAdmission.reserve(storageByteAdmission.status().effectiveMaxBytes);
 try{
  await assert.rejects(jobSpillStore.put('spill',id,Buffer.from('fixture'),{keep:128}),{code:'RESOURCE_MEMORY_BUSY'});
  const receiptId='a'.repeat(64);
  await callOutcomeStore.put('receipt',receiptId,{version:1,fixture:true},{keep:128});
  assert.equal((await callOutcomeStore.getSnapshot('receipt',receiptId)).value.fixture,true);
 }finally{bulk();}
 const s=new BoundedLocalStore('queue-budget-fixture',2*MiB,256*1024);
 const rename=fs.rename;let release,entered=false;
 const gate=new Promise(r=>{release=r;});
 const stub=mock.method(fs,'rename',async(...args)=>{if(String(args[1]).endsWith('row--a.json')){entered=true;await gate;}return rename(...args);});
 let first,second;
 try{
  first=s.put('row','a',{body:'x'.repeat(100000)});
  await eventually(()=>entered);
  second=s.put('row','b',{body:'y'.repeat(100000)});
  assert.ok(recoveryByteAdmission.status().estimatedBytes>=200000);
  release();await Promise.all([first,second]);
 }finally{release();await Promise.allSettled([first,second]);stub.mock.restore();}
 assert.equal(recoveryByteAdmission.status().estimatedBytes,0);
 await assert.rejects(s.putBatch([{category:'row',id:'a',value:{v:1}},{category:'row',id:'a',value:{v:2}}]),{code:'INVALID_ARGUMENT'});
 assert.equal(recoveryByteAdmission.status().estimatedBytes,0);
 const held=recoveryByteAdmission.reserve(recoveryByteAdmission.status().effectiveMaxBytes);
 try{await assert.rejects(s.put('row','a',{v:3}),{code:'RESOURCE_MEMORY_BUSY'});}
 finally{held();}
 assert.equal((await s.getSnapshot('row','a')).value.body.length,100000);
});

test('directory quota scan streams at most 4097 entries and closes on incomplete enumeration',async()=>{
 const s=new BoundedLocalStore('stream-directory',2*MiB,128*1024);
 await s.put('row','keep',{v:1});s.clearAccounting();
 const open=fs.opendir;let yielded=0,closed=false,bufferSize;
 const stub=mock.method(fs,'opendir',async(...args)=>{
  if(String(args[0])!==s.root())return open(...args);
  bufferSize=args[1]?.bufferSize;
  return {async *[Symbol.asyncIterator](){
   try{while(yielded<1000000){yielded++;yield {name:'noise-'+yielded,isFile:()=>false,isSymbolicLink:()=>false};}}
   finally{closed=true;}
  }};
 });
 try{await assert.rejects(s.put('row','keep',{v:2}),{code:'LOCAL_STORE_SCAN_INCOMPLETE'});}
 finally{stub.mock.restore();}
 assert.equal(yielded,4097);assert.equal(bufferSize,32);assert.equal(closed,true);
 assert.equal((await s.getSnapshot('row','keep')).value.v,1);
 console.log('BENCH large directory fixture: stopped after '+yielded+' streamed entries; directory bufferSize='+bufferSize+'; no publication on incomplete accounting');
});

test('slow storage service shrinks to one slot and recovers after sustained fast completions',async()=>{
 const lane=new CommandCpuAdmission(()=>true,2,'fixture storage',8,()=>2,100);
 for(let i=0;i<3;i++){const done=await lane.acquire();await delay(120);done();}
 assert.equal(lane.status().effectiveMaxActive,1);assert.equal(lane.status().serviceLimited,true);
 for(let i=0;i<4;i++){const done=await lane.acquire();done();}
 assert.equal(lane.status().effectiveMaxActive,2);assert.equal(lane.status().serviceLimited,false);
 assert.equal(lane.status().active,0);
 const scheduler=new OperationScheduler(1,1);
 let settle;const gate=new Promise(r=>{settle=r;});
 const first=scheduler.run('budget-scheduler-first','read_file',5000,()=>gate);
 const second=scheduler.run('budget-scheduler-second','read_file',5000,async()=>2);
 await assert.rejects(scheduler.run('budget-scheduler-third','read_file',5000,async()=>3),{code:'BUSY'});
 settle(1);assert.deepEqual(await Promise.all([first,second]),[1,2]);
 assert.ok(schedulerAdmissionStatus().queueRejected>=1);
});

test('loopback WebSocket admission rejects saturated inputs before execution but permits control calls',{timeout:15000},async()=>{
 const server=new WebSocketServer({host:'127.0.0.1',port:0});await once(server,'listening');
 let sock,executed=[];const frames=[];
 server.on('connection',ws=>{sock=ws;ws.on('message',data=>{const frame=JSON.parse(String(data));frames.push(frame);
  if(frame.type==='hello')ws.send(JSON.stringify({type:'welcome',protocol:BRC_PROTOCOL_VERSION,relayVersion:'fixture'}));});});
 const client=new WsClient({relayUrl:'http://127.0.0.1:'+server.address().port,token:'fixture-token',deviceId:randomUUID(),name:'Fixture',agentVersion:'1',coreVersion:'1',tools:['read_fixture','agent_status'].map(name=>({name,description:'fixture',inputSchema:{type:'object'},annotations:{readOnlyHint:true}})),callTool:async(name)=>{executed.push(name);return {content:[{type:'text',text:'ok'}]};}});
 client.start();let release;
 const send=name=>{const id=randomUUID();sock.send(JSON.stringify({type:'call',id,tool:name,args:{},timeoutMs:5000}));return eventually(()=>frames.find(x=>x.type==='result'&&x.id===id));};
 try{
  await eventually(()=>client.status().online);
  release=inputByteAdmission.reserve(inputByteAdmission.status().effectiveMaxBytes);
  const busy=await send('read_fixture');
  assert.equal(busy.result.structuredContent.error.code,'RESOURCE_MEMORY_BUSY');
  assert.equal(executed.length,0);
  assert.equal((await send('agent_status')).result.isError,undefined);
  assert.deepEqual(executed,['agent_status']);
  release();release=undefined;
  assert.equal((await send('read_fixture')).result.content[0].text,'ok');
  assert.deepEqual(executed,['agent_status','read_fixture']);
  await eventually(()=>inputByteAdmission.status().estimatedBytes===0&&controlByteAdmission.status().estimatedBytes===0);
 }finally{release?.();client.stop();for(const c of server.clients)c.terminate();await new Promise(r=>server.close(r));}
});

test('performance diagnostics are RAM-only, bounded and expose real counters and P99 estimates',async()=>{
 const before=resourceDiagnostics(),status=ok(await callTool('agent_status',{performanceOnly:true}));
 const after=status.resourceDiagnostics;
 assert.equal(after.hashing.chunkBytes,128*1024);assert.ok(after.hashing.hashBytes>=32*MiB);
 assert.ok(after.memory.lanes.find(x=>x.name==='remote inputs').rejected>=1);
 assert.ok(after.findings.some(x=>x.signal==='historical_byte_rejections'));
 assert.ok(status.performance.process.sampledRssHighWaterBytes>0);
 assert.ok(status.performance.topTools.every(x=>x.p99UpperMs>=x.p95UpperMs));
 for(const row of after.storage)assert.equal(row.scans,before.storage.find(x=>x.store===row.store).scans);
 assert.ok(after.findings.length<=12);assert.equal(byteAdmissionStatus().estimatedBytes,0);
});
