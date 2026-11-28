/** Adaptive model-facing result projection for Code Mode.
 * Full bounded/redacted data remains available through local result handles.
 */
import type {ToolResult} from 'brc-shared';
import {DEFAULT_READ_CHARS,DEFAULT_BATCH_READ_CHARS} from './read-budget.js';

const ERROR=/\b(?:error|failed|failure|exception|fatal|panic|traceback|ts\d{3,5}|enoent|eacces|conflict)\b/i;
const BUILD=/^(?:run_command|run_project_checks|verify_project|get_job|wait_jobs)$/;
const SEARCH=/(?:search|symbol|reference|code_graph|lsp|semantic)/;
const READ=/^(?:read_file|read_code_file|read_multiple_files|read_code_ranges|read_code_context)$/;
export function safeUtf16End(text:string,end:number){
 return end>0&&end<text.length&&/[\uD800-\uDBFF]/.test(text[end-1])&&/[\uDC00-\uDFFF]/.test(text[end])?end-1:end;
}
/** An omitted native page cannot safely advertise its original next cursor. */
export function blockPageAdvance(meta:Record<string,unknown>|undefined){
 if(!meta)return undefined;
 const out={...meta,pageContinuationBlocked:true,outputTruncated:true};
 const fields=out as Record<string,unknown>;
 for(const key of ['next','nextOffset','nextCharOffset','nextCursor','nextByteOffset','nextStepOffset','nextPage','continuations','receipt'])delete fields[key];
 if(fields.read&&typeof fields.read==='object')fields.read={...fields.read,next:null,complete:false,returnedLines:0,outputTruncated:true};
 if(fields.batch&&typeof fields.batch==='object')fields.batch={...fields.batch,continuations:[],next:'Retrieve the omitted page or repeat the original read with a narrower range before advancing.',truncated:true};
 fields.note='Page incomplete. Retrieve the original local result or request a smaller range of the same read; do not advance a native cursor.';
 return fields;
}
function relevant(text:string,budget:number,isError:boolean,hasHandle=false){
 if(text.length<=budget)return text;
 // Preserve a bounded head/tail and prioritize diagnostics between them.
 // Long first lines cannot consume the entire error budget.
 const notice=hasHandle?'[... full result retained in local resultHandle ...]':'[... output omitted; request a narrower result ...]';
 const gap='\n[... omitted ...]\n';
 const available=Math.max(64,budget-notice.length-gap.length*2-4);
 const diagnostic=isError||ERROR.test(text);
 const headSize=Math.floor(available*(diagnostic?.22:.5));
 const tailSize=Math.floor(available*(diagnostic?.22:.5));
 const head=text.slice(0,headSize),tail=text.slice(-tailSize);
 if(!diagnostic)return head+gap+tail+'\n'+notice;
 const midBudget=available-headSize-tailSize;
 const middle=text.slice(headSize,text.length-tailSize);
 const lines=middle.split(/\r?\n/),parts:string[]=[];
 const seen=new Set<number>();let used=0;
 const add=(i:number,limit:number)=>{
   if(i<0||i>=lines.length||seen.has(i)||used>=midBudget)return;
   const line=lines[i].slice(0,Math.min(limit,midBudget-used));
   if(!line)return;seen.add(i);parts.push(line);used+=line.length+1;
 };
 for(let i=0;i<lines.length&&used<midBudget;i++)if(ERROR.test(lines[i])){
   // Capture the error itself first, then bounded adjacent context.
   add(i,Math.max(256,Math.floor(midBudget/3)));add(i-1,400);add(i+1,400);
 }
 return head+gap+(parts.length?parts.join('\n')+gap:'')+tail+'\n'+notice;
}
export function compactStructured(meta:Record<string,unknown>|undefined,tool='',sourceBudget=DEFAULT_READ_CHARS){
 if(!meta)return undefined;
 const keep=['notModified','root','partial','error','currentSha256','sha256','sourceSha256','path','mode','offset','length','totalLines',
   'charOffset','charLength','startCharOffset','totalChars','nextCharOffset','sizeBytes','read','batch','truncated','moreLines',
   'candidateLines','candidateWindows','currentAnchor','anchorStartLine','diagnostic','scanIncomplete','actualReplacements','failedFileIndex','failedEditIndex','write',
   'next','recovery','rollbackSnapshotId','rollbackSnapshotIds','verificationEvidence',
   'pending','jobId','jobIds','status','exitCode','passed','failed','total','changed','results','changes'];
 const out:Record<string,unknown>={};
 for(const k of keep)if(meta[k]!==undefined)out[k]=meta[k];
 if(meta.notModified===true){out.receipt=meta.receipt;out.note=meta.note;}
 if(tool==='read_code_ranges'){out.files=meta.files;out.lineNumbers=meta.lineNumbers;out.note=meta.note;}
 if(tool==='read_symbol'){out.symbol=meta.symbol;out.language=meta.language;out.provider=meta.provider;out.text=meta.text;out.note=meta.note;}
 if(tool==='read_code_file'&&typeof meta.text==='string'){
  // Source text is part of this tool's API, not expendable display metadata.
  // Keep a contiguous prefix and advance by that prefix, never an unseen tail.
  const n=safeUtf16End(meta.text,Math.min(meta.text.length,sourceBudget));
  out.text=meta.text.slice(0,n);
  if(meta.text.length===n&&typeof meta.receipt==='string')out.receipt=meta.receipt;
  if(meta.text.length>n){
   out.truncated=true;out.characterTruncated=true;out.outputTruncated=true;
   const start=meta.mode==='characters'?meta.charOffset:meta.startCharOffset;
   if(typeof start==='number'&&typeof meta.path==='string'){
    out.nextCharOffset=start+n;
    out.next={tool:'read_code_file',args:{path:meta.path,charOffset:out.nextCharOffset,charLength:sourceBudget}};
    if(meta.mode==='characters')out.charLength=n;
   }
  }
 }
 const bounded:Record<string,unknown>={},omitted:string[]=[];let chars=2;
 // Large nested results/previews cannot displace hashes and recovery cursors.
 // Omission remains explicit; the full reply stays in its result handle.
 for(const [key,value]of Object.entries(out)){
  let size:number;try{size=JSON.stringify({[key]:value}).length;}catch{omitted.push(key);continue;}
  if(chars+size>32_000){omitted.push(key);continue;}
  bounded[key]=value;chars+=size;
 }
 if(omitted.length){delete bounded.receipt;bounded.omittedStructuredFields=omitted;bounded.outputTruncated=true;}
 if(tool==='read_code_file'&&typeof meta.text==='string'&&(typeof bounded.text!=='string'||(bounded.text.length===0&&meta.text.length>0)))return blockPageAdvance(bounded);
 if(READ.test(tool)&&omitted.some(k=>['files','read','batch','text','next','nextCharOffset'].includes(k)))return blockPageAdvance(bounded);
 return Object.keys(bounded).length?bounded:undefined;
}
export function adaptiveToolBudget(tool:string,result:ToolResult){
 const isError=!!result.isError;
 const textBudget=isError?12_000:BUILD.test(tool)?16_000:SEARCH.test(tool)?18_000:
   READ.test(tool)?(tool==='read_multiple_files'?DEFAULT_BATCH_READ_CHARS:DEFAULT_READ_CHARS)+1024:22_000;
 const handleThreshold=textBudget;
 return {textBudget,handleThreshold,isError};
}
export function projectAdaptiveToolResult(tool:string,result:ToolResult,text:string,hasHandle:boolean){
 const b=adaptiveToolBudget(tool,result);
 if(tool==='read_code_file'&&typeof result.structuredContent?.text==='string'){
  const meta=compactStructured(result.structuredContent,tool)!;
  const source=typeof meta.text==='string'?meta.text:'';
  const header='Source: '+String(meta.path??'').slice(0,512)+'\nSHA256: '+String(meta.sha256??'')+'\n\n';
  return {text:header+source+(meta.truncated?'\n[PARTIAL SOURCE: follow structuredContent.next for the next contiguous range.]':''),
    structuredContent:meta,budget:b};
 }
 const selected=READ.test(tool)&&text.length>b.textBudget
   ?text.slice(0,safeUtf16End(text,b.textBudget))+(hasHandle
     ?'\n[OUTPUT TRUNCATED: contiguous prefix only. Retrieve the full local resultHandle or follow source pagination before deriving edits.]'
     :'\n[OUTPUT TRUNCATED: contiguous prefix only. Follow source pagination or request a narrower range before deriving edits.]')
   :relevant(text,b.textBudget,b.isError,hasHandle);
 // A complete small result must retain its documented structured fields.
 const paged=READ.test(tool)&&text.length>b.textBudget;
 if(!hasHandle)return {text:selected,structuredContent:paged?blockPageAdvance(result.structuredContent):result.structuredContent,budget:b};
 const meta=compactStructured(result.structuredContent,tool);
 return {text:selected,structuredContent:paged?blockPageAdvance(meta):meta,budget:b};
}
export function adaptiveFinalText(text:string,budget=18_000){
 return relevant(text,budget,false,true);
}
