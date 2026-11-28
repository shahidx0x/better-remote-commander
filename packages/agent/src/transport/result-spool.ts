/** Bounded encrypted results. Only completed results, never arguments or
 * execution replay. Same authenticated v1 envelope and existing filenames.
 */
import {createHash,createCipheriv,createDecipheriv,randomBytes,hkdfSync} from 'node:crypto';
import type {ToolResult} from 'brc-shared';
import {resultSpoolStore} from '../runtime/bounded-local-store.js';

const ID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TTL=7*86_400_000,MAX_FILES=128,MAX_TOTAL=64*1024*1024;
const MAX_PLAINTEXT=500*1024,MAX_DISK_FILE=720*1024;
type Stored={version:1;id:string;createdAt:number;iv:string;tag:string;ciphertext:string};
export type SpoolResult={tool:string;result:ToolResult};
const sha=(s:string)=>createHash('sha256').update(s).digest('hex');
const enabled=()=>process.env.BRC_DURABLE_AGENT_SPOOL!=='0';

export class ResultSpool {
 private readonly key:Buffer;
 private counts={saved:0,acked:0,failed:0,replayed:0,pruned:0,probeHits:0,prefixReads:0,encodedReuses:0};
 private index=new Map<string,{signature:string;id:string}>();
 private indexRoot='';
 private probe?:Promise<string[]>;
 constructor(deviceId:string,deviceToken:string,relayUrl:string){
  this.key=Buffer.from(hkdfSync('sha256',Buffer.from(deviceToken,'utf8'),
   Buffer.from('brc-local-agent-result-spool-v1'),
   Buffer.from(deviceId+'\0'+relayUrl,'utf8'),32));
 }
 status(){return {enabled:enabled(),maxFiles:MAX_FILES,maxDiskBytes:MAX_TOTAL,
  maxResultBytes:MAX_PLAINTEXT,retentionDays:7,encryptedAtRest:true,
  storesArguments:false,automaticExecutionRetry:false,probeEntries:this.index.size,
  storage:resultSpoolStore.telemetry(),...this.counts};}
 clearProbeCache(){this.index.clear();this.indexRoot='';}
 private syncRoot(){const root=resultSpoolStore.root();if(root!==this.indexRoot){this.index.clear();this.indexRoot=root;}return root;}
 private remember(hash:string,signature:string,id:string){
  this.index.delete(hash);this.index.set(hash,{signature,id});
  while(this.index.size>MAX_FILES)this.index.delete(this.index.keys().next().value!);
 }
 async save(id:string,tool:string,result:ToolResult):Promise<boolean>{
  if(!enabled()||!ID.test(id)||!tool||tool.length>80)return false;
  try{const json=JSON.stringify(result);if(typeof json!=='string')return false;return await this.publishEncoded(id,tool,json);}
  catch{this.counts.failed++;return false;}
 }
 /** Only the agent's bounded frame encoder supplies this JSON. No parse or
  * second serialization of the result object is necessary. */
 async saveEncoded(id:string,tool:string,resultJson:string):Promise<boolean>{
  if(!enabled()||!ID.test(id)||!tool||tool.length>80)return false;
  this.counts.encodedReuses++;
  return this.publishEncoded(id,tool,resultJson);
 }
 private async publishEncoded(id:string,tool:string,resultJson:string):Promise<boolean>{
  if(typeof resultJson!=='string'||resultJson.length>MAX_PLAINTEXT){this.counts.failed++;return false;}
  try{
   const plain=Buffer.from('{"tool":'+JSON.stringify(tool)+',"result":'+resultJson+'}','utf8');
   if(plain.length>MAX_PLAINTEXT){this.counts.failed++;return false;}
   const root=this.syncRoot(),hash=sha(id),iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',this.key,iv);
   cipher.setAAD(Buffer.from(id,'utf8'));
   const encrypted=Buffer.concat([cipher.update(plain),cipher.final()]);
   const value:Stored={version:1,id,createdAt:Date.now(),iv:iv.toString('base64url'),
    tag:cipher.getAuthTag().toString('base64url'),ciphertext:encrypted.toString('base64url')};
   const published=await resultSpoolStore.put('envelope',hash,value,{keep:MAX_FILES});
   if(root===this.syncRoot())this.remember(hash,published.metadata.signature,id);
   this.counts.saved++;this.counts.pruned+=published.pruned;return true;
  }catch{this.counts.failed++;return false;}
 }
 async get(id:string):Promise<SpoolResult|null>{
  if(!enabled()||!ID.test(id))return null;
  try{
   if(!await resultSpoolStore.exists())return null;
   const snap=await resultSpoolStore.getSnapshot<Stored>('envelope',sha(id));
   if(!snap||snap.metadata.bytes<90||Date.now()-snap.metadata.mtimeMs>TTL)return null;
   const value=snap.value;
   if(value.version!==1||value.id!==id||typeof value.ciphertext!=='string')return null;
   const iv=Buffer.from(value.iv,'base64url'),tag=Buffer.from(value.tag,'base64url');
   if(iv.length!==12||tag.length!==16)return null;
   const dec=createDecipheriv('aes-256-gcm',this.key,iv);
   dec.setAAD(Buffer.from(id,'utf8'));dec.setAuthTag(tag);
   const plain=Buffer.concat([dec.update(Buffer.from(value.ciphertext,'base64url')),dec.final()]);
   if(plain.length>MAX_PLAINTEXT)return null;
   const obj:SpoolResult=JSON.parse(plain.toString('utf8'));
   if(typeof obj.tool!=='string'||!obj.result||!Array.isArray(obj.result.content))return null;
   return obj;
  }catch{return null;}
 }
 async ids():Promise<string[]>{
  if(!enabled()){this.clearProbeCache();return [];}
  if(this.probe)return this.probe;
  const work=this.loadIds().finally(()=>{if(this.probe===work)this.probe=undefined;});
  this.probe=work;return work;
 }
 private async loadIds():Promise<string[]>{
  try{
   this.syncRoot();
   const rows=await resultSpoolStore.listAccountedMetadata('envelope',MAX_FILES),ids:string[]=[];
   const seen=new Set(rows.map(row=>row.id));
   for(const hash of this.index.keys())if(!seen.has(hash))this.index.delete(hash);
   for(const row of rows){
    if(Date.now()-row.mtimeMs>TTL||row.bytes>MAX_DISK_FILE)continue;
    const hit=this.index.get(row.id);
    if(hit?.signature===row.signature){ids.push(hit.id);this.counts.probeHits++;continue;}
    this.index.delete(row.id);this.counts.prefixReads++;
    const prefix=await resultSpoolStore.readPrefix('envelope',row.id,row.signature,160);
    const found=prefix&&/"id":"([0-9a-fA-F-]{36})"/.exec(prefix);
    if(found&&ID.test(found[1])&&sha(found[1])===row.id){
      this.remember(row.id,row.signature,found[1]);ids.push(found[1]);
    }
   }
   return ids;
  }catch{return [];}
 }
 async ack(id:string):Promise<boolean>{
  if(!ID.test(id))return false;
  try{const hash=sha(id),removed=await resultSpoolStore.remove('envelope',hash);
   this.index.delete(hash);if(removed)this.counts.acked++;return removed;
  }catch{return false;}
 }
 recordReplay(){this.counts.replayed++;}
}
