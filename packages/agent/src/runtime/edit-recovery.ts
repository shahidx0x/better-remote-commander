/** Diagnostic-only exact source windows. Never authorizes a fuzzy edit. */
import {checkCancelled} from '../context.js';

export function recoverEditAnchor(content:string,wanted:string,actual:number){
 // Only the inspected diagnostic prefix and at most 80 following lines
 // are needed. Do not allocate an unbounded full-file line array on failure.
 const lines=content.split('\n',100080);
 const anchor=wanted.split('\n',81).map(s=>s.trim());
 const meaningful=anchor.map((s,i)=>({s,i})).filter(x=>x.s.length>=4).sort((a,b)=>b.s.length-a.s.length);
 const probe=meaningful[0]??{s:anchor.find(s=>s.length>0)??'',i:0};
 const windows:{startLine:number;endLine:number;text:string;truncated:boolean}[]=[];
 const candidates:number[]=[];
 const exactStarts:number[]=[];
 // Limit the diagnostic work; if the scan is partial, never claim uniqueness.
 const lineLimit=Math.min(lines.length,100_000);
 let truncatedScan=lines.length>lineLimit;
 let matches=0;
 const seen=new Set<number>();
 if(probe.s)for(let i=0;i<lineLimit;i++){
   if((i&2047)===0)checkCancelled();
   if(!lines[i].includes(probe.s))continue;
   const start=Math.max(0,i-probe.i);
   if(seen.has(start))continue;
   seen.add(start);
   if(anchor.length<=80&&start+anchor.length<=lines.length&&anchor.every((s,j)=>s===lines[start+j].trim())){
     matches++;
     if(exactStarts.length<5)exactStarts.push(start);
   }
   if(candidates.length<5)candidates.push(start);
   if(seen.size>=256){truncatedScan=true;break;}
 }
 const chosen=[...new Set([...exactStarts,...candidates])].slice(0,3);
 let budget=4200;
 for(const start of chosen){
   const from=Math.max(0,start-3),to=Math.min(lines.length,start+Math.max(6,Math.min(24,anchor.length))+3);
   const selected:string[]=[];let used=0;
   for(let n=from;n<to;n++){
     const len=lines[n].length+(selected.length?1:0);
     if(used+len>Math.min(1800,budget))break;
     used+=len;selected.push(lines[n]);
   }
   if(!selected.length)continue;
   windows.push({startLine:from+1,endLine:from+selected.length,text:selected.join('\n'),truncated:from+selected.length<to});
   budget-=used;
 }
 // This is a literal current-source anchor, not a proposed replacement. The
 // caller must verify its intended semantics and adjust replacement indentation.
 const start=exactStarts[0];
 const exactCandidate=matches===1&&!truncatedScan&&actual===0&&start!==undefined&&anchor.length<=80
   ?lines.slice(start,start+anchor.length).join('\n'):undefined;
 return {candidateLines:[...new Set([...exactStarts,...candidates])].slice(0,5).map(n=>n+1),
   candidateWindows:windows,diagnostic:actual>0?'ANCHOR_COUNT_MISMATCH':matches?'ANCHOR_WHITESPACE_CANDIDATE':'ANCHOR_NOT_FOUND',
   scanIncomplete:truncatedScan,
   ...(exactCandidate&&exactCandidate.length<=2000?{currentAnchor:exactCandidate,anchorStartLine:start+1}:{}),
   note:'Exact current-file context only. No approximate edits, no automatic retry; preceding hunks in the rejected batch are not committed.'};
}
