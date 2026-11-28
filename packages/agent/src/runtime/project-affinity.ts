/** Scheduling hints only, never authorization. Cache marker observations,
 * not a guessed ancestor root: unrelated markerless siblings remain distinct. */
import fs from 'node:fs/promises';
import path from 'node:path';
const CACHE_TTL_MS=300000,CACHE_MAX=256,MAX_PENDING=64;
const MARKERS=['.git','pnpm-workspace.yaml','package.json','pyproject.toml','Cargo.toml','go.mod','deno.json','composer.json'];
const cache=new Map<string,{marker:boolean;signature:string;at:number}>();
const pending=new Map<string,Promise<string>>();
let generation=0,hits=0,markerChecks=0,joined=0,metadataChecks=0,activeLookups=0;
const normalize=(p:string)=>process.platform==='win32'?path.resolve(p).toLowerCase():path.resolve(p);
const stamp=(s:import('node:fs').Stats)=>[s.dev,s.ino,s.birthtimeMs,s.mtimeMs,s.ctimeMs].join(':');
function remember(dir:string,row:{marker:boolean;signature:string;at:number},rev:number){
 if(rev!==generation)return;
 cache.delete(dir);cache.set(dir,row);
 while(cache.size>CACHE_MAX)cache.delete(cache.keys().next().value!);
}
async function hasMarker(dir:string,rev:number){
 const key=normalize(dir);let sig:string;
 try{metadataChecks++;const s=await fs.stat(dir);if(!s.isDirectory())return false;sig=stamp(s);}catch{return false;}
 const saved=cache.get(key);
 if(saved&&saved.signature===sig&&Date.now()-saved.at<CACHE_TTL_MS){
  hits++;cache.delete(key);cache.set(key,saved);return saved.marker;
 }
 let marker=false,complete=true;
 for(const name of MARKERS){
  markerChecks++;
  try{await fs.access(path.join(dir,name));marker=true;break;}
  catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT'&&(e as NodeJS.ErrnoException).code!=='ENOTDIR')complete=false;}
 }
 try{metadataChecks++;if(complete&&stamp(await fs.stat(dir))===sig)remember(key,{marker,signature:sig,at:Date.now()},rev);}catch{}
 return marker;
}
async function findRoot(candidate:string,rev:number){
 let dir=candidate;
 try{metadataChecks++;if((await fs.stat(candidate)).isFile())dir=path.dirname(candidate);}
 catch{if(path.extname(candidate))dir=path.dirname(candidate);}
 dir=path.resolve(dir);let current=dir;
 for(let i=0;i<9;i++){
  if(await hasMarker(current,rev))return normalize(current);
  const parent=path.dirname(current);if(parent===current)break;current=parent;
 }
 return normalize(dir);
}
export function invalidateProjectAffinity(target?:string){
 if(target&&!MARKERS.some(m=>m.toLowerCase()===path.basename(target).toLowerCase()))return;
 generation++;
 if(target)cache.delete(normalize(path.dirname(target)));else cache.clear();
 // Old work can finish but cannot repopulate the new generation.
 pending.clear();
}
export async function inferProjectAffinity(args:Record<string,unknown>){
 const absolute=(v:unknown):v is string=>typeof v==='string'&&path.isAbsolute(v);
 const found=['cwd','root','project','repo','path','file_path'].map(k=>args[k]).find(absolute)??(Array.isArray(args.paths)?args.paths.find(absolute):undefined);
 if(!found)return undefined;
 const key=normalize(found),old=pending.get(key);
 if(old){joined++;return old;}
 if(activeLookups>=MAX_PENDING)return undefined;
 activeLookups++;
 const work=findRoot(found,generation).finally(()=>{activeLookups--;if(pending.get(key)===work)pending.delete(key);});
 pending.set(key,work);return work;
}
export function projectAffinityStatus(){return {cachedDirectories:cache.size,cacheMax:CACHE_MAX,ttlMs:CACHE_TTL_MS,markers:MARKERS,markerChecks,metadataChecks,hits,joined,pending:pending.size,activeLookups};}
