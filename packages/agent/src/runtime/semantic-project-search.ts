/** Bounded local hybrid semantic/lexical source index.
 * The cache is local-only, excludes sensitive/binary/dependency paths, and is
 * globally capped at 64 MiB by semanticCacheStore with oldest-first eviction.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {rootPath,listProjectFiles,projectPath,sensitive,inside,slash} from './workspace.js';
import {sourceCandidate} from './languages.js';
import {readBounded,decodeCode,sha256} from './file-safety.js';
import {checkCancelled} from '../context.js';
import {AgentError} from './errors.js';
import {semanticCacheStore} from './bounded-local-store.js';
import {makeRanker,rankWithIndex,type InvertedRanker} from './semantic-ranking.js';

const VERSION=1;
const MAX_FILES=1600;
const MAX_SOURCE_BYTES=24*1024*1024;
const MAX_FILE_BYTES=512*1024;
const MAX_CHUNKS=7000;
const CHUNK_LINES=32;
const OVERLAP_LINES=6;
const MAX_PREVIEW=1200;
const MAX_TERMS=96;
const MAX_RECORD_TARGET=18*1024*1024;
const FRESH_MS=5*60_000;

const STOP=new Set([
  'the','and','for','with','from','this','that','into','return','const','let','var',
  'function','async','await','class','interface','type','import','export','default',
  'true','false','null','undefined','new','string','number','boolean','object','void',
  'public','private','protected','static','get','set','use','using','where','when',
  'what','why','how','does','have','has','are','was','were','then','than','not',
]);

interface Chunk {
  path:string;
  lineStart:number;
  lineEnd:number;
  preview:string;
  terms:string[];
  symbols:string[];
}
interface FileDigest{sha256:string;canonical:string;signature:string}
interface SemanticRecord {
  version:1;
  root:string;
  builtAt:number;
  accessedAt:number;
  files:number;
  sourceBytes:number;
  truncated:boolean;
  chunks:Chunk[];
  fileDigests?:Record<string,FileDigest>;
  refreshStats?:{sourceReads:number;reindexedFiles:number;reusedByHash:number;reusedByMetadata:number};
}
const HOT_TTL=30_000;
const HOT_RECORD_LIMIT=4*1024*1024;
let invalidatedAfter=0;
const scopedChanges=new Map<string,number>();
const MAX_SCOPED_CHANGES=128;
// One bounded warm record; never duplicate its source text in the ranker.
let hot:{record:SemanticRecord;ranker:InvertedRanker|null;loadedAt:number;bytes:number}|undefined;
let hotHits=0;
let diskLoads=0;

function keyFor(root:string){
  return createHash('sha256').update(process.platform==='win32'?root.toLowerCase():root).digest('hex');
}
function splitCamel(value:string){
  return value.replace(/([a-z0-9])([A-Z])/g,'$1 $2').replace(/[_\-.\/\\:]+/g,' ');
}
function tokens(text:string,max=MAX_TERMS):string[]{
  const cleaned=splitCamel(text)
    .replace(/(['"`])(?:\\.|(?!\1).){24,}\1/g,' ')
    .toLowerCase();
  const out:string[]=[];
  const seen=new Set<string>();
  for(const raw of cleaned.match(/[a-z][a-z0-9]{1,39}/g)??[]){
    if(STOP.has(raw)||seen.has(raw))continue;
    seen.add(raw);out.push(raw);
    if(out.length>=max)break;
  }
  return out;
}
function symbols(text:string):string[]{
  const out:string[]=[];
  const seen=new Set<string>();
  const patterns=[
    /\b(?:class|interface|type|enum|function|def|fn|func|struct|trait|record)\s+([A-Za-z_$][\w$]*)/g,
    /\b(?:const|let|var|final|val)\s+([A-Za-z_$][\w$]*)\s*[=:]/g,
    /\b([A-Za-z_$][\w$]{2,})\s*\([^\n)]{0,160}\)\s*(?:=>|\{|:)/g,
  ];
  for(const re of patterns){
    let match:RegExpExecArray|null;
    while((match=re.exec(text))&&out.length<24){
      const name=match[1];
      if(!seen.has(name)){seen.add(name);out.push(name);}
    }
  }
  return out;
}
function normalizePreview(text:string):string{
  const value=text.replace(/\r/g,'').trim();
  return value.length<=MAX_PREVIEW?value:value.slice(0,MAX_PREVIEW)+'\n…';
}
function scoreChunk(chunk:Chunk,query:string[],rawQuery:string):number{
  if(!query.length)return 0;
  const termSet=new Set(chunk.terms);
  const symbolTokens=new Set(chunk.symbols.flatMap(s=>tokens(s,12)));
  const pathTokens=new Set(tokens(chunk.path,48));
  let score=0;
  for(const q of query){
    if(termSet.has(q))score+=4;
    if(symbolTokens.has(q))score+=7;
    if(pathTokens.has(q))score+=5;
    for(const term of chunk.terms){
      if(term!==q&&term.startsWith(q)&&q.length>=3){score+=0.7;break;}
    }
  }
  const lower=chunk.preview.toLowerCase();
  const phrase=rawQuery.trim().toLowerCase();
  if(phrase.length>=4&&lower.includes(phrase))score+=12;
  if(query.every(q=>termSet.has(q)||symbolTokens.has(q)||pathTokens.has(q)))score+=8;
  return score;
}
async function fitRecord(record:SemanticRecord):Promise<SemanticRecord>{
  let encoded=Buffer.byteLength(JSON.stringify(record),'utf8');
  while(encoded>MAX_RECORD_TARGET&&record.chunks.length>100){
    record.chunks.length=Math.max(100,Math.floor(record.chunks.length*0.82));
    record.truncated=true;
    encoded=Buffer.byteLength(JSON.stringify(record),'utf8');
  }
  if(encoded>MAX_RECORD_TARGET)
    throw new AgentError('SEMANTIC_INDEX_TOO_LARGE','Semantic index could not fit the bounded local cache; narrow the project root.');
  return record;
}
function statSignature(st:import('node:fs').Stats){
  return [st.dev,st.ino,st.size,st.mtimeMs,st.ctimeMs].join(':');
}
function scopeKey(p:string){const abs=path.resolve(p);return process.platform==='win32'?abs.toLowerCase():abs;}
function scopedDirty(record:SemanticRecord){
  return [...scopedChanges].filter(([file,at])=>at>=record.builtAt&&inside(scopeKey(record.root),file)).map(([file])=>file);
}
function invalidated(record:SemanticRecord){return record.builtAt<=invalidatedAfter||scopedDirty(record).length>0;}
async function build(rawRoot:string,previous?:SemanticRecord,metadataReuse=false):Promise<SemanticRecord>{
  const startedAt=Date.now();
  const root=await rootPath(rawRoot);
  const listing=await listProjectFiles(root,MAX_FILES,{fresh:true});
  const chunks:Chunk[]=[];
  const fileDigests:Record<string,FileDigest>=Object.create(null);
  const prior=previous&&!previous.truncated&&previous.fileDigests?previous:undefined;
  const priorChunks=new Map<string,Chunk[]>();
  if(prior)for(const c of prior.chunks){const list=priorChunks.get(c.path);if(list)list.push(c);else priorChunks.set(c.path,[c]);}
  const dirty=new Set(prior?scopedDirty(prior):[]);
  const refreshStats={sourceReads:0,reindexedFiles:0,reusedByHash:0,reusedByMetadata:0};
  let sourceBytes=0,files=0,truncated=listing.truncated;
  for(const relative of listing.files){
    checkCancelled();
    if(chunks.length>=MAX_CHUNKS||sourceBytes>=MAX_SOURCE_BYTES){truncated=true;break;}
    if(sensitive(relative)||!sourceCandidate(relative))continue;
    let file:string;
    let stat:import('node:fs').Stats;
    try{file=await projectPath(root,relative);stat=await fs.stat(file);}catch{checkCancelled();truncated=true;continue;}
    if(sensitive(file)||!stat.isFile()||stat.size===0||stat.size>MAX_FILE_BYTES)continue;
    const name=slash(relative),signature=statSignature(stat);
    const old=prior&&Object.hasOwn(prior.fileDigests!,name)?prior.fileDigests![name]:undefined;
    let data:Buffer|undefined,digest:string,rows:Chunk[];
    const canSkip=metadataReuse&&old&&old.signature===signature&&old.canonical===scopeKey(file)&&!dirty.has(scopeKey(file))&&!dirty.has(scopeKey(path.resolve(root,relative)));
    if(canSkip){
      // Discovery-only: known scoped edits plus unchanged file identity.
      // Explicit/uncertain refresh still checks every raw SHA-256.
      digest=old.sha256;rows=priorChunks.get(name)??[];
      refreshStats.reusedByMetadata++;
    }else{
      try{data=await readBounded(file,MAX_FILE_BYTES);refreshStats.sourceReads++;}catch{checkCancelled();truncated=true;continue;}
      digest=sha256(data);
      if(old?.sha256===digest){
        rows=priorChunks.get(name)??[];refreshStats.reusedByHash++;
      }else{
        let text:string;
        try{text=decodeCode(data);}catch{truncated=true;continue;}
        rows=[];
        const lines=text.split(/\r?\n/),step=Math.max(1,CHUNK_LINES-OVERLAP_LINES);
        for(let start=0;start<lines.length;start+=step){
          if(rows.length>=MAX_CHUNKS){truncated=true;break;}
          const end=Math.min(lines.length,start+CHUNK_LINES);
          const body=lines.slice(start,end).join('\n'),chunkTerms=tokens(body),syms=symbols(body);
          if(chunkTerms.length||syms.length)rows.push({path:name,lineStart:start+1,lineEnd:end,preview:normalizePreview(body),terms:chunkTerms,symbols:syms});
          if(end===lines.length)break;
        }
        refreshStats.reindexedFiles++;
      }
    }
    const length=data?.length??stat.size;
    if(sourceBytes+length>MAX_SOURCE_BYTES){truncated=true;break;}
    const room=MAX_CHUNKS-chunks.length;
    if(rows.length>room){chunks.push(...rows.slice(0,room));truncated=true;break;}
    chunks.push(...rows);sourceBytes+=length;files++;
    // A changing stat during a read must not be eligible for metadata reuse.
    const verifiedSignature=data?await fs.stat(file).then(st=>statSignature(st)===signature?signature:'').catch(()=>''):signature;
    fileDigests[name]={sha256:digest,canonical:scopeKey(file),signature:verifiedSignature};
  }
  return fitRecord({version:VERSION,root,builtAt:startedAt,accessedAt:Date.now(),files,sourceBytes,truncated,chunks,fileDigests,refreshStats});
}
async function load(rawRoot:string,refresh=false):Promise<{record:SemanticRecord;rebuilt:boolean;ranker:InvertedRanker|null;ramHit:boolean}>{
  const root=await rootPath(rawRoot),id=keyFor(root),now=Date.now();
  if(hot&&now-hot.loadedAt>HOT_TTL)hot=undefined;
  const warm=hot?.record.root===root?hot:undefined;
  if(!refresh&&warm&&!invalidated(warm.record)&&now-warm.record.builtAt<=FRESH_MS){
    hotHits++;return {record:warm.record,rebuilt:false,ranker:warm.ranker,ramHit:true};
  }
  let record=warm?.record??await semanticCacheStore.get<SemanticRecord>('project',id);
  if(record&&!warm)diskLoads++;
  const compatible=record?.version===VERSION&&record.root===root&&Array.isArray(record.chunks);
  const valid=compatible&&!refresh&&!invalidated(record!)&&now-record!.builtAt<=FRESH_MS;
  let rebuilt=false;
  if(!valid){
    const prior=compatible?record!:undefined;
    const scopedOnly=!!prior&&!refresh&&prior.builtAt>invalidatedAfter&&now-prior.builtAt<=FRESH_MS&&scopedDirty(prior).length>0;
    record=await build(root,prior,scopedOnly);
    await semanticCacheStore.put('project',id,record);
    rebuilt=true;
  }
  const value=record!;
  value.accessedAt=Date.now();
  let ranker:InvertedRanker|null=null;
  const bytes=Buffer.byteLength(JSON.stringify(value),'utf8');
  if(bytes<=HOT_RECORD_LIMIT&&!invalidated(value)){
    ranker=makeRanker(value.chunks,tokens);
    hot={record:value,ranker,loadedAt:Date.now(),bytes};
  }
  return {record:value,rebuilt,ranker,ramHit:false};
}

export async function semanticProjectSearch(args:{
  path:string;query:string;limit?:number;offset?:number;preview_chars?:number;include_preview?:boolean;refresh?:boolean;
}){
  if(typeof args.query!=='string'||args.query.trim().length<2||args.query.length>500)
    throw new AgentError('INVALID_ARGUMENT','semantic search query must be 2-500 characters.');
  const limit=Math.max(1,Math.min(30,args.limit??10));
  const offset=Math.max(0,Math.min(MAX_CHUNKS-1,Math.trunc(args.offset??0)));
  const previewChars=Math.max(80,Math.min(MAX_PREVIEW,Math.trunc(args.preview_chars??500)));
  const includePreview=args.include_preview!==false;
  const {record,rebuilt,ranker,ramHit}=await load(args.path,args.refresh===true);
  const query=tokens(args.query,32);
  const all=ranker?rankWithIndex(ranker,record.chunks,query,args.query):record.chunks.map(chunk=>({chunk,score:scoreChunk(chunk,query,args.query)}))
    .filter(x=>x.score>0)
    .sort((a,b)=>b.score-a.score||a.chunk.path.localeCompare(b.chunk.path)||a.chunk.lineStart-b.chunk.lineStart);
  const totalMatches=all.length;
  const page=all.slice(offset,offset+limit);
  const ranked=[];
  const authorized=new Map<string,boolean>();
  for(const {chunk,score} of page){
    checkCancelled();
    let allowed=authorized.get(chunk.path);
    if(allowed===undefined){
      try{allowed=!sensitive(chunk.path)&&(await fs.stat(await projectPath(record.root,chunk.path))).isFile();}
      catch{checkCancelled();allowed=false;}
      authorized.set(chunk.path,allowed);
    }
    if(!allowed)continue;
    ranked.push({path:chunk.path,lineStart:chunk.lineStart,lineEnd:chunk.lineEnd,
      score:Math.round(score*100)/100,symbols:chunk.symbols.slice(0,12),
      ...(includePreview?{preview:chunk.preview.length<=previewChars?chunk.preview:chunk.preview.slice(0,previewChars)+'\n…'}:{})});
  }
  const nextOffset=offset+page.length;
  const hasMore=nextOffset<totalMatches;
  return {
    root:record.root,query:args.query,results:ranked,
    page:{offset,limit,returned:ranked.length,totalMatches,nextOffset:hasMore?nextOffset:null,hasMore,
      previewChars,includePreview,unavailable:page.length-ranked.length},
    continuation:hasMore?{
      stayInCodeMode:true,directFallbackRecommended:false,
      next:{path:record.root,query:args.query,offset:nextOffset,limit,preview_chars:previewChars,include_preview:includePreview},
      note:'Fetch the next semantic page or narrow the query inside Code Mode. Large discovery output is not a reason to switch to direct fallback tools.'
    }:null,
    index:{
      rebuilt,ramHit,ranking:ranker?'inverted-idf':'bounded-scan',builtAt:record.builtAt,files:record.files,chunks:record.chunks.length,
      sourceBytes:record.sourceBytes,truncated:record.truncated,persistent:true,
      cacheLimitBytes:64*1024*1024,...(rebuilt&&record.refreshStats?{refreshStats:record.refreshStats}:{}),
    },
    note:'Local hybrid search uses code symbols, path terms and rarity-weighted lexical ranking when the index fits its RAM budget. Cached previews are not fresh source; use exact source reads before editing. It is not an embedding service or compiler-grade proof.',
  };
}
export function invalidateSemanticProject(file?:string){
  const basename=file?path.basename(file).toLowerCase():'';
  // Directory/ignore/config uncertainty is global. Scoped invalidation is
  // reserved for successful native single-file writes with canonical paths.
  if(!file||!path.isAbsolute(file)||['.gitignore','.ignore','.rgignore','.gitmodules'].includes(basename)||/(?:^|[\\/])\.git(?:[\\/]|$)/i.test(file)||scopedChanges.size>=MAX_SCOPED_CHANGES){
    invalidatedAfter=Math.max(invalidatedAfter,Date.now());scopedChanges.clear();return;
  }
  scopedChanges.set(scopeKey(file),Date.now());
}
export function clearSemanticHotIndex(){hot=undefined;}
export function semanticHotBytes(){return (hot?.bytes??0)*2+(hot?.ranker?.estimatedBytes??0);}
export async function registerSemanticRoot(rawRoot:string){
  return rootPath(rawRoot);
}
export async function semanticSearch(args:{path:string;query:string;limit?:number;offset?:number;preview_chars?:number;include_preview?:boolean;refresh?:boolean}){
  return semanticProjectSearch(args);
}
export async function semanticSearchStatus(){
  const store=await semanticCacheStore.status();
  const records=await semanticCacheStore.list<SemanticRecord>('project',50);
  return {
    store,
    projects:records.map(r=>({
      root:r.value.root,builtAt:r.value.builtAt,files:r.value.files,
      chunks:r.value.chunks?.length??0,sourceBytes:r.value.sourceBytes,
      bytes:r.bytes,truncated:r.value.truncated,
    })),
    freshnessMs:FRESH_MS,maxFilesPerBuild:MAX_FILES,maxChunksPerBuild:MAX_CHUNKS,
    incremental:{scopedChanges:scopedChanges.size,maxScopedChanges:MAX_SCOPED_CHANGES,fullRefreshChecksHashes:true},
    hotIndex:{maxRecords:1,recordLimitBytes:HOT_RECORD_LIMIT,rankerLimitEstimatedBytes:3*1024*1024,ttlMs:HOT_TTL,hits:hotHits,diskLoads,retainedRecordBytes:hot?.bytes??0,rankerEstimatedBytes:hot?.ranker?.estimatedBytes??0},
  };
}
