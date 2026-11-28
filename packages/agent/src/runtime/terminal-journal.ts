/** Encrypted terminal tail, never command arguments or automatic retry.
 * One in-flight publication and one latest pending snapshot per session.
 * Superseded intermediate snapshots never accumulate encryption or disk work.
 */
import {createHash,createCipheriv,createDecipheriv,randomBytes,hkdfSync} from 'node:crypto';
import {loadCredentials,pairingFileRevision} from '../transport/pairing.js';
import {terminalJournalStore} from './bounded-local-store.js';
const ID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_ITEMS=12,MAX_BYTES=8*1024*1024,TTL=24*60*60*1000,MAX_CONTENT=1024*1024;
const MAX_PENDING=32,MAX_PENDING_BYTES=8*1024*1024,MAX_SNAPSHOT_RAM=4*1024*1024;
type JournalState='running'|'completed'|'interrupted';
export interface TerminalSnapshot{
 sessionId:string;pid:number;startedAt:number;endedAt?:number;
 state:JournalState;exitCode:number|null;evictedLines:number;lines:string[];
}
type Envelope={version:1;id:string;iv:string;tag:string;ciphertext:string;storedAt:number};
type PairingKey={revision:string;secret:Buffer};
type Pending={snapshot:TerminalSnapshot;revision:string;estimatedBytes:number;settle:(ok:boolean)=>void};
const sha=(data:string|Buffer)=>createHash('sha256').update(data).digest('hex');
const enabled=()=>process.env.BRC_TERMINAL_JOURNAL!=='0';
let cachedKey:PairingKey|undefined;
const fingerprints=new Map<string,{signature:string;digest:string;at:number}>();
const terminalStates=new Set<string>();
const metrics={saved:0,loaded:0,skipped:0,errors:0,pruned:0,superseded:0,queueRejected:0,finalRejected:0,keyDerivations:0,keyHits:0,unchanged:0,serialized:0};
function clearKey(){
 cachedKey?.secret.fill(0);cachedKey=undefined;fingerprints.clear();terminalStates.clear();
}
function key():PairingKey|null{
 const revision=enabled()?pairingFileRevision():null;
 if(!revision){clearKey();return null;}
 if(cachedKey?.revision===revision){metrics.keyHits++;return cachedKey;}
 clearKey();
 const creds=loadCredentials();
 if(!creds?.deviceToken||!creds.deviceId||pairingFileRevision()!==revision)return null;
 cachedKey={revision,secret:Buffer.from(hkdfSync('sha256',Buffer.from(creds.deviceToken,'utf8'),
  Buffer.from('brc-terminal-journal-v1'),Buffer.from(creds.deviceId+'\0'+creds.relayUrl),32))};
 metrics.keyDerivations++;return cachedKey;
}
const pending=new Map<string,Pending>();
let pendingBytes=0,draining:Promise<void>|undefined;
function removePending(id:string){
 const item=pending.get(id);
 if(item){pending.delete(id);pendingBytes-=item.estimatedBytes;}
 return item;
}
export function terminalJournalStatus(){return {enabled:!!key(),encryptedAtRest:true,
 retentionHours:24,maxSessions:MAX_ITEMS,maxDiskBytes:MAX_BYTES,
 maxPerSessionPlaintextBytes:MAX_CONTENT,storesCommandArguments:false,
 outputStoredOnlyWithExistingPairing:true,automaticProcessRetry:false,
 pendingSnapshots:pending.size,pendingEstimatedBytes:pendingBytes,maxPendingSnapshots:MAX_PENDING,maxPendingEstimatedBytes:MAX_PENDING_BYTES,
 storage:terminalJournalStore.telemetry(),...metrics};}
/** Copy at most a bounded latest tail before enqueueing. Each string is
 * immutable. Oversized oldest complete lines count as evicted. */
function freeze(s:TerminalSnapshot){
 const lines:string[]=[];let estimate=512,from=s.lines.length;
 for(let i=s.lines.length-1;i>=0&&lines.length<200_000;i--){
  const line=s.lines[i];if(typeof line!=='string')break;
  const bytes=32+line.length*2;
  if(estimate+bytes>MAX_SNAPSHOT_RAM)break;
  lines.push(line);estimate+=bytes;from=i;
 }
 return {snapshot:{sessionId:s.sessionId,pid:s.pid,startedAt:s.startedAt,endedAt:s.endedAt,
  state:s.state,exitCode:s.exitCode,evictedLines:s.evictedLines+from,lines:lines.reverse()},estimatedBytes:estimate};
}
/** Serialize each retained line once. Reserve a small bounded header margin
 * and count actual UTF-8 bytes, including escaping and line separators. */
