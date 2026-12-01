import {nativeMode} from '../runtime/native-mode.js';
import {activity} from '../runtime/activity.js';
import WebSocket from 'ws';
import {randomUUID} from 'node:crypto';
import {configManager} from '../core/config-manager.js';
import os from 'node:os';
import { DEFAULTS,BRC_PROTOCOL_VERSION,parseMessage,type AgentMessage,type RelayMessage,type CallMessage,type DeviceInfo,type ToolDefinition,type ToolResult } from 'brc-shared';
import { withCallContext } from '../context.js';
import { OperationScheduler,isHeavyTool,cancelOperation } from '../runtime/operations.js';
import {isFastFileMutation,isBlockingSearch} from 'brc-shared';
import {CODE_MODE_MAX_ADMITTED} from 'brc-shared';
import { AgentError,failure } from '../runtime/errors.js';
import { PluginAdmin } from './plugin-admin.js';
import { isTermuxRuntime } from '../runtime/platform-capabilities.js';
import {lightweightConcurrencyLimit} from '../runtime/parallel-capacity.js';
import {systemPressureStatus} from '../runtime/system-pressure.js';
import {inputByteAdmission,controlByteAdmission} from '../runtime/memory-admission.js';
import { boundedAgentFrame,recordResultFrameQueued,prepareEncodedResultFrame } from './result-budget.js';
import { connectionHealth } from './connection-health.js';
import {governResultJson,governedInputArgs} from '../runtime/context-governor.js';
import {clearContextPreviews} from '../runtime/context-preview.js';
import { ResultSpool } from './result-spool.js';
import {beginCallOutcome,settleCallOutcome,lookupCallOutcome,acknowledgeCallOutcome,type CallOutcomeRecord} from '../runtime/call-outcomes.js';
export interface WsClientOptions {
 relayUrl:string;token:string;deviceId:string;name:string;agentVersion:string;coreVersion:string;tools:ToolDefinition[];
 callTool:(name:string,args:Record<string,unknown>)=>Promise<unknown>;
 log?:(level:'info'|'warn'|'error'|'debug',msg:string)=>void;
 onUnauthorized?:()=>Promise<boolean>;
 onConnected?:()=>void;
}
export class WsClient {
 private ws:WebSocket|null=null;
 private stopped=false;
 private welcomed=false;
 private settingsPaused=false;
 private callsInFlight=0;
 private backoff:number=DEFAULTS.reconnectMinMs;
 private pongTimer?:NodeJS.Timeout;
 private reconnectTimer?:NodeJS.Timeout;
 private unauthorizedCount=0;
 private scheduler=new OperationScheduler(Math.min(lightweightConcurrencyLimit(),Math.max(1,Number(process.env.BRC_MAX_CONCURRENCY)||(isTermuxRuntime()?2:lightweightConcurrencyLimit()))),isTermuxRuntime()?16:32,()=>systemPressureStatus().suggestedSafeParallelism);
 // Code Mode owns adaptive runnable/project admission internally. Keep a
 // separate bounded outer lane for cancellation/deadlines so parked workflows
 // do not occupy the ordinary tool slots or block status/job recovery.
 private codeModeCalls=new OperationScheduler(CODE_MODE_MAX_ADMITTED,CODE_MODE_MAX_ADMITTED);
 private seen=new Map<string,number>();
 private resultConnections=new WeakMap<object,string>();
 private readonly log:NonNullable<WsClientOptions['log']>;
 private readonly plugins:PluginAdmin;
 private readonly spool:ResultSpool;
 private probeTimer?:NodeJS.Timeout;
 private probeCursor=0;
 private replayDrain?:Promise<void>;
 private replayInFlight?:{id:string;ws:WebSocket};
 private replayPending=new Map<string,WebSocket>();
 private replaySkipped=0;
 private probing?:WebSocket;
 private readonly toolReadOnly=new Map<string,boolean>();
 private replayAttempts=new Map<string,{at:number;attempts:number}>();
 readonly wsUrl:string;
 constructor(private readonly opts:WsClientOptions){this.log=opts.log??(()=>{});this.wsUrl=WsClient.toWsUrl(opts.relayUrl);this.plugins=new PluginAdmin(m=>this.send(m),this.log);this.spool=new ResultSpool(opts.deviceId,opts.token,this.wsUrl);for(const t of opts.tools)this.toolReadOnly.set(t.name,t.annotations?.readOnlyHint===true);}
 static toWsUrl(url:string):string{
  const u=new URL(url);
  if(!['http:','https:','ws:','wss:'].includes(u.protocol)||u.username||u.password||u.search||u.hash)throw new Error('Use a relay base URL without credentials, query or fragment.');
  if(u.pathname.endsWith('/mcp'))throw new Error('Use the relay base URL, not its /mcp endpoint.');
  u.protocol=u.protocol==='https:'?'wss:':u.protocol==='http:'?'ws:':u.protocol;
  if(!u.pathname.endsWith('/ws'))u.pathname=u.pathname.replace(/\/$/,'')+'/ws';
  return u.toString();
 }
 start():void{if(this.ws)return;this.stopped=false;this.welcomed=false;this.plugins.start();this.connect();}
 /** O(1) live console status; no heartbeat poll or network request. */
 status(){return {online:this.welcomed && this.ws?.readyState===WebSocket.OPEN,connecting:!!this.ws&&this.ws.readyState===WebSocket.CONNECTING,inFlight:this.callsInFlight,health:connectionHealth.snapshot(),resultSpool:this.spool.status(),replayPending:this.replayPending.size,replaySkipped:this.replaySkipped};}
 stop():void{clearContextPreviews();this.stopped=true;this.welcomed=false;this.plugins.stop();clearTimeout(this.pongTimer);clearTimeout(this.reconnectTimer);clearInterval(this.probeTimer);this.replayPending.clear();this.spool.clearProbeCache();this.scheduler.cancelAll('Agent stopping.');this.codeModeCalls.cancelAll('Agent stopping.');const ws=this.ws;this.ws=null;ws?.close(1000,'agent stopped');}
 /** Pause only when idle: opening settings never cancels an in-flight tool call. */
 pauseForSettings():boolean{if(this.callsInFlight>0)return false;this.settingsPaused=true;return true;}
 resumeAfterSettings():void{this.settingsPaused=false;}
 private connect():void{
  if(this.stopped)return;
  connectionHealth.record('connecting');
  this.log('info',`Connecting to ${this.wsUrl}`);
  const ws=new WebSocket(this.wsUrl,{headers:{Authorization:`Bearer ${this.opts.token}`,'X-BRC-Protocol':String(BRC_PROTOCOL_VERSION)},handshakeTimeout:15000,maxPayload:16*1024*1024});
  this.ws=ws;let unauthorized=false;
  ws.on('open',()=>{this.send({type:'hello',protocol:BRC_PROTOCOL_VERSION,device:this.deviceInfo(),tools:this.opts.tools},ws);this.armHeartbeat(ws);this.log('info','Connected; waiting for relay welcome');});
  ws.on('message',data=>{if(this.ws===ws)void this.onMessage(data as Buffer,ws).catch(()=>{connectionHealth.record('relay_error','INVALID_MESSAGE');this.log('error','Invalid relay message rejected');});});
  ws.on('unexpected-response',(_req,res)=>{unauthorized=res.statusCode===401||res.statusCode===403;connectionHealth.record('socket_error',`HTTP_${res.statusCode??'UNKNOWN'}`);this.log('error',`Relay refused connection: HTTP ${res.statusCode}`);res.resume();ws.terminate();});
  ws.on('close',(code)=>{
   if(this.ws!==ws)return;
   clearContextPreviews();clearTimeout(this.pongTimer);clearInterval(this.probeTimer);this.replayPending.clear();this.ws=null;this.welcomed=false;
   connectionHealth.record('disconnected',code,this.callsInFlight);
   this.scheduler.cancelAll('Relay disconnected; active operations are not automatically retried.');
   this.codeModeCalls.cancelAll('Relay disconnected; active operations are not automatically retried.');
   if(this.stopped)return;
   if(code===4401||code===4403||unauthorized){void this.handleUnauthorized();return;}
   this.log('warn',`Disconnected (${code}); reconnecting`);this.retry();
  });
  ws.on('error',(error:Error & {code?:string})=>{connectionHealth.record('socket_error',error.code??'SOCKET_ERROR');this.log('warn','WebSocket '+(error.code??'connection error')+'; waiting for reconnect');});
 }
 private retry(delay=this.backoff):void{clearTimeout(this.reconnectTimer);this.reconnectTimer=setTimeout(()=>this.connect(),Math.round(delay*(.8+Math.random()*.4)));this.backoff=Math.min(this.backoff*2,DEFAULTS.reconnectMaxMs);}
 private async handleUnauthorized():Promise<void>{
  this.unauthorizedCount++;
  if(this.opts.onUnauthorized&&this.unauthorizedCount===1){
   const handled=await this.opts.onUnauthorized().catch(()=>false);
   if(handled||this.stopped)return;
  }
  this.log('error','Device authorization rejected; approve pairing or revoke this agent');
  if(!this.stopped)this.retry(Math.min(30000,10000*this.unauthorizedCount));
 }
 private async onMessage(raw:Buffer,ws:WebSocket):Promise<void>{
  const msg=parseMessage<RelayMessage>(raw);if(!msg)return;
  switch(msg.type){
   case 'welcome':if(msg.protocol!==BRC_PROTOCOL_VERSION){connectionHealth.record('relay_error','PROTOCOL_MISMATCH');this.stop();return;}this.welcomed=true;connectionHealth.record('connected');this.backoff=DEFAULTS.reconnectMinMs;this.unauthorizedCount=0;this.log('info',`Ready: relay ${msg.relayVersion}; ${this.opts.tools.length} tools`);this.plugins.sendStatus();if(!nativeMode()){void this.probeResults(ws);clearInterval(this.probeTimer);this.probeTimer=setInterval(()=>{void this.probeResults(ws);},20000);this.probeTimer.unref();}try{this.opts.onConnected?.();}catch{}return;
   case 'ping':connectionHealth.ping();this.armHeartbeat(ws);this.send({type:'pong',ts:msg.ts},ws);return;
   case 'cancel':if(typeof msg.id==='string')cancelOperation(msg.id);return;
   case 'result_ack':
     if(!nativeMode()&&msg.relayPersisted===true&&typeof msg.id==='string'&&msg.id.length>=8&&msg.id.length<=100)
       {this.replayAttempts.delete(msg.id);this.replayPending.delete(msg.id);
        void Promise.all([acknowledgeCallOutcome(msg.id),this.spool.ack(msg.id)]);}
     return;
   case 'result_request':
     if(nativeMode())return;
     if(typeof msg.id==='string'){
      const id=msg.id;
      // Duplicate/stale requests cannot accumulate an unbounded promise
      // chain. A skipped ID remains in the spool for the next normal probe.
      if(!/^[0-9a-f-]{36}$/i.test(id)||this.replayPending.has(id)||(this.replayInFlight?.id===id&&this.replayInFlight.ws===ws)||this.replayPending.size>=64){this.replaySkipped++;return;}
      this.replayPending.set(id,ws);this.drainReplays();
     }
     return;
   case 'call':await this.handleCall(msg,ws,raw.length);return;
   case 'plugin_admin':await this.plugins.handle(msg);return;
   case 'error':connectionHealth.record('relay_error',msg.code);this.log('error',`Relay error ${msg.code}`);if(msg.fatal)this.stop();return;
  }
 }
 private async handleCall(msg:CallMessage,ws:WebSocket,wireBytes:number):Promise<void>{
  if(typeof msg.id!=='string'||msg.id.length>100||typeof msg.tool!=='string'||!msg.args||typeof msg.args!=='object'||Array.isArray(msg.args))return;
  const remoteStarted=activity.remoteRequestStarted();
  if(this.settingsPaused){
   this.send({type:'result',id:msg.id,result:failure(new AgentError('SETTINGS_OPEN','Local connection settings are open; this call was not executed.',true),msg.id)},ws);
   activity.remoteRequestSettled(remoteStarted,true);
   return;
  }
  // Cover receipt lookup, queueing, execution and result delivery. Reserve
  // control separately so saturation cannot block ordinary cancellation.
  let release:()=>void;
  try{release=(['agent_status','cancel_operation','stop_search','force_terminate'].includes(msg.tool)?controlByteAdmission:inputByteAdmission).reserve(wireBytes*4+1024);}
  catch(error){this.send({type:'result',id:msg.id,result:failure(error,msg.id)},ws);activity.remoteRequestSettled(remoteStarted,true);return;}
  this.callsInFlight++;
  let remoteFailed=true;
  try {
  const received=performance.now();let executionStarted=received;
  let connection=this.resultConnections.get(ws);if(!connection){connection=randomUUID();this.resultConnections.set(ws,connection);}
  const accessContext={id:msg.id,client:msg.client??null,remote:true,resultConnection:connection,resultAccessStamp:configManager.resultAccessStamp()};
  let out:ToolResult,receipt:CallOutcomeRecord|null=null;
  // Read-only commands can safely be reissued as fresh reads after a
  // disconnect. Only potentially side-effecting calls need durable metadata.
  const maybeMutation=this.toolReadOnly.get(msg.tool)!==true;
  const liveOnly=nativeMode()||maybeMutation&&msg.durable!==true&&(isFastFileMutation(msg.tool,msg.args)||isBlockingSearch(msg.tool,msg.args))&&process.env.BRC_DURABLE_CODING!=='1'&&process.env.BRC_CALL_OUTCOME_RECEIPTS!=='1';
  try{
   if(this.seen.has(msg.id))throw new AgentError('DUPLICATE_CALL',
     'This request was already received; never re-run a mutation based on a duplicate call id.');
   // Survive a local-agent restart without replaying a potentially
   // side-effecting tool with the same remote call id.
   if(maybeMutation&&!liveOnly&&(await lookupCallOutcome(msg.id)).found)
     throw new AgentError('DUPLICATE_CALL',
       'A prior call receipt exists. Query agent_status with lookupCallId; inspect actual state before any new mutation.');
   this.seen.set(msg.id,Date.now());
   for(const [id,time]of this.seen){if(time<Date.now()-300000||this.seen.size>1000)this.seen.delete(id);else break;}
   const timeout=Math.min(115000,Math.max(100,Number(msg.timeoutMs)||DEFAULTS.callTimeoutMs));
   const deadline=Date.now()+timeout;
   const run=(signal?:AbortSignal)=>{
     executionStarted=performance.now();
     return withCallContext({...accessContext,signal,deadline},async()=>{
       if(maybeMutation&&!liveOnly)receipt=await beginCallOutcome(msg.id,msg.tool);
       if(signal?.aborted)throw signal.reason??new AgentError('CANCELLED','Remote call cancelled before execution.');
       return await this.opts.callTool(msg.tool,nativeMode()?msg.args:governedInputArgs(msg.tool,msg.args)) as ToolResult;
     });
   };
   out=['agent_status','cancel_operation','stop_search','force_terminate'].includes(msg.tool)?await run():
     await (msg.tool==='code_mode'&&!nativeMode()?this.codeModeCalls:this.scheduler).run(msg.id,msg.tool,timeout,run,isHeavyTool(msg.tool,msg.args));
  }catch(err){out=failure(err,msg.id);}
  // Persist ONLY the observed outcome, not any arguments or payload.
  // Await settlement before the socket send: disconnect between these
  // steps must still permit lookup after reconnect or an agent restart.
  if(receipt)await settleCallOutcome(receipt,out,performance.now()-executionStarted);
  // A local policy/config change invalidates retained delivery previews.
  if(msg.tool==='set_config_value')clearContextPreviews();
  out={...out,_meta:{...out._meta,...(liveOnly?{recoveryMode:'live-only',automaticRetry:false}:{}),agentQueueMs:Math.max(0,Math.round(executionStarted-received)),agentTotalMs:Math.round(performance.now()-received)}};
  // Freeze a bounded, encrypted result before transmitting it. An agent or
  // relay restart can then resend the RESULT without executing the tool again.
  // Only the outer delivered result is governed. Full outcomes have already
  // settled; nested tools and QuickJS input retain their existing contracts.
  let resultJson:string|undefined;
  try{resultJson=nativeMode()?JSON.stringify(out):withCallContext(accessContext,()=>governResultJson(msg.tool,msg.args,out));}catch{try{resultJson=JSON.stringify(out);}catch{/* hard frame fallback */}}
  const prepared=prepareEncodedResultFrame(msg.id,resultJson);
  if(!nativeMode()&&msg.durable===true)await this.spool.saveEncoded(msg.id,msg.tool,prepared.resultJson);
  // Never route an old connection's result onto a new connection.
  if(this.ws===ws){this.send({type:'result',id:msg.id,result:out},ws,prepared);remoteFailed=!!out.isError||prepared.replaced;}
  else connectionHealth.record('result_dropped','STALE_CONNECTION',this.callsInFlight);
  } finally {this.callsInFlight--;release();activity.remoteRequestSettled(remoteStarted,remoteFailed);}
 }
 private async probeResults(ws:WebSocket):Promise<void>{
  if(this.ws!==ws||!this.welcomed||ws.readyState!==WebSocket.OPEN||this.probing===ws)return;
  this.probing=ws;
  try{
  const ids=await this.spool.ids();
  if(!ids.length)return;
  if(this.probeCursor>=ids.length)this.probeCursor=0;
  const group=ids.slice(this.probeCursor,this.probeCursor+32);
  this.probeCursor=(this.probeCursor+group.length)%ids.length;
  if(this.ws===ws&&this.welcomed)this.send({type:'result_probe',ids:group},ws);
  }finally{if(this.probing===ws)this.probing=undefined;}
 }
 private drainReplays(){
  if(this.replayDrain)return;
  const work=Promise.resolve().then(async()=>{
   while(this.replayPending.size){
    const [id,ws]=this.replayPending.entries().next().value!;this.replayPending.delete(id);
    if(this.ws!==ws||!this.welcomed)continue;
    this.replayInFlight={id,ws};
    try{
     await new Promise<void>(resolve=>setTimeout(resolve,100));
     await this.replayResult(id,ws);
    }catch{connectionHealth.record('relay_error','RESULT_REPLAY_FAILED');}
    finally{this.replayInFlight=undefined;}
   }
  }).finally(()=>{if(this.replayDrain===work)this.replayDrain=undefined;if(this.replayPending.size)this.drainReplays();});
  this.replayDrain=work;
 }
 private async replayResult(id:string,ws:WebSocket):Promise<void>{
  if(this.ws!==ws||!this.welcomed||ws.readyState!==WebSocket.OPEN)return;
  const previous=this.replayAttempts.get(id);
  const backoff=previous?Math.min(300_000,15_000*2**Math.min(previous.attempts,5)):0;
  if(previous&&Date.now()-previous.at<backoff)return;
  if(ws.bufferedAmount>4*1024*1024)return;
  const saved=await this.spool.get(id);
  if(!saved)return;
  const frame:AgentMessage={type:'result_replay',id,tool:saved.tool,result:saved.result};
  const encoded=JSON.stringify(frame),bytes=Buffer.byteLength(encoded,'utf8');
  if(bytes>512*1024)return;
  if(this.ws===ws&&this.welcomed){
   this.spool.recordReplay();this.send(frame,ws,{encoded,replaced:false,bytes});
   this.replayAttempts.set(id,{at:Date.now(),attempts:(previous?.attempts??0)+1});
   if(this.replayAttempts.size>256)this.replayAttempts.delete(this.replayAttempts.keys().next().value!);
  }
 }
 private send(msg:AgentMessage,ws=this.ws,prepared?:{encoded:string;replaced:boolean;bytes:number}):void{
  if(ws?.readyState!==WebSocket.OPEN){if(msg.type==='result')connectionHealth.record('result_dropped','NOT_CONNECTED',this.callsInFlight);return;}
  let encoded:string,replaced=false;
  try {
    const frame=prepared??boundedAgentFrame(msg);
    replaced=frame.replaced;
    encoded=frame.encoded;
    if(frame.replaced){connectionHealth.record('result_dropped','OVERSIZED_RESULT',this.callsInFlight);this.log('warn','Oversized/invalid result replaced with bounded recovery error; call '+(msg.type==='result'?msg.id:'?'));}
  } catch(e) {
    this.log('warn','Unable to encode non-result WebSocket frame: '+(e instanceof Error?e.message:'unknown'));
    ws.terminate();
    return;
  }
  if(ws.bufferedAmount>8*1024*1024){connectionHealth.record('send_backpressure','BUFFER_LIMIT',this.callsInFlight);ws.terminate();return;}
  try{
    ws.send(encoded);
    if(msg.type==='result')recordResultFrameQueued(encoded,replaced,prepared?.bytes);
  }catch{connectionHealth.record('socket_error','SEND_FAILED');ws.terminate();}
 }
 private deviceInfo():DeviceInfo{return{deviceId:this.opts.deviceId,name:this.opts.name,platform:isTermuxRuntime()?'android':process.platform,arch:process.arch,hostname:os.hostname(),agentVersion:this.opts.agentVersion,coreVersion:this.opts.coreVersion};}
 private armHeartbeat(ws:WebSocket):void{clearTimeout(this.pongTimer);this.pongTimer=setTimeout(()=>{
   // A timer from a replaced socket must not terminate the new connection.
   if(this.ws!==ws || this.stopped || ws.readyState!==WebSocket.OPEN)return;
   connectionHealth.record('heartbeat_missed','PONG_TIMEOUT',this.callsInFlight);
   this.log('warn','Relay heartbeat missing; reconnecting');ws.terminate();
  },DEFAULTS.pongTimeoutMs);}
}
