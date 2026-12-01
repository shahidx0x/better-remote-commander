/** Memory-only cache of exact source projections, keyed by a fresh full-file
 * SHA-256 plus requested range. Never uses mtime as source identity.
 * The caller must validate the path and read/hash the current bytes first. */
import os from 'node:os';
const MAX_BYTES=8*1024*1024, MAX_ENTRIES=128, TTL=30_000;
type Entry={value:Record<string,unknown>;bytes:number;at:number};
const rows=new Map<string,Entry>();
let bytes=0,hits=0,misses=0,evictions=0,lastPressure=0,limit=MAX_BYTES;
function remove(key:string){
 const row=rows.get(key);if(row){bytes-=row.bytes;rows.delete(key);evictions++;}
}
function trim(now:number){
 if(now-lastPressure>=1000){
  lastPressure=now;const free=os.freemem(),total=os.totalmem();
  limit=free<768*1024*1024||free/Math.max(1,total)<.06?0:free<1536*1024*1024?MAX_BYTES/2:MAX_BYTES;
 }
 for(const [key,row] of rows)if(now-row.at>TTL)remove(key);
 while(rows.size>MAX_ENTRIES||bytes>limit)remove(rows.keys().next().value!);
}
export function sourcePageCacheGet<T extends Record<string,unknown>>(key:string):T|undefined{
 const now=Date.now();trim(now);
 if(process.env.BRC_SOURCE_PAGE_CACHE!=='1'){if(rows.size)clearSourcePageCache();return undefined;}
 const row=rows.get(key);if(!row){misses++;return undefined;}
 rows.delete(key);rows.set(key,{...row,at:now});hits++;
 // Data-only source snapshots are small, but their nested pagination must
 // not be mutable through another tool result.
 return structuredClone(row.value) as T;
}
export function sourcePageCachePut(key:string,value:Record<string,unknown>){
 if(process.env.BRC_SOURCE_PAGE_CACHE!=='1')return;
 const now=Date.now();trim(now);
 // Estimate retained JS string/metadata size conservatively, not RSS.
 const size=JSON.stringify(value).length*2+512;
 if(!limit||size>limit/4)return;
 remove(key);
 rows.set(key,{value:structuredClone(value),bytes:size,at:now});bytes+=size;trim(now);
}
export function clearSourcePageCache(){rows.clear();bytes=0;}
export function sourcePageCacheStatus(){trim(Date.now());return {entries:rows.size,estimatedBytes:bytes,maxBytes:MAX_BYTES,effectiveMaxBytes:limit,maxEntries:MAX_ENTRIES,ttlMs:TTL,hits,misses,evictions};}
