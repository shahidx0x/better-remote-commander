import fs from 'node:fs/promises';
import {checkCancelled} from '../context.js';
import {validatePath} from '../core/tools/filesystem.js';
import {AgentError} from './errors.js';
/** Caller supplies the path validated by the native file tool. Intentionally
 * uses direct in-place writes, not temp/rename/fsync/hash/locking. No retry. */
export async function nativeWrite(file:string,content:string|Buffer,createOnly=false){
 checkCancelled();
 const current=await validatePath(file);
 const key=(p:string)=>process.platform==='win32'?p.toLowerCase():p;
 if(key(current)!==key(file))throw new AgentError('PATH_CHANGED','File target changed. No write was started.');
 await fs.writeFile(file,content,{flag:createOnly?'wx':'w'});
}
