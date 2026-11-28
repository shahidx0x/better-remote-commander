/** Volatile overflow previews, exposed only by an unguessable existing
 * tools.results capability. No new disk records or retained tool arguments.
 * Like other result handles, previews are not authorization or edit evidence.
 */
import {randomUUID} from 'node:crypto';
import os from 'node:os';
import {captureResultAccess,sameResultAccess,authorizeResultAccess,type ResultAccess} from './result-access.js';
const MAX_BYTES=8*1024*1024,MAX_RECORD=1024*1024,MAX_ENTRIES=24,TTL=10*60_000;
export interface ContextPreviewRecord{
 version:1;id:string;label:string;createdAt:number;touchedAt:number;bytes:number;
 originalBytes:number;partial:boolean;text:string;volatile:true;redacted:boolean;expiresAt:number;
}
type Entry={record:ContextPreviewRecord;estimate:number;home:string;access:ResultAccess};
const rows=new Map<string,Entry>();
let estimatedBytes=0,stored=0,evicted=0,hits=0,misses=0,denied=0;
const home=()=>process.env.BRC_HOME??'';
function remove(id:string){const row=rows.get(id);if(row){estimatedBytes-=row.estimate;rows.delete(id);evicted++;}}
export function pruneContextPreviews(now=Date.now(),all=false){
 for(const [id,row]of rows)if(all||row.home!==home()||now>=row.record.expiresAt)remove(id);
}
export function clearContextPreviews(){pruneContextPreviews(Date.now(),true);}
export function contextPreviewStatus(){return {entries:rows.size,estimatedBytes,maxBytes:MAX_BYTES,maxRecordBytes:MAX_RECORD,maxEntries:MAX_ENTRIES,ttlMs:TTL,stored,evicted,hits,misses,denied,persistent:false};}
export function retainContextPreview(value:unknown,label:string,originalBytes:number){
 pruneContextPreviews();const access=captureResultAccess();if(!access)return null;
 if(originalBytes>2*MAX_RECORD||os.freemem()<768*1024*1024)return null;
 let redacted=false,text:string;
 try{
  text=JSON.stringify(value,(key,item)=>{
   if(/(?:password|passwd|secret|authorization|cookie|api[_-]?key|private[_-]?key|access[_-]?key|(?:^|[_-])token$|deviceToken)/i.test(key)){
    redacted=true;return '[REDACTED]';
   }
   if(typeof item!=='string')return item;
   const safe=item.replace(/\bBearer\s+[A-Za-z0-9._~+\/-]{12,}/gi,'Bearer [REDACTED]')
    .replace(/\bbrc_(?:ak|dev)_[A-Za-z0-9_-]{10,}/gi,'[REDACTED_BRC_KEY]')
    .replace(/\b(?:sk|pk)_[A-Za-z0-9_-]{16,}/g,'[REDACTED_KEY]')
    .replace(/\b(password|passwd|secret|api[_-]?key|token)\s*[:=]\s*["']?[^\s"',;]{8,}/gi,'$1=[REDACTED]');
   if(safe!==item)redacted=true;return safe;
  });
 }catch{return null;}
 if(typeof text!=='string')return null;
 // Keep a complete JSON representation when possible. Oversized records
 // are not advertised as retrievable; the original operation remains intact.
 const bytes=Buffer.byteLength(text,'utf8'),estimate=2*text.length+1024;
 if(bytes>MAX_RECORD||estimate>MAX_BYTES)return null;
 while(rows.size>=MAX_ENTRIES||estimatedBytes+estimate>MAX_BYTES)remove(rows.keys().next().value!);
 const id='ctx-'+randomUUID().replaceAll('-',''),now=Date.now();
 const record:ContextPreviewRecord={version:1,id,label:label.slice(0,100),createdAt:now,touchedAt:now,bytes,originalBytes,
  partial:redacted,text,volatile:true,redacted,expiresAt:now+TTL};
 rows.set(id,{record,estimate,home:home(),access});estimatedBytes+=estimate;stored++;
 return {id,label:record.label,bytes,originalBytes,partial:record.partial,volatile:true,redacted,expiresAt:record.expiresAt,local:true,
  note:'Bounded result snapshot, not fresh source or mutation authority; secret-like fields may be redacted.'};
}
export function getContextPreview(id:string){
 pruneContextPreviews();
 const row=rows.get(id);if(!row){misses++;return null;}
 if(!sameResultAccess(row.access)){denied++;return null;}
 hits++;rows.delete(id);rows.set(id,row);return row.record;
}
export async function readAuthorizedContextPreview(id:string){
 const row=rows.get(id);if(!row||!getContextPreview(id))return null;
 if(!await authorizeResultAccess(row.access)){denied++;return null;}
 return rows.get(id)===row?row.record:null;
}
export function dropContextPreview(id:string){const row=rows.get(id);const removed=!!row&&sameResultAccess(row.access);if(removed)remove(id);return {id,removed};}
