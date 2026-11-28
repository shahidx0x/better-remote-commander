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
