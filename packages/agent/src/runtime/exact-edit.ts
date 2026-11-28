/** Exact non-overlapping string matching, without split/join allocating an
 * array for every occurrence. Track positions only for a valid expected count.
 */
import {AgentError} from './errors.js';
import {checkCancelled} from '../context.js';
import {sourceByteAdmission} from './memory-admission.js';
let scans=0,matched=0,materialized=0,oversizeRejected=0,largestPositionList=0;
export function exactEditStatus(){return {scans,matched,materialized,oversizeRejected,largestPositionList};}
export function countExact(content:string,needle:string,limit=0){
 if(!needle.length)return {count:0,positions:[] as number[]};
 let count=0,from=0,found:number;const positions:number[]=[];
 scans++;
 while((found=content.indexOf(needle,from))!==-1){
  count++;if(count<=limit)positions.push(found);from=found+needle.length;
  if((count&4095)===0)checkCancelled();
 }
 matched+=count;largestPositionList=Math.max(largestPositionList,positions.length);
 return {count,positions};
}
const high=(n:number)=>n>=0xd800&&n<=0xdbff;
const low=(n:number)=>n>=0xdc00&&n<=0xdfff;
/** Accurate UTF-8 size even for JS strings with isolated surrogate units.
 * Adjacent high+low surrogates in distinct pieces encode together. */
export function buildExactReplacement(content:string,old:string,next:string,positions:readonly number[],maxBytes=8*1024*1024){
 const chars=content.length+positions.length*(next.length-old.length);
 const tooLarge=()=>{oversizeRejected++;throw new AgentError('FILE_TOO_LARGE','Edited file would exceed '+Math.floor(maxBytes/1048576)+' MiB.');};
 if(chars>maxBytes||chars<0)tooLarge();
 let total=0,last=-1,from=0;
 const measure=(piece:string)=>{
  if(!piece.length)return;
  total+=Buffer.byteLength(piece);
  if(high(last)&&low(piece.charCodeAt(0)))total-=2;
  last=piece.charCodeAt(piece.length-1);
 };
 for(const at of positions){measure(content.slice(from,at));measure(next);from=at+old.length;}
 measure(content.slice(from));if(total>maxBytes)tooLarge();
 // Temporary reservation held by the caller while this is current content.
 // Only bounded successful anchors allocate the replacement parts array.
 const release=sourceByteAdmission.reserve(chars*2+positions.length*32+512);
 try{
  const parts:string[]=[];from=0;
  for(const at of positions){parts.push(content.slice(from,at),next);from=at+old.length;}
  parts.push(content.slice(from));const text=parts.join('');
  materialized++;return {text,bytes:total,release};
 }catch(e){release();throw e;}
}
/** Resolve only requested line boundaries, then materialize one bounded
 * replacement. Existing EOL/BOM semantics and exact inclusive ranges remain. */
export function buildLineReplacement(content:string,edits:readonly {startLine:number;endLine:number;text:string}[],maxBytes=8*1024*1024){
 const sorted=[...edits].sort((a,b)=>a.startLine-b.startLine);
 let last=0;
 for(const e of sorted){
  if(!Number.isSafeInteger(e.startLine)||!Number.isSafeInteger(e.endLine)||e.startLine<1||e.endLine<e.startLine||e.startLine<=last)
   throw new AgentError('INVALID_RANGE','Line edits must be non-overlapping, inclusive, existing one-based lines.');
  last=e.endLine;
 }
 const wanted=new Set(sorted.flatMap(e=>[e.startLine-1,e.endLine])),positions=new Map<number,number>();
 if(wanted.has(0))positions.set(0,0);
 let lf=0,i=-1;
 while((i=content.indexOf('\n',i+1))!==-1){
  lf++;if(wanted.has(lf))positions.set(lf,i+1);if((lf&4095)===0)checkCancelled();
 }
 const lineCount=lf+1-Number(content.endsWith('\n'));
 if(last>lineCount)throw new AgentError('INVALID_RANGE','Line edits must be non-overlapping, inclusive, existing one-based lines.');
 const eol=content.includes('\r\n')?'\r\n':'\n';
 const spans=sorted.map(e=>({e,start:positions.get(e.startLine-1)!,end:positions.get(e.endLine)??content.length}));
 let chars=content.length;
 const lengthAfterNormalization=(s:string)=>{
  let n=s.length,i=-1;
  while((i=s.indexOf('\n',i+1))!==-1)n+=eol.length-(i>0&&s[i-1]==='\r'?2:1);
  return n;
 };
 for(const {e,start,end}of spans){
  const extra=e.text&&content[end-1]==='\n'&&!e.text.endsWith('\n')?eol.length:0;
  chars+=lengthAfterNormalization(e.text)+extra-(end-start);
 }
 if(chars>maxBytes)throw new AgentError('FILE_TOO_LARGE','Result exceeds 8 MiB.');
 const release=sourceByteAdmission.reserve(chars*4+4096);
 try{
  const parts:string[]=[];let from=0;
  for(const {e,start,end}of spans){
   let replacement=e.text.replace(/\r?\n/g,eol);
   if(content[end-1]==='\n'&&replacement&&!replacement.endsWith('\n'))replacement+=eol;
   parts.push(content.slice(from,start),replacement);from=end;
  }
  parts.push(content.slice(from));
  const first=parts.find(s=>s.length);
  if(content.startsWith('\ufeff')&&!first?.startsWith('\ufeff'))parts.unshift('\ufeff');
  let bytes=0,previous=-1;
  for(const part of parts){if(!part.length)continue;bytes+=Buffer.byteLength(part);if(high(previous)&&low(part.charCodeAt(0)))bytes-=2;previous=part.charCodeAt(part.length-1);}
  if(bytes>maxBytes)throw new AgentError('FILE_TOO_LARGE','Result exceeds 8 MiB.');
  return {text:parts.join(''),release,eol,edits:sorted.length,boundaries:positions.size};
 }catch(e){release();throw e;}
}
