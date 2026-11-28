/** RAM-only, bounded redaction projections for immutable settled job results.
 * No new persistent data. Source result identity and fields must still match.
 * Full JSON records remain compatible with older agents.
 */
import os from 'node:os';
import {redactJobOutput} from './job-output-spill.js';
type ResultFields={name:string;output:string};
type Entry={name:string;output:string;safeName:string;safeOutput:string;bytes:number};
const MAX_BYTES=1024*1024,MAX_ENTRIES=128;
const rows=new Map<object,Entry>();
let bytes=0,hits=0,redactions=0,evictions=0,lastPressure=0,limit=MAX_BYTES;
function remove(key:object){const e=rows.get(key);if(e){rows.delete(key);bytes-=e.bytes;evictions++;}}
function trim(){const now=Date.now();if(now-lastPressure>=1000){lastPressure=now;const free=os.freemem();limit=free<768*1024*1024?0:free<1536*1024*1024?MAX_BYTES/2:MAX_BYTES;}
 while(rows.size>MAX_ENTRIES||bytes>limit)remove(rows.keys().next().value!);
}
export function redactSettledJobResult<T extends ResultFields>(r:T):T{
 trim();let saved=rows.get(r);
 if(saved&&(saved.name!==r.name||saved.output!==r.output)){remove(r);saved=undefined;}
 if(saved){hits++;rows.delete(r);rows.set(r,saved);return {...r,name:saved.safeName,output:saved.safeOutput};}
 redactions++;
 const safeName=r.name.startsWith('$ ')?'$ [command omitted]':redactJobOutput(r.name).slice(0,150),safeOutput=redactJobOutput(r.output);
 const estimate=256+2*(r.name.length+r.output.length+safeName.length+safeOutput.length);
 if(limit&&estimate<=limit/4){rows.set(r,{name:r.name,output:r.output,safeName,safeOutput,bytes:estimate});bytes+=estimate;trim();}
 return {...r,name:safeName,output:safeOutput};
}
export function clearJobRedactionCache(){rows.clear();bytes=0;}
export function jobRedactionStatus(){trim();return {hits,redactions,evictions,entries:rows.size,estimatedBytes:bytes,maxBytes:MAX_BYTES,effectiveMaxBytes:limit};}
