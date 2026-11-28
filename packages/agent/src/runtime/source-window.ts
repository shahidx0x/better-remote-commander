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
 const cap=w.charOffset===undefined?w.maxChars??DEFAULT_READ_CHARS:Math.min(w.charLength,w.maxChars??w.charLength);
 return streamSource(file,cap,new SourceWindowCollector(w),r=>r.text.length);
}
async function streamSource<T>(file:string,cap:number,collector:{push(text:string):void;finish(file:string,sha256:string,sizeBytes:number):T},retained:(r:T)=>number):Promise<T>{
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
  // Bound raw bytes, worst-case decoded chunk, retained slices and joined
  // page. The admission is separate from long-lived source buffer scopes.
  release=sourceByteAdmission.reserve(size*3+cap*4+4096);
  const buffer=Buffer.allocUnsafe(size),digest=createHash('sha256'),decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
  let offset=0;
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
  largestRetainedChars=Math.max(largestRetainedChars,retained(result));
  return result;
 }finally{try{await fd?.close();}finally{release?.();}}
}

type LineWindow={startLine:number;endLine:number};
type RangePart={start?:number;end?:number;seen:number;retained:number;parts:string[]};
class MultiRangeCollector{
 private total=0;private lf=0;private rows:RangePart[];
 private boundaries=new Map<number,{row:RangePart;start:boolean}[]>();
 constructor(ranges:readonly LineWindow[],private cap:number){
  this.rows=ranges.map(r=>{
   if(!Number.isSafeInteger(r.startLine)||!Number.isSafeInteger(r.endLine)||r.startLine<1||r.endLine<r.startLine)
    throw new AgentError('INVALID_RANGE','endLine must be >= startLine.');
   const row:RangePart={start:r.startLine===1?0:undefined,seen:0,retained:0,parts:[]};
   const add=(line:number,start:boolean)=>{const list=this.boundaries.get(line)??[];list.push({row,start});this.boundaries.set(line,list);};
   if(r.startLine>1)add(r.startLine-1,true);add(r.endLine,false);return row;
  });
 }
 push(text:string){
  const base=this.total,limit=base+text.length;let i=-1;
  while((i=text.indexOf('\n',i+1))!==-1){
   this.lf++;
   const events=this.boundaries.size?this.boundaries.get(this.lf):undefined;
   if(events){for(const e of events){if(e.start)e.row.start=base+i+1;else e.row.end=base+i;}this.boundaries.delete(this.lf);}
  }
  // Retain the first cap characters in request order, not source order.
  // Earlier ranges can only grow, so a discarded later suffix is never needed.
  let budget=this.cap;
  for(const row of this.rows){
   const from=row.start===undefined?limit:Math.max(base,row.start);
   const to=Math.min(limit,row.end??limit),n=Math.max(0,to-from);
   const previous=row.seen;row.seen+=n;
   const wanted=Math.min(budget,row.seen);
   if(row.retained>wanted){
    let drop=row.retained-wanted;
    while(drop>0&&row.parts.length){const last=row.parts.at(-1)!;
     if(last.length<=drop){row.parts.pop();drop-=last.length;}
     else{row.parts[row.parts.length-1]=Buffer.from(last.slice(0,last.length-drop),'utf16le').toString('utf16le');drop=0;}
    }
    row.retained=wanted;
   }
   if(wanted>row.retained&&n){
    const skip=Math.max(0,row.retained-previous);
    const piece=text.slice(from-base+skip,from-base+skip+wanted-row.retained);
    // Own the selected UTF-16 units rather than pinning a large decoded chunk.
    row.parts.push(Buffer.from(piece,'utf16le').toString('utf16le'));row.retained+=piece.length;
   }
   budget=Math.max(0,budget-row.seen);
  }
  this.total=limit;
 }
 finish(file:string,sha256:string,sizeBytes:number){
  return {path:file,sha256,sizeBytes,totalLines:this.lf+1,totalChars:this.total,
   ranges:this.rows.map(r=>({text:r.parts.join(''),truncated:r.retained<r.seen}))};
 }
}
export async function streamSourceRanges(file:string,ranges:readonly LineWindow[],cap:number){
 if(ranges.length>192||!Number.isSafeInteger(cap)||cap<0||cap>128000)throw new AgentError('INVALID_RANGE','Invalid bounded multi-range request.');
 return streamSource(file,cap,new MultiRangeCollector(ranges,cap),r=>r.ranges.reduce((n,x)=>n+x.text.length,0));
}
