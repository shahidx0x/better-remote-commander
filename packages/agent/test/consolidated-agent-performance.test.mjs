import {test,after,mock} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {realpathSync} from 'node:fs';
import {randomUUID,createHash} from 'node:crypto';
import {once} from 'node:events';
import WebSocket,{WebSocketServer} from 'ws';
import {BRC_PROTOCOL_VERSION} from 'brc-shared';
const scratch=await fs.mkdtemp(path.join(realpathSync.native(os.tmpdir()),'brc-consolidated-perf-'));
const project=path.join(scratch,'project');await fs.mkdir(project);
process.env.BRC_HOME=path.join(scratch,'home');
process.env.BRC_LOG_LEVEL='silent';
process.env.BRC_LOG_FILE='0';
process.env.BRC_ERROR_LOG='0';
const {configManager}=await import('../dist/core/config-manager.js');
await configManager.setValue('allowedDirectories',[project]);
const {callTool}=await import('../dist/dispatcher.js');
const {codeGraph}=await import('../dist/runtime/code-graph.js');
const {projectIndex}=await import('../dist/runtime/project-index.js');
const {saveCredentials,clearCredentials}=await import('../dist/transport/pairing.js');
const {ResultSpool}=await import('../dist/transport/result-spool.js');
const {prepareDurableResultFrame}=await import('../dist/transport/result-budget.js');
const {WsClient}=await import('../dist/transport/ws-client.js');
const {saveTerminalSnapshot,loadTerminalSnapshot,terminalJournalStatus,flushTerminalJournal}=await import('../dist/runtime/terminal-journal.js');
const {saveTaskCheckpoint,loadTaskCheckpoints,deleteTaskCheckpoint}=await import('../dist/runtime/task-checkpoints.js');
const {saveWorkerPlanCheckpoint,loadWorkerPlanCheckpoints,deleteWorkerPlanCheckpoint}=await import('../dist/runtime/worker-plan-checkpoints.js');
const {resultSpoolStore,terminalJournalStore,taskCheckpointStore,workerCheckpointStore,appendReceiptStore}=await import('../dist/runtime/bounded-local-store.js');
const {TerminalManager}=await import('../dist/core/terminal-manager.js');
const sha=s=>createHash('sha256').update(s).digest('hex');
const token='fixture-disposable-token-'+randomUUID();
const creds={relayUrl:'https://test.invalid',deviceId:randomUUID(),deviceToken:token,name:'Fixture',pairedAt:new Date().toISOString()};
saveCredentials(creds);
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const eventually=async(fn,ms=5000)=>{const end=Date.now()+ms;while(Date.now()<end){const result=fn();if(result)return result;await delay(10);}throw Error('Fixture wait expired');};
const ok=r=>{assert.notEqual(r.isError,true,JSON.stringify(r));return r.structuredContent;};
after(async()=>{mock.restoreAll();await flushTerminalJournal();clearCredentials();codeGraph.clear();projectIndex.close();for(const s of [resultSpoolStore,terminalJournalStore,taskCheckpointStore,workerCheckpointStore,appendReceiptStore])s.clearAccounting();await configManager.close();await fs.rm(scratch,{recursive:true,force:true,maxRetries:8,retryDelay:100});});

test('durable result encodes once and reuses exact UTF-8 result for encrypted storage',async()=>{
 const s=new ResultSpool('fixture',token,'wss://fixture.invalid/ws'),id=randomUUID();
 let serializations=0;
 const result={content:[{type:'text',text:'Unicode 🔧 and "quoted" \\ text'}],toJSON(){serializations++;return {content:this.content};}};
 const prepared=prepareDurableResultFrame(id,result);
 assert.equal(serializations,1);
 assert.equal(prepared.replaced,false);
 assert.equal(prepared.bytes,Buffer.byteLength(prepared.encoded));
 assert.equal(await s.saveEncoded(id,'read_file',prepared.resultJson),true);
 assert.equal(serializations,1);
 assert.deepEqual((await s.get(id)).result,JSON.parse(prepared.encoded).result);
 const tooBig=prepareDurableResultFrame(randomUUID(),{content:[{type:'text',text:'x'.repeat(600000)}]});
 assert.equal(tooBig.replaced,true);
 assert.equal(JSON.parse(tooBig.resultJson).structuredContent.error.code,'RESULT_TOO_LARGE');
 assert.ok(tooBig.bytes<15000);
 assert.equal(await s.ack(id),true);
});

