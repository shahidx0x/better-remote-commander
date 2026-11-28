/** Task-oriented, graded-fidelity retrieval from the existing bounded RAM graph.
 * No embeddings, autonomous actions, new database or persistent context cache.
 * File/import edges and test-name matches are candidates, not call/coverage proof.
 */
import path from 'node:path';
import {codeGraph,type GraphNode} from './code-graph.js';
import {taskTerms,taskMatch} from './context-reuse.js';
import {projectPath,slash,sensitive,textFile} from './workspace.js';
import {checkCancelled} from '../context.js';

const VOCAB=[
 ['auth','authentication','authenticate','login','signin','session','credential'],
 ['upload','attachment','multipart','filetransfer'],
 ['payment','checkout','billing','invoice'],
 ['database','db','repository','persistence','storage'],
 ['error','exception','failure','fault'],
 ['permission','authorization','access','acl'],
 ['cache','memoization','memoize'],
 ['delete','remove','destroy'],
 ['update','edit','modify'],
 ['test','spec','fixture'],
];
const isTest=(name:string)=>/(^|\/)(?:tests?|__tests__|specs?)(\/|$)|(?:[._-](?:test|spec|tests)|Test|Tests|Spec)\.[^/]+$|(^|\/)test_[^/]+$/i.test(name);
const isGenerated=(name:string)=>/(^|\/)(?:generated|__generated__|dist|build)(\/|$)|\.(?:generated|g|freezed|min)\.[^/]+$/i.test(name);
function stem(file:string){return path.posix.basename(file).replace(/\.[^.]+$/,'').replace(/^(?:test[_-])/i,'').replace(/(?:[._-]?(?:tests?|spec))$/i,'').toLowerCase();}
function expandTerms(terms:string[]){
 const extra=new Set<string>();
 for(const group of VOCAB)if(group.some(w=>terms.includes(w)))for(const w of group)if(!terms.includes(w))extra.add(w);
 return [...extra].slice(0,20);
}
function matching(value:string,terms:string[],extra:string[]){
 return taskMatch(value,terms)*4+taskMatch(value,extra);
}
type Input={root:string;focus?:string;query:string;maxFiles:number;maxChars:number;estimate:boolean;seedLimit:number;project:unknown;instructions:unknown[];warnings:unknown[]};
export async function gradedContext(a:Input):Promise<Record<string,unknown>>{
 const g=await codeGraph.get(a.root,a.maxFiles,a.focus);
 const focused=a.focus?slash(path.relative(a.root,await projectPath(a.root,a.focus))):undefined;
 const terms=taskTerms(a.query),extra=expandTerms(terms);
 const ranked=[...g.nodes.values()].filter(n=>!sensitive(n.file)).map(node=>{
  const symbols=node.symbols.map(s=>({s,score:matching(s.qualifiedName,terms,extra)}))
    .sort((x,y)=>y.score-x.score||x.s.line-y.s.line);
  const relevance=matching(node.file,terms,extra)*3+(symbols[0]?.score??0)*2;
  const score=(node.file===focused?100000:0)+relevance*(isGenerated(node.file)?0.25:isTest(node.file)&&!terms.includes('test')&&!terms.includes('spec')?0.55:1);
  return {node,symbols,relevance,score};
 }).filter(r=>r.node.file===focused||r.relevance>0)
   .sort((x,y)=>y.score-x.score||x.node.file.localeCompare(y.node.file));
 const seedRows=ranked.slice(0,a.seedLimit);
 const seeds=new Set(seedRows.map(r=>r.node.file));
 const neighbors:{file:string;relation:string;seed:string;confidence:string}[]=[];
 const tests=new Map<string,{file:string;reason:string}>();
 const seen=new Set<string>();
 let neighborTotal=0;
 // One scan of bounded graph edges, retaining only direct neighbors.
 for(const e of g.edges){
  const inFrom=seeds.has(e.from),inTo=seeds.has(e.to);
  if(!inFrom&&!inTo)continue;
  const rows=[...(inFrom?[{file:e.to,relation:'dependency',seed:e.from,confidence:e.confidence}]:[]),
    ...(inTo?[{file:e.from,relation:'importer',seed:e.to,confidence:e.confidence}]:[])];
  for(const row of rows){
   if(sensitive(row.file))continue;
   if(isTest(row.file)&&!tests.has(row.file))tests.set(row.file,{file:row.file,reason:'direct import relationship candidate'});
   if(seeds.has(row.file))continue;
   const key=JSON.stringify([row.file,row.relation,row.seed]);if(seen.has(key))continue;
   seen.add(key);neighborTotal++;
   if(neighbors.length<64)neighbors.push(row);
  }
 }
 // A bounded second reverse-import hop finds integration tests that import
 // a wrapper/service rather than the focus source directly. No extra graph
 // build or test execution; all results remain heuristic candidates.
 const directImporters=new Set(neighbors.filter(n=>n.relation==='importer').map(n=>n.file));
 for(const e of g.edges){
  if(tests.size>=64)break;
  if(directImporters.has(e.to)&&isTest(e.from)&&!sensitive(e.from)&&!tests.has(e.from))
   tests.set(e.from,{file:e.from,reason:'two-hop importer candidate (via '+e.to+')'});
 }
 const stems=new Set(seedRows.map(r=>stem(r.node.file)).filter(s=>s.length>=3));
 for(const node of g.nodes.values()){
  if(!sensitive(node.file)&&isTest(node.file)&&(seeds.has(node.file)||stems.has(stem(node.file)))&&!tests.has(node.file))
   tests.set(node.file,{file:node.file,reason:'test filename candidate'});
 }
 neighbors.sort((x,y)=>Number(y.relation==='importer')-Number(x.relation==='importer')||x.file.localeCompare(y.file)||x.seed.localeCompare(y.seed));
 const out:{[key:string]:unknown}={
  root:a.root,mode:'graded',query:a.query,focus:a.focus,estimate:a.estimate,project:a.project,
  instructions:[...a.instructions],warnings:[...a.warnings],graphStale:g.dirty,partial:g.partial||g.dirty,
  workingSet:[],sources:[],neighbors:[],candidateTests:[],
  coverage:{indexedFiles:g.nodes.size,matchedFiles:ranked.length,seeds:seedRows.length,sourceReads:0,sourcePages:0,neighborCandidates:neighborTotal,testCandidates:tests.size},
  note:'Exact focus pages when fresh; nearby files are indexed references. Import edges and filename tests are candidates, not proven callers or coverage. No candidates does not prove no affected files/tests. Re-read current SHA before edits.',
  next:'Use read_code_file with root + relative file and offset=startLine-1 for more source; run agreed project checks.',
 };
 const workingSet=out.workingSet as unknown[],sources=out.sources as unknown[],neighborRows=out.neighbors as unknown[],candidateTests=out.candidateTests as unknown[],warnings=out.warnings as unknown[],instructions=out.instructions as unknown[];
 const coverage=out.coverage as {sourceReads:number;sourcePages:number};
 const size=()=>JSON.stringify(out).length;
 const cap=a.maxChars-200; // receipt, counters and final flags
 while(size()>Math.floor(cap*.4)&&instructions.length){instructions.pop();out.partial=true;}
 while(size()>Math.floor(cap*.5)&&warnings.length){warnings.pop();out.partial=true;}
 function add(arr:unknown[],row:unknown,limit=cap){
  arr.push(row);if(size()<=limit)return true;
  arr.pop();out.partial=true;return false;
 }
 if(!ranked.length){
  out.partial=true;
  add(warnings,'No task or focus match in the bounded graph. Narrow the query or use start_search for exact content.');
 }
 if(ranked.length>seedRows.length)out.partial=true;
 const accepted:typeof seedRows=[];
 for(const r of seedRows){
  const selected=r.symbols.filter(s=>s.score>0).slice(0,3);
  const syms=(selected.length?selected:r.symbols.slice(0,1)).map(({s})=>[s.qualifiedName,s.line,s.endLine,s.kind]);
  if(add(workingSet,{file:r.node.file,score:Math.round(r.score),indexSha256:r.node.sha256,symbols:syms},Math.floor(cap*.52)))accepted.push(r);
 }
 // Reserve source budget before adding neighbors, so the main target remains visible.
 if(a.estimate){
  out.estimateDetails={sourceReadsPlanned:accepted.length,maxResponseChars:a.maxChars,
    note:'Upper character budget, not exact tokens. Skips fresh source page reads; a cold graph can still index files.'};
 }else for(const r of accepted){
  checkCancelled();
  if(cap-size()<650){out.partial=true;break;}
  const node:GraphNode=r.node;
  try{
   coverage.sourceReads++;
   const fresh=await textFile(await projectPath(a.root,node.file),1024*1024);
   if(fresh.sha256!==node.sha256){
    out.graphStale=true;out.partial=true;
    add(warnings,{file:node.file,code:'GRAPH_SOURCE_CHANGED',note:'Read current source and refresh graph before using indexed line references.'});
    continue;
   }
   const lines=fresh.text.split('\n');
   const best=r.symbols.find(x=>x.score>0)?.s??r.symbols[0]?.s;
   const start=Math.max(1,best?.line??1),targetEnd=Math.min(lines.length,Math.max(start,best?.endLine??start+24)),end=Math.min(targetEnd,start+59);
   const remaining=Math.min(3500,Math.max(0,Math.floor((cap-size()-Math.max(300,Math.floor(cap*.15)))/Math.max(1,accepted.length-sources.length))));
   const chosen:string[]=[];let chars=0;
   for(let n=start;n<=end;n++){
    const line=lines[n-1],inc=JSON.stringify(line).length+2;
    if(chars+inc>remaining)break;
    chars+=inc;chosen.push(line);
   }
   if(!chosen.length){out.partial=true;add(warnings,{file:node.file,code:'SOURCE_PAGE_BUDGET',startLine:start});continue;}
   const endLine=start+chosen.length-1;
   const row={file:node.file,sha256:fresh.sha256,startLine:start,endLine,text:chosen.join('\n'),truncated:endLine<targetEnd,
    ...(endLine<targetEnd?{next:{tool:'read_code_file',args:{path:fresh.path,offset:endLine,length:Math.min(60,targetEnd-endLine)}}}:{})};
   if(add(sources,row)){coverage.sourcePages++;if(row.truncated)out.partial=true;}
  }catch(e){checkCancelled();out.partial=true;add(warnings,{file:node.file,code:'SOURCE_UNAVAILABLE',message:(e as Error).message.slice(0,150)});}
 }
 for(const row of [...tests.values()].sort((x,y)=>x.file.localeCompare(y.file)).slice(0,12))if(!add(candidateTests,row))break;
 for(const row of neighbors.slice(0,16))if(!add(neighborRows,row))break;
 if(candidateTests.length<tests.size||neighborRows.length<neighborTotal)out.partial=true;
 if(!a.estimate&&sources.length<accepted.length)out.partial=true;
 return out;
}
