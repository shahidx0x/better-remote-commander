/** One bounded pass over exact saved UTF-8 bytes. Full digest and pagination
 * metadata are retained; no whole-source string or array of lines is needed.
 */
import fs from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {AgentError} from './errors.js';
import {checkCancelled} from '../context.js';
import {sourceByteAdmission} from './memory-admission.js';
import {DEFAULT_READ_CHARS} from './read-budget.js';
import {validatePath} from '../core/tools/filesystem.js';

const CHUNK=128*1024,MAX_FILE=8*1024*1024;
let reads=0,bytesRead=0,chunks=0,largestBuffer=0,largestRetainedChars=0;
export function sourceExtractionStatus(){return {reads,bytesRead,chunks,largestBuffer,largestRetainedChars,chunkBytes:CHUNK};}
export type SourceWindow={offset:number;length:number;charOffset?:number;charLength:number;maxChars?:number};
const identity=(s:import('node:fs').Stats)=>[s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs,s.birthtimeMs].join(':');
/** The offsets, including empty files, trailing LF and out-of-range
 * positions, match String.split('\n') and String.slice semantics. */
export class SourceWindowCollector{
 private total=0;
 private lf=0;
 private start:number|undefined;
 private end:number|undefined;
 private parts:string[]=[];
 private retained=0;
 private readonly cap:number;
 constructor(private readonly w:SourceWindow){
  this.start=w.charOffset??(w.offset===0?0:undefined);
  this.end=w.charOffset===undefined?undefined:w.charOffset+Math.min(w.charLength,w.maxChars??w.charLength);
  this.cap=w.charOffset===undefined?w.maxChars??DEFAULT_READ_CHARS:Math.min(w.charLength,w.maxChars??w.charLength);
 }
 push(text:string){
  const base=this.total,limit=base+text.length,w=this.w;
  if(w.charOffset===undefined){
   // Find only boundary positions and total LF count, never allocate lines.
   let i=-1;
   while((i=text.indexOf('\n',i+1))!==-1){
    if(this.lf===w.offset+w.length-1)this.end=base+i;
    this.lf++;
    if(this.lf===w.offset)this.start=base+i+1;
   }
  }
  if(this.start!==undefined&&this.retained<this.cap){
   const from=Math.max(base,this.start),to=Math.min(limit,this.end??limit,this.start+this.cap);
   if(to>from){const part=text.slice(from-base,to-base);this.parts.push(part);this.retained+=part.length;}
  }
  this.total=limit;
 }
 finish(file:string,sha256:string,sizeBytes:number){
  const w=this.w,text=this.parts.join(''),base={path:file,sha256,sizeBytes};
  if(w.charOffset!==undefined){
   const charOffset=w.charOffset,hasMore=charOffset+text.length<this.total;
   return {...base,mode:'characters',charOffset,charLength:text.length,totalChars:this.total,text,truncated:hasMore,
    nextCharOffset:hasMore?charOffset+text.length:null,
    next:hasMore?{tool:'read_code_file',args:{path:file,charOffset:charOffset+text.length,charLength:w.charLength,...(w.maxChars?{maxChars:w.maxChars}:{})}}:null,
    note:hasMore?'Request nextCharOffset to continue, do not treat partial source as complete.':'Character range complete.'};
  }
  const totalLines=this.lf+1,startCharOffset=this.start??this.total+1;
  const selectedLength=Math.max(0,(this.end??this.total)-startCharOffset);
  const oversized=selectedLength>text.length,moreLines=w.offset+w.length<totalLines,hasMore=oversized||moreLines;
  return {...base,offset:w.offset,length:Math.min(w.length,Math.max(0,totalLines-w.offset)),totalLines,text,startCharOffset,totalChars:this.total,
   truncated:hasMore,moreLines,...(oversized?{nextCharOffset:startCharOffset+text.length,characterTruncated:true}:{}),
   next:oversized?{tool:'read_code_file',args:{path:file,charOffset:startCharOffset+text.length,charLength:w.maxChars??DEFAULT_READ_CHARS},
    note:'Continue immediately after the returned contiguous prefix; do not restart at character zero.'}:
    hasMore?{tool:'read_code_file',args:{path:file,offset:w.offset+w.length,length:w.length,...(w.maxChars?{maxChars:w.maxChars}:{})}}:null};
 }
}
export async function streamSourceWindow(file:string,w:SourceWindow){
 checkCancelled();
 let fd:Awaited<ReturnType<typeof fs.open>>|undefined,release:(()=>void)|undefined;
 try{
  const before=await fs.lstat(file);
  if(!before.isFile()||before.isSymbolicLink())throw new AgentError('NOT_A_FILE','Expected a regular file.');
  if(before.size>MAX_FILE)throw new AgentError('FILE_TOO_LARGE','File exceeds '+MAX_FILE+' bytes; use ranged read_file instead.');
  fd=await fs.open(file,'r');
  const signature=identity(before);
  if(identity(await fd.stat())!==signature)throw new AgentError('FILE_CHANGED','File changed before reading. Read again.',true);
  const size=Math.min(CHUNK,Math.max(1,before.size));
  const cap=w.charOffset===undefined?w.maxChars??DEFAULT_READ_CHARS:Math.min(w.charLength,w.maxChars??w.charLength);
  // Bound raw bytes, worst-case decoded chunk, retained slices and joined
  // page. The admission is separate from long-lived source buffer scopes.
  release=sourceByteAdmission.reserve(size*3+cap*4+4096);
  const buffer=Buffer.allocUnsafe(size),digest=createHash('sha256'),decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
  const collector=new SourceWindowCollector(w);let offset=0;
  reads++;largestBuffer=Math.max(largestBuffer,size);
  const decode=(part?:Uint8Array)=>{
   try{return decoder.decode(part,{stream:part!==undefined});}
   catch{throw new AgentError('UNSUPPORTED_ENCODING','Code snapshot is not valid UTF-8.');}
  };
  while(offset<before.size){
   checkCancelled();
   const {bytesRead:n}=await fd.read(buffer,0,Math.min(size,before.size-offset),offset);
   if(!n)throw new AgentError('FILE_CHANGED','File shrank while reading. Read again.',true);
   const part=buffer.subarray(0,n);
   if(part.includes(0))throw new AgentError('UNSUPPORTED_ENCODING','Use ordinary file tools for binary or UTF-16 files. Code snapshots/patches require UTF-8.');
   digest.update(part);collector.push(decode(part));offset+=n;bytesRead+=n;chunks++;
  }
  collector.push(decode());
  checkCancelled();
  if(identity(await fd.stat())!==signature||identity(await fs.lstat(file))!==signature)
   throw new AgentError('FILE_CHANGED','File changed while reading. Read again.',true);
  const canonical=await validatePath(file);
  if((process.platform==='win32'?canonical.toLowerCase():canonical)!==(process.platform==='win32'?file.toLowerCase():file))
   throw new AgentError('FILE_CHANGED','Source path changed during reading. Read again.',true);
  checkCancelled();
  const result=collector.finish(file,digest.digest('hex'),offset);
  largestRetainedChars=Math.max(largestRetainedChars,result.text.length);
  return result;
 }finally{try{await fd?.close();}finally{release?.();}}
}