test('incremental encrypted spool saves avoid scans and warm probes avoid prefix reads and leases',async()=>{
 const s=new ResultSpool('fixture',token,'wss://fixture.invalid/ws');
 const ids=Array.from({length:12},()=>randomUUID());
 const payload={content:[{type:'text',text:'data '.repeat(1500)}]};
 const run=async(enabled)=>{
  process.env.BRC_INCREMENTAL_STORAGE=enabled?'1':'0';resultSpoolStore.clearAccounting();
  assert.equal(await s.save(ids[0],'read_file',payload),true);
  const start=performance.now(),base=resultSpoolStore.telemetry();
  for(const id of ids)assert.equal(await s.save(id,'read_file',payload),true);
  const end=resultSpoolStore.telemetry();
  return {ms:performance.now()-start,scans:end.scans-base.scans,writes:end.recordWrites-base.recordWrites};
 };
 let full,warm;try{full=await run(false);warm=await run(true);}finally{delete process.env.BRC_INCREMENTAL_STORAGE;}
 assert.equal(full.scans,12);assert.equal(warm.scans,0);assert.equal(warm.writes,12);
 console.log('BENCH encrypted spool 12 saves: '+full.scans+' -> '+warm.scans+' scans; '+full.ms.toFixed(1)+' -> '+warm.ms.toFixed(1)+' ms (same encryption/fsync/lease protocol)');
 const cold=new ResultSpool('fixture',token,'wss://fixture.invalid/ws');
 assert.deepEqual(new Set(await cold.ids()),new Set(ids));
 const first=cold.status(),storage=resultSpoolStore.telemetry();
 assert.equal(first.prefixReads,12);
 assert.deepEqual(new Set(await cold.ids()),new Set(ids));
 const next=cold.status(),after=resultSpoolStore.telemetry();
 assert.equal(next.prefixReads-first.prefixReads,0);
 assert.equal(after.transactions-storage.transactions,0);
 assert.equal(after.scans-storage.scans,0);
 console.log('BENCH 12 stored results: 12 cold prefix reads -> 0 warm; 0 warm probe storage leases/scans');
 await s.ack(ids[0]);assert.ok(!(await cold.ids()).includes(ids[0]));
 // Tamper with ciphertext; probe metadata never authorizes replay or bypasses AEAD.
 const file=path.join(resultSpoolStore.root(),sha(ids[1])+'.json'),row=JSON.parse(await fs.readFile(file,'utf8'));
 row.tag=Buffer.alloc(16).toString('base64url');await fs.writeFile(file,JSON.stringify(row));
 assert.equal(await cold.get(ids[1]),null);
 for(const id of ids.slice(1))await s.ack(id);
});

test('slow terminal storage coalesces outdated snapshots and keeps final completion',async()=>{
 const id=randomUUID(),start=Date.now(),sample=(text,state='running')=>({sessionId:id,pid:1234,startedAt:start,state,exitCode:state==='completed'?0:null,evictedLines:0,lines:[text]});
 const real=terminalJournalStore.put.bind(terminalJournalStore);let release,entered=false;
 const gate=new Promise(r=>{release=r;});
 const stub=mock.method(terminalJournalStore,'put',async(...args)=>{if(!entered){entered=true;await gate;}return real(...args);});
 const before=terminalJournalStatus();
 let first,final,intermediate=[];
 try{
  first=saveTerminalSnapshot(sample('first'));
  await eventually(()=>entered);
  for(let i=0;i<20;i++)intermediate.push(saveTerminalSnapshot(sample('intermediate '+i)));
  final=saveTerminalSnapshot(sample('final','completed'));
  assert.equal(terminalJournalStatus().pendingSnapshots,1);
  release();
  assert.equal(await first,true);
  assert.ok((await Promise.all(intermediate)).every(v=>v===false));
  assert.equal(await final,true);
 }finally{release();await flushTerminalJournal();stub.mock.restore();}
 const end=terminalJournalStatus();
 assert.equal(end.saved-before.saved,2);assert.equal(end.serialized-before.serialized,2);
 assert.equal(end.superseded-before.superseded,20);
 assert.equal(end.pendingEstimatedBytes,0);
 const recovered=await loadTerminalSnapshot(id);
 assert.equal(recovered.state,'completed');assert.deepEqual(recovered.lines,['final']);
 assert.equal(await saveTerminalSnapshot(sample('late running')),false);
 console.log('BENCH slow terminal queue: 22 submitted snapshots -> 2 encrypted publications; 20 superseded');
});

