/** Simple native multi-file creation and rewrite. */
import fs from 'node:fs/promises';
import {z} from 'zod';
import {rootPath,projectPath} from '../runtime/workspace.js';
import {readBounded,decodeCode} from '../runtime/file-safety.js';
import {nativeWrite} from '../runtime/native-file-write.js';
import {AgentError,failure,result} from '../runtime/errors.js';
import {lightweightConcurrencyLimit} from '../runtime/parallel-capacity.js';
import {checkCancelled} from '../context.js';
import {configManager} from '../core/config-manager.js';
import {boundedLineLimit} from '../runtime/native-limits.js';
import type {ToolResult} from 'brc-shared';
const Edit=z.object({old_string:z.string().min(1),new_string:z.string(),expected_replacements:z.number().int().min(1).max(10000).default(1)}).strict();
export const WorkspaceChangeSchema=z.object({path:z.string().min(1),mode:z.enum(['create','rewrite']).optional(),content:z.string().max(2*1024*1024).optional(),edits:z.array(Edit).min(1).max(100).optional()}).strict().refine(c=>(c.content!==undefined)!==(c.edits!==undefined),'Provide content or edits');
export const WorkspaceBatchSchema=z.object({path:z.string().min(1),changes:z.array(WorkspaceChangeSchema).max(64).default([]),reads:z.array(z.object({path:z.string().min(1),offset:z.number().int().min(0).default(0),length:z.number().int().min(1).max(20000).optional()})).max(64).default([]),writeConcurrency:z.number().int().min(1).max(6).default(6),dryRun:z.boolean().default(true),maxChars:z.number().int().min(1000).max(160000).default(96000)}).strict().refine(a=>a.changes.length+a.reads.length>0,'Provide changes or reads');
export async function workspaceBatch(raw:unknown):Promise<ToolResult>{
 const a=WorkspaceBatchSchema.parse(raw),root=await rootPath(a.path);
 const config=await configManager.getConfig(),lineLimit=boundedLineLimit(config.fileReadLineLimit,1000),writeLimit=boundedLineLimit(config.fileWriteLineLimit,1000);
 const paths=await Promise.all(a.changes.map(c=>projectPath(root,c.path)));
 if(new Set(paths.map(p=>process.platform==='win32'?p.toLowerCase():p)).size!==paths.length)throw new AgentError('DUPLICATE_TARGET','One change entry per file.');
 const prepared:{path:string;after:Buffer;created:boolean;changed:boolean}[]=[];let bytes=0;
 for(let i=0;i<paths.length;i++){
  checkCancelled();const p=paths[i],c=a.changes[i],stat=await fs.lstat(p).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
  if(stat&&(!stat.isFile()||stat.isSymbolicLink()))throw new AgentError('UNSAFE_TARGET','Regular file required.');
  if(c.mode==='create'&&stat||(!stat&&(c.mode==='rewrite'||c.edits)))throw new AgentError('FILE_CONFLICT','Target existence differs from requested mode.');
  if(stat&&c.content!==undefined&&c.mode!=='rewrite')throw new AgentError('WRITE_MODE_REQUIRED','Specify mode:rewrite for an existing file.');
  let text=c.content??'',changed=true;
  if(c.content!==undefined){const count=text===''?0:text.split(/\r\n|\r|\n/).length-Number(/[\r\n]$/.test(text));if(count>writeLimit)throw new AgentError('WRITE_LINE_LIMIT','Full content exceeds configured fileWriteLineLimit '+writeLimit+'.');}
  if(c.edits){
   const original=decodeCode(await readBounded(p,4*1024*1024));text=original;
   const normalize=(s:string)=>original.includes('\r\n')?s.replace(/\r?\n/g,'\r\n'):s.replace(/\r\n/g,'\n');
   for(const e of c.edits){const parts=text.split(normalize(e.old_string));if(parts.length-1!==e.expected_replacements)throw new AgentError('EDIT_MISMATCH','Exact match count differs in '+p+'. No files written.');text=parts.join(normalize(e.new_string));if(Buffer.byteLength(text)>4*1024*1024)throw new AgentError('FILE_TOO_LARGE','Edited output exceeds 4 MiB.');}
   changed=text!==original;
  }
  const after=Buffer.from(text);bytes+=after.length;if(bytes>16*1024*1024)throw new AgentError('BATCH_TOO_LARGE','Combined writes exceed 16 MiB.');
  prepared.push({path:p,after,created:!stat,changed});
 }
 const completed:string[]=[],cap=Math.min(a.writeConcurrency,lightweightConcurrencyLimit());
 if(!a.dryRun){
  const pending=prepared.filter(p=>p.changed);
  for(let i=0;i<pending.length;i+=cap){
   const wave=await Promise.allSettled(pending.slice(i,i+cap).map(async p=>{await nativeWrite(p.path,p.after,p.created);completed.push(p.path);}));
   const fail=wave.find(v=>v.status==='rejected') as PromiseRejectedResult|undefined;
   if(fail){const out=failure(fail.reason);out.structuredContent={...out.structuredContent,completedPaths:completed,partialWritePossible:true};return out;}
  }
 }
 let remaining=a.maxChars;
 const reads:Record<string,unknown>[]=[];
 for(let i=0;i<a.reads.length&&remaining>0;i+=cap){
  const wave=await Promise.all(a.reads.slice(i,i+cap).map(async r=>{try{const p=await projectPath(root,r.path),lines=decodeCode(await readBounded(p,4*1024*1024)).split('\n');return {path:p,offset:r.offset,totalLines:lines.length,text:lines.slice(r.offset,r.offset+(r.length??lineLimit)).join('\n')};}catch(err){return {path:r.path,text:'',error:failure(err).structuredContent?.error};}}));
  for(const r of wave){const text=r.text.slice(0,Math.max(0,remaining));remaining-=text.length;reads.push({...r,text,truncated:text.length<r.text.length});}
 }
 return result({root,dryRun:a.dryRun,changes:prepared.map(({path,created,changed})=>({path,created,changed})),reads,readsSkipped:a.reads.length-reads.length,completedPaths:completed,writeConcurrency:cap},reads.some(r=>!!r.error));
}
