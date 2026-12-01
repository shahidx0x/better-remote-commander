import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {mkdtempSync,realpathSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const root=mkdtempSync(path.join(realpathSync.native(os.tmpdir()),'brc-search-source-'));
process.env.BRC_HOME=path.join(root,'agent-home');
const {configManager}=await import('../dist/core/config-manager.js');
await configManager.setValue('allowedDirectories',[root]);
const {callTool}=await import('../dist/dispatcher.js');
const {sha256}=await import('../dist/runtime/file-safety.js');
const {hydrateSearchSources}=await import('../dist/runtime/search-source-context.js');
after(async()=>{await configManager.close();await fs.rm(root,{recursive:true,force:true,maxRetries:6,retryDelay:80});});
test('native content search returns ripgrep context once without rereads or hashes',async()=>{
 const content='// intro\nexport function importantSymbol() {\n  return 42;\n}\n';
 const file=path.join(root,'module.ts');
 await fs.writeFile(file,content);
 const r=await callTool('start_search',{path:root,pattern:'importantSymbol',
  searchType:'content',wait:true,maxResults:10,literalSearch:true,contextLines:3});
 assert.notEqual(r.isError,true,JSON.stringify(r));
 const output=r.content.map(c=>c.text??'').join('\n');
 assert.match(output,/importantSymbol/);
 assert.equal(output.split('return 42').length-1,1);
 assert.equal(r.structuredContent.sourceContext,undefined);
 assert.doesNotMatch(output,/FRESH SOURCE SNIPPETS|sha256=/);
});
test('omitted wait hands off a slow search instead of killing or restarting it',async()=>{
 const {searchManager}=await import('../dist/core/search-manager.js');
 const original={startSearch:searchManager.startSearch,readSearchResults:searchManager.readSearchResults,waitForActivity:searchManager.waitForActivity,releaseSearch:searchManager.releaseSearch};
 let started=0,released=0,complete=false;
 try{
  searchManager.startSearch=async()=>{started++;return {sessionId:'slow-fixture',isError:false};};
  searchManager.readSearchResults=()=>({results:[],runtime:3000,isComplete:complete,isError:false,totalMatches:0,totalResults:0});
  searchManager.waitForActivity=async(_id,ms)=>new Promise(r=>setTimeout(r,ms));
  searchManager.releaseSearch=()=>{released++;};
  const begin=performance.now(),r=await callTool('start_search',{path:root,pattern:'slow-fixture',searchType:'content',literalSearch:true});
  assert.notEqual(r.isError,true,JSON.stringify(r));
  assert.ok(performance.now()-begin<4500);
  assert.equal(r.structuredContent.isComplete,false);
  assert.equal(r.structuredContent.next.tool,'get_more_search_results');
  assert.equal(r.structuredContent.next.args.sessionId,'slow-fixture');
  assert.equal(started,1);assert.equal(released,0);
 }finally{Object.assign(searchManager,original);}
});
test('explicit search source opt-out preserves lightweight bounded result',async()=>{
 const r=await callTool('start_search',{path:root,pattern:'importantSymbol',
  searchType:'content',wait:true,maxResults:10,literalSearch:true,includeSource:false});
 assert.notEqual(r.isError,true,JSON.stringify(r));
 assert.equal(r.structuredContent.sourceContext,undefined);
 assert.doesNotMatch(r.content[0].text,/FRESH SOURCE SNIPPETS/);
});
test('source hydration refuses oversized files without leaking whole source text',async()=>{
 const p=path.join(root,'large-file.py');
 await fs.writeFile(p,'needle\n'+'a'.repeat(540000));
 const sources=await hydrateSearchSources(root,[{type:'content',file:'large-file.py',line:1}]);
 assert.equal(sources.files[0].status,'too_large');
 assert.equal(sources.files[0].sourceSha256,undefined);
 assert.equal(sources.files[0].text,undefined);
});