test('pairing revision invalidates derived key; queued old-pairing output never uses a new key',async()=>{
 const id=randomUUID(),next=randomUUID(),sample=(id,text)=>({sessionId:id,pid:1234,startedAt:1,state:'running',exitCode:null,evictedLines:0,lines:[text]});
 const real=terminalJournalStore.put.bind(terminalJournalStore);let release,entered=false;
 const gate=new Promise(r=>{release=r;});
 const stub=mock.method(terminalJournalStore,'put',async(...args)=>{if(!entered){entered=true;await gate;}return real(...args);});
 let first,queued;
 try{
  first=saveTerminalSnapshot(sample(id,'old pairing'));
  await eventually(()=>entered);
  queued=saveTerminalSnapshot(sample(next,'must not migrate'));
  saveCredentials({...creds,deviceToken:'rotated-'+randomUUID()});
  release();assert.equal(await first,true);assert.equal(await queued,false);
  assert.equal(await loadTerminalSnapshot(id),null);assert.equal(await loadTerminalSnapshot(next),null);
  const newId=randomUUID();
  assert.equal(await saveTerminalSnapshot(sample(newId,'new pairing')),true);
  assert.deepEqual((await loadTerminalSnapshot(newId)).lines,['new pairing']);
 }finally{release();await flushTerminalJournal();stub.mock.restore();saveCredentials(creds);}
 const before=terminalJournalStatus();
 for(let i=0;i<10;i++)terminalJournalStatus();
 const after=terminalJournalStatus();
 assert.equal(after.keyDerivations,before.keyDerivations);assert.ok(after.keyHits-before.keyHits>=10);
});

test('unchanged task/worker heartbeats skip disk writes; actual state and revision changes persist',async()=>{
 const id=randomUUID(),now=Date.now(),task={version:1,id,root:project,goal:'fixture',scope:['src'],requiredChecks:['test'],baseline:[['src/a.ts','a'.repeat(64)]],state:'active',touchedAt:now,events:[{at:now,type:'started'}]};
 assert.equal(await saveTaskCheckpoint(task),true);
 const base=taskCheckpointStore.telemetry();
 for(let i=0;i<5;i++)assert.equal(await saveTaskCheckpoint({...task,touchedAt:now+i+1}),true);
 assert.equal(taskCheckpointStore.telemetry().recordWrites-base.recordWrites,0);
 assert.equal(taskCheckpointStore.telemetry().unchangedWrites-base.unchangedWrites,5);
 assert.equal(await saveTaskCheckpoint({...task,state:'verified',events:[...task.events,{at:now+10,type:'verification_passed'}],touchedAt:now+10}),true);
 assert.equal((await loadTaskCheckpoints()).find(x=>x.id===id).state,'verified');
 const plan={version:1,id:randomUUID(),root:project,goal:'fixture plan',mode:'single',maxWorkers:1,coordinatorHash:'b'.repeat(64),state:'active',createdAt:now,touchedAt:now,revision:1,requiredChecks:[],tasks:[{id:'t',goal:'fixture task',scope:[{relative:'src',canonical:path.join(project,'src'),key:'src',directory:true}],dependsOn:[],readOnly:true,state:'queued',generation:0}],baseline:[],appliedHashes:[]};
 assert.equal(await saveWorkerPlanCheckpoint(plan),true);
 const w=workerCheckpointStore.telemetry();
 for(let i=0;i<5;i++)assert.equal(await saveWorkerPlanCheckpoint({...plan,touchedAt:now+i+1}),true);
 assert.equal(workerCheckpointStore.telemetry().recordWrites-w.recordWrites,0);
 assert.equal(await saveWorkerPlanCheckpoint({...plan,revision:2,touchedAt:now+100}),true);
 assert.equal((await loadWorkerPlanCheckpoints()).find(x=>x.id===plan.id).revision,2);
 await deleteWorkerPlanCheckpoint(plan.id);await deleteTaskCheckpoint(id);
 console.log('BENCH unchanged task/worker checkpoints: 10 heartbeats -> 0 publications');
});

test('quiet process has no prompt polling checks; stderr prompt still resolves via output events',{timeout:15000},async()=>{
 const manager=new TerminalManager(),before=manager.outputWaitStatus();
 const result=await manager.executeCommand('node -e "setTimeout(()=>{},350)"',3000,'cmd.exe',true);
 assert.ok(result.pid>0);assert.equal(manager.outputWaitStatus().promptChecks,before.promptChecks);
 const prompt=await manager.executeCommand('node -e "process.stderr.write(\'mysql> \');setTimeout(()=>{},650)"',3000,'cmd.exe',true);
 assert.ok(prompt.isBlocked);assert.equal(prompt.timingInfo.exitReason,'early_exit_periodic_check');
 await delay(800);await flushTerminalJournal();
});

