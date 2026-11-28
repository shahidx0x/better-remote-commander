import type {ToolResult} from 'brc-shared';

/** Compact-by-default text projection for structured MCP results.
 * No source/result data is dropped from structuredContent. This affects only
 * the duplicate human-readable text representation and is disabled by default.
 */
const THRESHOLD=2048,MAX_SUMMARY=640;
export const resultPresentationMode=()=>['legacy','0'].includes(process.env.BRC_RESULT_TEXT_MODE??'')?'legacy':'compact';
export const resultPresentationStatus=()=>({
 mode:resultPresentationMode(),compactAboveChars:THRESHOLD,
 structuredContentPreserved:true,deduplication:resultDeduplicationStatus(),
 compatibility:'compact mode is the default and preserves structuredContent; set BRC_RESULT_TEXT_MODE=legacy for text-only clients.'
});
export function renderResultText(data:Record<string,unknown>,serialized?:string):string{
 if(resultPresentationMode()!=='compact')return JSON.stringify(data,null,2);
 if(data.notModified===true&&typeof data.receipt==='string')return 'NOT MODIFIED | Reuse previous receipt; omit ifNoneMatch for full context.';
 const encoded=serialized??JSON.stringify(data);
 if(encoded.length<=THRESHOLD)return JSON.stringify(data,null,2);
 const keys=Object.keys(data).slice(0,16).map(k=>k.slice(0,42));
 const error=data.error as {code?:unknown;message?:unknown}|undefined;
 const errCode=typeof error?.code==='string'?error.code.slice(0,80):undefined;
 const errText=typeof error?.message==='string'?error.message.slice(0,240):undefined;
 const summary=[
  '[BRC] Full result is available in structuredContent; the duplicate text view is compact.',
  'Fields: '+keys.join(', ')+(Object.keys(data).length>keys.length?' (more)':''),
  'Full structured JSON chars: '+encoded.length,
  ...(errCode?['Error code: '+errCode]:[]),
  ...(errText?['Error: '+errText]:[]),
 ].join('\\n');
 return summary.slice(0,MAX_SUMMARY);
}

/** Custom tools sometimes return the SAME large JSON twice: once as a text
 * block, and again as structuredContent. Compact only a proven exact JSON
 * duplicate. Search/file/log human-readable text stays untouched because its
 * structuredContent commonly contains only pagination metadata.
 *
 * This never changes isError, non-text blocks, schemas, _meta, or the full
 * structured result. Text-only MCP clients can set BRC_RESULT_TEXT_MODE=legacy.
 */
const dedupeStats={inspected:0,rewritten:0,avoidedTextChars:0,whitespaceMatches:0,parseFallbacks:0};
// Exact lexical equality after removing JSON whitespace outside strings.
// Unlike a regex, this cannot remove significant whitespace inside values.
export function sameJsonIgnoringWhitespace(original:string,compact:string){
 let j=0,inString=false,escaped=false;
 for(let i=0;i<original.length;i++){
  const c=original[i];
  if(!inString&&(c===' '||c==='\n'||c==='\r'||c==='\t')){
   // Whitespace inside a number/literal is invalid JSON, not formatting.
   const structural=(v:string|undefined)=>v!==undefined&&'{}[],:'.includes(v);
   if(j>0&&j<compact.length&&!structural(compact[j-1])&&!structural(compact[j]))return false;
   continue;
  }
  if(c!==compact[j++])return false;
  if(inString){if(escaped)escaped=false;else if(c==='\\')escaped=true;else if(c==='"')inString=false;}
  else if(c==='"')inString=true;
 }
 return j===compact.length&&!inString;
}
export function compactDuplicatedToolText<T extends ToolResult>(out:T):T{
 if(resultPresentationMode()!=='compact'||!out.structuredContent||
    out.content?.length!==1)return out;
 const block=out.content[0];
 if(block?.type!=='text'||typeof block.text!=='string')return out;
 const original=block.text;
 if(original.length<=THRESHOLD||original.length>1024*1024 ||
    !/^\s*[\{\[]/.test(original))return out;
 let compact:string;
 try{compact=JSON.stringify(out.structuredContent);}catch{return out;}
 if(!compact||compact.length<=THRESHOLD)return out;
 dedupeStats.inspected++;
 let same=original.trim()===compact;
 if(!same&&sameJsonIgnoringWhitespace(original,compact)){same=true;dedupeStats.whitespaceMatches++;}
 if(!same){
  dedupeStats.parseFallbacks++;
  try{
   const decoded:unknown=JSON.parse(original);
   same=JSON.stringify(decoded)===compact;
  }catch{return out;}
 }
 if(!same)return out;
 const view=renderResultText(out.structuredContent,compact);
 if(view.length>=original.length)return out;
 dedupeStats.rewritten++;
 dedupeStats.avoidedTextChars+=original.length-view.length;
 return {...out,content:[{...block,text:view}]} as T;
}
export function resultDeduplicationStatus(){
 return {...dedupeStats,retainsStructuredContent:true,
  rule:'Only redundant JSON text matching structuredContent is compacted; independent text and media remain unchanged.'};
}
