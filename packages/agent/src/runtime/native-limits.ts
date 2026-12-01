import {configManager} from '../core/config-manager.js';
import {AgentError,result} from './errors.js';
export const MAX_FILE_LINES=20000;
export const boundedLineLimit=(n:unknown,fallback:number)=>typeof n==='number'&&Number.isFinite(n)?Math.min(MAX_FILE_LINES,Math.max(1,Math.trunc(n))):fallback;
export async function nativeLimitConfig(){
 const c=await configManager.getConfig();
 return result({fileReadLineLimit:boundedLineLimit(c.fileReadLineLimit,1000),fileWriteLineLimit:boundedLineLimit(c.fileWriteLineLimit,1000),range:{min:1,max:MAX_FILE_LINES},readMaxChars:128000,batchMaxChars:160000,writeMaxBytes:1048576});
}
export async function nativeSetLimit(a:Record<string,unknown>){
 if(a.key!=='fileReadLineLimit'&&a.key!=='fileWriteLineLimit')throw new AgentError('INVALID_ARGUMENT','Only fileReadLineLimit and fileWriteLineLimit can be changed remotely. Local access policy is unchanged.');
 const value=typeof a.value==='string'&&/^\d+$/.test(a.value)?Number(a.value):a.value;
 if(typeof value!=='number'||!Number.isSafeInteger(value)||value<1||value>MAX_FILE_LINES)throw new AgentError('INVALID_ARGUMENT','Enter a whole number from 1 to '+MAX_FILE_LINES+'.');
 await configManager.setValue(a.key,value);
 return nativeLimitConfig();
}