test('append receipts use incremental accounting, refuse replay after revert, and absent target is never overwritten',async()=>{
 const file=path.join(project,'append.txt'),id=randomUUID();await fs.writeFile(file,'base');
 const args={path:file,mode:'append',append_id:id,content:'A'};
 ok(await callTool('write_file',args));assert.equal(await fs.readFile(file,'utf8'),'baseA');
 await fs.writeFile(file,'base');
 const reverted=await callTool('write_file',args);
 assert.equal(reverted.isError,true);assert.equal(reverted.structuredContent.error.code,'APPEND_OUTCOME_UNCERTAIN');
 assert.equal(await fs.readFile(file,'utf8'),'base');
 const base=appendReceiptStore.telemetry();
 for(let i=0;i<3;i++){const p=path.join(project,'append-'+i+'.txt');await fs.writeFile(p,'x');ok(await callTool('write_file',{path:p,mode:'append',append_id:randomUUID(),content:'y'}));}
 assert.equal(appendReceiptStore.telemetry().scans-base.scans,0);
 const absent=path.join(project,'created-during-append.txt'),link=fs.link;
 const stub=mock.method(fs,'link',async(...args)=>{if(String(args[1]).toLowerCase()===absent.toLowerCase())await fs.writeFile(absent,'external');return link(...args);});
 try{const r=await callTool('write_file',{path:absent,mode:'append',append_id:randomUUID(),content:'must not overwrite'});assert.equal(r.isError,true);assert.equal(r.structuredContent.error.code,'FILE_CONFLICT');}
 finally{stub.mock.restore();}
 assert.equal(await fs.readFile(absent,'utf8'),'external');
});

test('actual loopback durable frame and replay match; replay requests are bounded and cannot invoke tool twice',{timeout:15000},async()=>{
 const server=new WebSocketServer({host:'127.0.0.1',port:0});await once(server,'listening');
 const port=server.address().port,id=randomUUID(),frames=[];let sock,executions=0,serializations=0;
 server.on('connection',ws=>{sock=ws;ws.on('message',data=>{const frame=JSON.parse(String(data));frames.push(frame);
  if(frame.type==='hello')ws.send(JSON.stringify({type:'welcome',protocol:BRC_PROTOCOL_VERSION,relayVersion:'fixture'}));});});
 const client=new WsClient({relayUrl:'http://127.0.0.1:'+port,token,deviceId:randomUUID(),name:'Fixture',agentVersion:'1',coreVersion:'1',tools:[{name:'read_fixture',description:'fixture',inputSchema:{type:'object'},annotations:{readOnlyHint:true}}],callTool:async()=>{executions++;return {content:[{type:'text',text:'wire fixture'}],toJSON(){serializations++;return {content:this.content,_meta:this._meta};}};}});
 client.start();
 try{
  await eventually(()=>client.status().online);
  sock.send(JSON.stringify({type:'call',id,tool:'read_fixture',args:{},durable:true,timeoutMs:5000}));
  const delivered=await eventually(()=>frames.find(x=>x.type==='result'&&x.id===id));
  assert.equal(executions,1);assert.equal(serializations,1);
  for(let i=0;i<100;i++)sock.send(JSON.stringify({type:'result_request',id}));
  const replay=await eventually(()=>frames.find(x=>x.type==='result_replay'&&x.id===id));
  assert.deepEqual(replay.result,delivered.result);assert.equal(executions,1);
  assert.ok(client.status().replaySkipped>0);assert.ok(client.status().replayPending<=64);
  sock.send(JSON.stringify({type:'result_ack',id,relayPersisted:true}));
  await eventually(()=>client.status().resultSpool.acked>=1);
 }finally{client.stop();for(const c of server.clients)c.terminate();await new Promise(r=>server.close(r));}
});

test('unresolved append records are pinned and new operations are refused at their retention cap',async()=>{
 const old=process.env.BRC_HOME;
 process.env.BRC_HOME=path.join(scratch,'pinned-append-home');appendReceiptStore.clearAccounting();
 try{
  const ids=['1'.repeat(64),'2'.repeat(64),'3'.repeat(64)];
  for(const id of ids.slice(0,2))await appendReceiptStore.put('receipt',id,{version:1,state:'planned'},{keep:2,expectedRevision:null});
  await assert.rejects(appendReceiptStore.put('receipt',ids[2],{version:1,state:'planned'},{keep:2,expectedRevision:null}),{code:'LOCAL_STORE_QUOTA'});
  assert.deepEqual(new Set((await appendReceiptStore.listMetadata('receipt')).map(x=>x.id)),new Set(ids.slice(0,2)));
  await appendReceiptStore.put('receipt',ids[0],{version:1,state:'settled'},{keep:2});
  await appendReceiptStore.put('receipt',ids[2],{version:1,state:'planned'},{keep:2,expectedRevision:null});
  assert.deepEqual(new Set((await appendReceiptStore.listMetadata('receipt')).map(x=>x.id)),new Set(ids.slice(1)));
 }finally{process.env.BRC_HOME=old;appendReceiptStore.clearAccounting();}
});
