/** Ordinary native source writes do not need a nested workflow journal.
 * Durable requests, appends, document/office edits and compound command
 * batches retain their existing recovery path. This is not authorization. */
export const isBlockingSearch=(tool:string,args:Record<string,unknown>={})=>tool==='start_search'&&args.wait===true;
export function isFastFileMutation(tool:string,args:Record<string,unknown>={}):boolean{
 if(tool==='edit_files')return true;
 if(tool==='workspace_batch')return Array.isArray(args.changes)&&args.changes.length>0&&(!Array.isArray(args.checks)||args.checks.length===0);
 if(tool==='write_file')return typeof args.path==='string'&&args.mode!=='append'&&args.append_id===undefined&&!/\.(?:docx|xlsx|xlsm?|pdf|pptx)$/i.test(args.path);
 if(tool==='edit_block')return typeof args.file_path==='string'&&args.range===undefined&&!/\.(?:docx|xlsx|xlsm?|pdf|pptx)$/i.test(args.file_path);
 return false;
}
