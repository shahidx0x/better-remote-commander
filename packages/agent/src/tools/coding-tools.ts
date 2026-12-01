/** Native multi-file exact edits, live status and cancellation. */
import {z} from 'zod';
import {zodToJsonSchema} from 'zod-to-json-schema';
import {validatePath} from '../core/tools/filesystem.js';
import {readBounded,decodeCode} from '../runtime/file-safety.js';
import {nativeWrite} from '../runtime/native-file-write.js';
import {countExact,buildExactReplacement} from '../runtime/exact-edit.js';
import {recoverEditAnchor} from '../runtime/edit-recovery.js';
import {AgentError,result,failure} from '../runtime/errors.js';
import {checkCancelled,getCallContext} from '../context.js';
import {operationStatus,cancelOperation,schedulerAdmissionStatus} from '../runtime/operations.js';
import {activity} from '../runtime/activity.js';
import {commandCpuAdmission,searchIoAdmission} from '../runtime/resource-admission.js';
import {lightweightConcurrencyLimit} from '../runtime/parallel-capacity.js';
import {agentPerformanceStatus} from '../runtime/agent-performance.js';
import {connectionHealth} from '../transport/connection-health.js';
import type {ToolResult} from 'brc-shared';
import type {ToolDefinition} from '../core/tool-definitions.js';
const EditSchema=z.object({old_string:z.string().min(1),new_string:z.string(),expected_replacements:z.number().int().min(1).max(10000).default(1)}).strict();
const EditFilesSchema=z.object({files:z.array(z.object({path:z.string().min(1),edits:z.array(EditSchema).min(1).max(100)}).strict()).min(1).max(16),dryRun:z.boolean().default(false)}).strict();
const CancelSchema=z.object({callId:z.string().min(1).max(100)});
async function editFiles(raw:unknown):Promise<ToolResult>{
 const a=EditFilesSchema.parse(raw),paths=await Promise.all(a.files.map(f=>validatePath(f.path)));
 const keys=paths.map(p=>process.platform==='win32'?p.toLowerCase():p);
 if(new Set(keys).size!==keys.length)throw new AgentError('DUPLICATE_TARGET','One entry per file; group its edits.');
 const prepared:{path:string;after:Buffer;changed:boolean;edits:number}[]=[];
 let bytes=0;
 // Validate all exact anchors before starting any writes.
 for(let i=0;i<paths.length;i++){
  checkCancelled();const original=decodeCode(await readBounded(paths[i])),file=a.files[i];
  let current=original;
  const normalize=(s:string)=>original.includes('\r\n')&&!/(^|[^\r])\n/.test(original)?s.replace(/\r?\n/g,'\r\n'):s.replace(/\r\n/g,'\n');
  for(const [index,e] of file.edits.entries()){
   const old=normalize(e.old_string),next=normalize(e.new_string),{count,positions}=countExact(current,old,e.expected_replacements);
   if(count!==e.expected_replacements){
    const hints=recoverEditAnchor(current,old,count),out=failure(new AgentError('EDIT_MISMATCH','File '+paths[i]+': expected '+e.expected_replacements+' matches, found '+count+'. No files written.'));
    const nextRead={tool:'read_file',args:{path:paths[i],offset:Math.max(0,(hints.candidateLines[0]??1)-4),length:30}};
    out.structuredContent={...out.structuredContent,changed:false,failedFileIndex:i,failedEditIndex:index,...hints,next:nextRead};
    out.content.push({type:'text',text:JSON.stringify({hints,next:nextRead})});return out;
   }
   const replacement=buildExactReplacement(current,old,next,positions);try{current=replacement.text;}finally{replacement.release();}
  }
  const after=Buffer.from(current);bytes+=after.length;
  if(bytes>16*1024*1024)throw new AgentError('BATCH_TOO_LARGE','Split output into batches below 16 MiB.');
  prepared.push({path:paths[i],after,changed:current!==original,edits:file.edits.length});
 }
 const completed:string[]=[];
 if(!a.dryRun){
  const pending=prepared.filter(p=>p.changed),cap=lightweightConcurrencyLimit();
  for(let i=0;i<pending.length;i+=cap){
   const wave=await Promise.allSettled(pending.slice(i,i+cap).map(async p=>{await nativeWrite(p.path,p.after);completed.push(p.path);}));
   const fail=wave.find(v=>v.status==='rejected') as PromiseRejectedResult|undefined;
   if(fail){const out=failure(fail.reason,getCallContext()?.id);out.structuredContent={...out.structuredContent,completedPaths:completed,partialWritePossible:true};return out;}
  }
 }
 return result({dryRun:a.dryRun,files:prepared.map(({path,changed,edits})=>({path,changed,edits})),completedPaths:completed});
}
export const CODING_TOOL_HANDLERS:Record<string,(a:Record<string,unknown>)=>Promise<ToolResult>>={
 edit_files:editFiles,
 agent_status:async()=>result({mode:'native',operations:operationStatus(),memory:process.memoryUsage(),performance:agentPerformanceStatus(),scheduler:schedulerAdmissionStatus(),admission:{commands:commandCpuAdmission.status(),search:searchIoAdmission.status()},remoteRequests:activity.status().remote,recentToolTimings:activity.recent().filter(e=>e.tool&&e.phase&&e.phase!=='START').slice(-50).map(e=>({time:e.timestamp,tool:e.tool,status:e.phase,ms:e.ms,code:e.code})),transport:connectionHealth.snapshot(),persistentWorkflow:false}),
 cancel_operation:async raw=>{const a=CancelSchema.parse(raw);return result({callId:a.callId,cancelRequested:cancelOperation(a.callId)});}
};
export function buildCodingToolDefinitions():ToolDefinition[]{
 return [{name:'edit_files',description:'Apply exact replacements in up to 16 distinct files. Group edits per file; writes run concurrently. No rollback.',inputSchema:zodToJsonSchema(EditFilesSchema),annotations:{destructiveHint:true}},
 {name:'agent_status',description:'Inspect live operations, memory, connection and timings.',inputSchema:{type:'object',properties:{}},annotations:{readOnlyHint:true}},
 {name:'cancel_operation',description:'Cancel an active operation by callId. Does not undo completed writes.',inputSchema:zodToJsonSchema(CancelSchema)}];
}
