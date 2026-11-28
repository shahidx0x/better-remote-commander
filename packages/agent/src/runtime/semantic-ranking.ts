/** Bounded inverted lexical index; field weights + BM25-style IDF.
 * Local only, no new process, embeddings or dependency. */
import {checkCancelled} from '../context.js';
export type RankingChunk={path:string;lineStart:number;lineEnd:number;preview:string;terms:string[];symbols:string[]};
export type Tokenize=(value:string,max?:number)=>string[];
export interface InvertedRanker{postings:Map<string,number[]>;dictionary:string[];chunks:number;estimatedBytes:number}
const MAX_POSTINGS=300_000;
const MAX_BYTES=3*1024*1024;
export function makeRanker(chunks:RankingChunk[],tokens:Tokenize):InvertedRanker|null{
 const postings=new Map<string,number[]>(),paths=new Map<string,string[]>();
 let bytes=0,count=0;
 for(let i=0;i<chunks.length;i++){
  if((i&127)===0)checkCancelled();
  const c=chunks[i],weights=new Map<string,number>();
  const add=(words:string[],weight:number)=>{for(const t of new Set(words))weights.set(t,(weights.get(t)??0)+weight);};
  let pathTerms=paths.get(c.path);
  if(!pathTerms){pathTerms=tokens(c.path,48);paths.set(c.path,pathTerms);}
  add(c.terms,4);add(c.symbols.flatMap(s=>tokens(s,12)),7);add(pathTerms,5);
  for(const [term,weight]of weights){
   let p=postings.get(term);
   if(!p){p=[];postings.set(term,p);bytes+=96+term.length*2;}
   p.push(i*32+weight);bytes+=8;count++;
   if(bytes>MAX_BYTES||count>MAX_POSTINGS)return null;
  }
 }
 return {postings,dictionary:[...postings.keys()].sort(),chunks:chunks.length,estimatedBytes:bytes};
}
function lowerBound(values:string[],key:string){
 let l=0,r=values.length;while(l<r){const m=(l+r)>>>1;if(values[m]<key)l=m+1;else r=m;}return l;
}
export function rankWithIndex<T extends RankingChunk>(index:InvertedRanker,chunks:T[],query:string[],rawQuery:string){
 const score=new Map<number,{value:number;covered:number}>();
 const phrase=rawQuery.trim().toLowerCase();
 const add=(id:number,value:number,exact:boolean)=>{const row=score.get(id)??{value:0,covered:0};row.value+=value;if(exact)row.covered++;score.set(id,row);};
 for(const q of query){
  checkCancelled();
  const list=index.postings.get(q)??[];
  const idf=Math.log(1+(index.chunks-list.length+0.5)/(list.length+0.5));
  for(const packed of list)add(Math.floor(packed/32),(packed%32)*(1+Math.min(3,idf)*0.4),true);
  if(q.length>=3){
   const prefix=new Set<number>();
   for(let k=lowerBound(index.dictionary,q);k<index.dictionary.length&&index.dictionary[k].startsWith(q);k++){
    const t=index.dictionary[k];if(t===q)continue;
    for(const packed of index.postings.get(t)!)prefix.add(Math.floor(packed/32));
   }
   for(const id of prefix)add(id,0.7,false);
  }
 }
 // Exact phrase recall even if a term was excluded from bounded chunk tokens.
 // Only a cheap string check for noncandidates; no repeated tokenization.
 if(query.length&&phrase.length>=4)for(let i=0;i<chunks.length;i++){
  if((i&255)===0)checkCancelled();
  if(chunks[i].preview.toLowerCase().includes(phrase))add(i,12,false);
 }
 return [...score].map(([id,row])=>({chunk:chunks[id],score:row.value+(row.covered===query.length?8:0)}))
  .sort((a,b)=>b.score-a.score||a.chunk.path.localeCompare(b.chunk.path)||a.chunk.lineStart-b.chunk.lineStart);
}