function encode(s:TerminalSnapshot){
 let bytes=0,from=s.lines.length;const parts:string[]=[];
 for(let i=s.lines.length-1;i>=0;i--){
  const encoded=JSON.stringify(s.lines[i]),n=Buffer.byteLength(encoded,'utf8')+(parts.length?1:0);
  if(bytes+n>MAX_CONTENT-1024)break;
  parts.push(encoded);bytes+=n;from=i;
 }
 const header=JSON.stringify({...s,evictedLines:s.evictedLines+from,lines:[]});
 const result=Buffer.from(header.slice(0,-2)+parts.reverse().join(',')+']}','utf8');
 metrics.serialized++;return result;
}
async function publish(item:Pending):Promise<boolean>{
 const s=item.snapshot,secret=key();
 if(!secret||secret.revision!==item.revision){metrics.skipped++;return false;}
 const hash=sha(s.sessionId),plain=encode(s);
 if(plain.length>MAX_CONTENT){metrics.skipped++;return false;}
 const digest=sha(plain),previous=fingerprints.get(hash);
 if(s.state==='running'&&previous?.digest===digest&&Date.now()-previous.at<5000){
  const current=await terminalJournalStore.getMetadata('envelope',hash);
  if(current?.signature===previous.signature&&key()?.revision===item.revision){metrics.unchanged++;return true;}
 }
 // Check pairing again after any metadata I/O. Never encrypt output from a
 // previous pairing under a new key.
 const current=key();
 if(!current||current.revision!==item.revision){metrics.skipped++;return false;}
 const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',current.secret,iv);
 cipher.setAAD(Buffer.from(s.sessionId));
 const encrypted=Buffer.concat([cipher.update(plain),cipher.final()]);
 const row:Envelope={version:1,id:s.sessionId,storedAt:Date.now(),iv:iv.toString('base64url'),
  tag:cipher.getAuthTag().toString('base64url'),ciphertext:encrypted.toString('base64url')};
 const publication=await terminalJournalStore.put('envelope',hash,row,{keep:MAX_ITEMS});
 fingerprints.delete(hash);fingerprints.set(hash,{signature:publication.metadata.signature,digest,at:Date.now()});
 while(fingerprints.size>32)fingerprints.delete(fingerprints.keys().next().value!);
 metrics.saved++;metrics.pruned+=publication.pruned;return true;
}
function pump(){
 if(draining)return;
 const work=Promise.resolve().then(async()=>{
  while(pending.size){
   // Completion/interruption snapshots take precedence over running tails.
   let id=pending.keys().next().value!;
   for(const [candidate,item]of pending)if(item.snapshot.state!=='running'){id=candidate;break;}
   const item=removePending(id)!;
   let ok=false;try{ok=await publish(item);}catch{metrics.errors++;}
   if(!ok&&item.snapshot.state!=='running')metrics.finalRejected++;
   item.settle(ok);
  }
 }).finally(()=>{if(draining===work)draining=undefined;if(pending.size)pump();});
 draining=work;
}
export async function saveTerminalSnapshot(snapshot:TerminalSnapshot):Promise<boolean>{
 if(!ID.test(snapshot.sessionId)||!Number.isSafeInteger(snapshot.pid)||snapshot.pid<=0||
  !Number.isFinite(snapshot.startedAt)||!Number.isSafeInteger(snapshot.evictedLines)||snapshot.evictedLines<0||
  !['running','completed','interrupted'].includes(snapshot.state)||!Array.isArray(snapshot.lines))return false;
 const secret=key();
 if(!secret){metrics.skipped++;return false;}
 const id=snapshot.sessionId,final=snapshot.state!=='running';
 if(!final&&terminalStates.has(id)){metrics.superseded++;return false;}
 const frozen=freeze(snapshot),older=removePending(id);
 if(older){older.settle(false);metrics.superseded++;}
 if(final){
  terminalStates.add(id);while(terminalStates.size>128)terminalStates.delete(terminalStates.keys().next().value!);
  // Prefer terminal states to unrelated intermediate tails under pressure.
  for(const [other,item]of pending){
   if(pending.size<MAX_PENDING&&pendingBytes+frozen.estimatedBytes<=MAX_PENDING_BYTES)break;
   if(item.snapshot.state==='running'){removePending(other)?.settle(false);metrics.superseded++;}
  }
 }
 if(pending.size>=MAX_PENDING||pendingBytes+frozen.estimatedBytes>MAX_PENDING_BYTES){
  metrics.queueRejected++;if(final)metrics.finalRejected++;return false;
 }
 return new Promise<boolean>(settle=>{
  pending.set(id,{...frozen,revision:secret.revision,settle});pendingBytes+=frozen.estimatedBytes;pump();
 });
}
export async function loadTerminalSnapshot(id:string):Promise<TerminalSnapshot|null>{
 if(!ID.test(id))return null;
 const before=key();if(!before)return null;
 try{
  if(!await terminalJournalStore.exists())return null;
  const snap=await terminalJournalStore.getSnapshot<Envelope>('envelope',sha(id));
  if(!snap||Date.now()-snap.metadata.mtimeMs>TTL)return null;
  const current=key();if(!current||current.revision!==before.revision)return null;
  const row=snap.value;if(row.version!==1||row.id!==id||typeof row.ciphertext!=='string')return null;
  const iv=Buffer.from(row.iv,'base64url'),tag=Buffer.from(row.tag,'base64url');
  if(iv.length!==12||tag.length!==16)return null;
  const decipher=createDecipheriv('aes-256-gcm',current.secret,iv);
  decipher.setAAD(Buffer.from(id));decipher.setAuthTag(tag);
  const body=Buffer.concat([decipher.update(Buffer.from(row.ciphertext,'base64url')),decipher.final()]);
  if(body.length>MAX_CONTENT)return null;
  const value=JSON.parse(body.toString('utf8')) as TerminalSnapshot;
  if(value.sessionId!==id||!Array.isArray(value.lines)||value.lines.length>200_000||
    !value.lines.every(l=>typeof l==='string')||!Number.isSafeInteger(value.evictedLines)||!Number.isSafeInteger(value.pid)||
    !['running','completed','interrupted'].includes(value.state))return null;
  metrics.loaded++;return {...value,state:value.state==='running'?'interrupted':value.state};
 }catch{metrics.errors++;return null;}
}
export async function flushTerminalJournal(){while(draining)await draining;}
