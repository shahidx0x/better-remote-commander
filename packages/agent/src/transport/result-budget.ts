import { Buffer } from 'node:buffer';
import type { AgentMessage,ToolResult } from 'brc-shared';

/** Keep one tool result substantially smaller than typical host message-stream limits.
 * Only tool result frames are changed: authentication, hello, pings and calls
 * retain their protocol behavior. This is a last-resort safety net.
 */
export const DEFAULT_RESULT_FRAME_BYTES = 512 * 1024;
export function maxResultFrameBytes(envValue=process.env.BRC_MAX_RESULT_BYTES):number {
  const requested=Number(envValue);
  return envValue && Number.isFinite(requested) && requested>=65536
    ? Math.min(DEFAULT_RESULT_FRAME_BYTES, Math.max(65536,Math.floor(requested)))
    : DEFAULT_RESULT_FRAME_BYTES;
}

export function boundedAgentFrame(msg:AgentMessage, maxBytes=maxResultFrameBytes()):{encoded:string;replaced:boolean} {
  try {
    const encoded=JSON.stringify(msg);
    if(msg.type!=='result'||Buffer.byteLength(encoded,'utf8')<=maxBytes)
      return {encoded,replaced:false};
  } catch (err) {
    if(msg.type!=='result') throw err;
  }
  if(msg.type!=='result') throw new Error('Unexpected non-result frame');
  return oversizedResultFrame(msg.id,maxBytes);
}
function oversizedResultFrame(id:string,maxBytes:number){
  // A mutation may have completed before its output became oversized.
  // Never return an unstructured success or automatically retry that mutation.
  const message='The tool result exceeds the agent response budget ('+maxBytes+
    ' bytes), or its result could not be encoded safely. The operation MAY already have completed. '+
    'For reads, request fewer files, pages, images, or a narrower line/character range. '+
    'For writes/commands, inspect the current files/job state BEFORE retrying. Do not replay an append blindly.';
  const fallback:AgentMessage={
    type:'result',id,
    result:{
      isError:true,
      content:[{type:'text',text:'RESULT_TOO_LARGE: '+message}],
      structuredContent:{
        error:{code:'RESULT_TOO_LARGE',message,retryable:false},
        recovery:{automaticRetry:false,suggestion:'Request a smaller result; check for completed side effects before any retry.'},
        truncated:true,
      },
    },
  };
  const resultJson=JSON.stringify(fallback.result);
  const encoded='{"type":"result","id":'+JSON.stringify(id)+',"result":'+resultJson+'}';
  return {encoded,replaced:true,resultJson,bytes:Buffer.byteLength(encoded,'utf8')};
}
/** Reuse a JSON snapshot already serialized by the context governor. */
export function prepareEncodedResultFrame(id:string,resultJson:string|undefined,maxBytes=maxResultFrameBytes()){
 if(typeof resultJson==='string'&&resultJson[0]==='{'){
  const encoded='{"type":"result","id":'+JSON.stringify(id)+',"result":'+resultJson+'}';
  const bytes=Buffer.byteLength(encoded,'utf8');
  if(bytes<=maxBytes)return {encoded,replaced:false,resultJson,bytes};
 }
 return oversizedResultFrame(id,maxBytes);
}
/** Serialize the result once for both encrypted storage and its exact wire
 * envelope. Oversized results retain the existing recovery error semantics. */
let durablePrepared=0,durableReplaced=0;
export function prepareDurableResultFrame(id:string,result:ToolResult,maxBytes=maxResultFrameBytes()){
  durablePrepared++;
  try{
    const resultJson=JSON.stringify(result);
    if(typeof resultJson==='string'&&resultJson[0]==='{'){
      const encoded='{"type":"result","id":'+JSON.stringify(id)+',"result":'+resultJson+'}';
      const bytes=Buffer.byteLength(encoded,'utf8');
      if(bytes<=maxBytes)return {encoded,replaced:false,resultJson,bytes};
    }
  }catch{/* bounded fallback below */}
  durableReplaced++;return oversizedResultFrame(id,maxBytes);
}

/** Bounded, aggregate-only on-wire result measurements.
 * Called only after ws.send accepts an encoded result frame; this is NOT
 * proof the relay or ChatGPT received it. No frame data is stored.
 */
const WINDOW_SIZE=64;
const recentResultBytes:number[]=[];
const wireTotals={framesQueued:0,encodedBytesQueued:0,oversizeReplacementsQueued:0,maxBytesQueued:0};
export function recordResultFrameQueued(encoded:string,replaced:boolean,measuredBytes?:number):void{
 const bytes=measuredBytes??Buffer.byteLength(encoded,'utf8');
 wireTotals.framesQueued++;
 wireTotals.encodedBytesQueued+=bytes;
 wireTotals.maxBytesQueued=Math.max(bytes,wireTotals.maxBytesQueued);
 if(replaced)wireTotals.oversizeReplacementsQueued++;
 recentResultBytes.push(bytes);
 if(recentResultBytes.length>WINDOW_SIZE)recentResultBytes.shift();
}
export function resultFrameTelemetry(){
 const samples=[...recentResultBytes].sort((a,b)=>a-b);
 const percentile=(p:number)=>samples[Math.max(0,Math.ceil(samples.length*p)-1)]??0;
 return {...wireTotals,durablePrepared,durableReplaced,lastN:samples.length,maxSamples:WINDOW_SIZE,
  p50Bytes:percentile(.5),p95Bytes:percentile(.95),
  retainedFrames:false,retainsPayloads:false,
  note:'Encoded result bytes queued locally by WebSocket; excludes framing and does not prove relay delivery.'};
}
