import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import {mkdtempSync,rmSync} from 'node:fs';
import WebSocket from 'ws';
import {buildRelay} from '../dist/app.js';

import {BRC_PROTOCOL_VERSION} from 'brc-shared';

const dir=mkdtempSync(path.join(os.tmpdir(),'brc-prof-'));
const CORE=['project_context','search','read_files','edit_files','git','run_command','jobs','checks','worktrees'];
const LEGACY=['read_file','write_file','batch_tools','workspace_batch','get_usage_stats','search_mcp_registry','request_plugin_install','list_skills','read_skill','request_skill_install','search_skills_catalog'];
const ALL=[...CORE,...LEGACY,'list_devices'];
const cleanup=[];
after(async()=>{for(const f of cleanup)await f();rmSync(dir,{recursive:true,force:true});delete process.env.BRC_MCP_TOOL_PROFILE;});

async function start(profile,n,agentTools=ALL){
  if(profile===undefined)delete process.env.BRC_MCP_TOOL_PROFILE;else process.env.BRC_MCP_TOOL_PROFILE=profile;
  const relay=buildRelay({port:0,host:'127.0.0.1',publicUrl:'http://127.0.0.1:3299',trustProxy:false,dbFile:path.join(dir,n+'.sqlite'),sessionSecret:'s',adminUser:'admin',adminPassword:'pw',relayVersion:'t'},()=>{});
  await new Promise(r=>relay.http.listen(0,'127.0.0.1',r));
  const base='http://127.0.0.1:'+relay.http.address().port;
  const form=(o)=>new URLSearchParams(o).toString();
  const post=(p,body,cookie)=>fetch(base+p,{method:'POST',redirect:'manual',headers:{...(cookie?{cookie}:{}),'content-type':'application/x-www-form-urlencoded'},body:form(body)});
  const login=await post('/auth/login',{username:'admin',password:'pw',returnTo:'/admin'});
  const cookie=(login.headers.get('set-cookie')??'').split(';')[0];
  const page=await (await fetch(base+'/auth/links',{headers:{cookie}})).text();
  const csrf=page.match(/name="csrf" value="([^"]+)"/)[1];
  const user=relay.store.getUserByName('admin');
  const token=relay.store.issueDeviceToken('pc1',user.id,'PC','linux');
  const agent=new WebSocket(base.replace('http','ws')+'/ws',{headers:{Authorization:'Bearer '+token}});
  await new Promise(r=>agent.on('open',r));
  agent.send(JSON.stringify({type:'hello',protocol:BRC_PROTOCOL_VERSION,device:{deviceId:'pc1',name:'PC',platform:'linux',arch:'x64',hostname:'h',agentVersion:'1',coreVersion:'1'},tools:agentTools.map(name=>({name,description:name,inputSchema:{type:'object',properties:{}}}))}));
  const calls=[];
  agent.on('message',d=>{const m=JSON.parse(d);if(m.type==='call'){calls.push(m.tool);agent.send(JSON.stringify({type:'result',id:m.id,result:{content:[{type:'text',text:'ok:'+m.tool}]}}));}});
  await new Promise(r=>setTimeout(r,200));
  cleanup.push(async()=>{agent.terminate();relay.http.closeAllConnections();await relay.close();});
  const mint=async(mode)=>{const r=await post('/auth/links',{csrf,name:'t-'+mode,mode,days:'7'},cookie);const m=(await r.text()).match(/\/c\/(brc_link_[A-Za-z0-9_-]{43})\/mcp/);return base+m[0];};
  const apiKey=relay.store.createApiKey(user.id,'mcp-test').raw;
  const rpc=(url,method,params)=>fetch(url,{method:'POST',headers:{authorization:'Bearer '+apiKey,'content-type':'application/json',accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})}).then(async r=>{const t=await r.text();return JSON.parse(t.startsWith('event')?t.split('data: ')[1]:t);});
  const names=async(url)=>(await rpc(url,'tools/list',{})).result.tools.map(t=>t.name);
  const disconnect=async()=>{const closed=new Promise(resolve=>agent.once('close',resolve));agent.close();await closed;};
  return {base,calls,mint,rpc,names,disconnect};
}

test('every former profile exposes the same ten names and rejects legacy tools by name',async()=>{
  for(const profile of [undefined,'full','core','focused']){
    const r=await start(profile,profile??'default');
    const url=await r.mint('full');
    assert.deepEqual((await r.names(url)).sort(),['list_devices',...CORE].sort());
    const h=await (await fetch(r.base+'/health')).json();
    assert.equal(h.mcpTools,CORE.length);
    for(const name of LEGACY){
      const out=await r.rpc(url,'tools/call',{name,arguments:{}});
      assert.equal(out.result.isError,true,name);
      assert.match(out.result.content[0].text,/UNKNOWN_TOOL/,name);
    }
    assert.deepEqual(r.calls,[]);
    const out=await r.rpc(url,'tools/call',{name:'read_files',arguments:{path:'.',files:[{path:'x'}]}});
    assert.equal(out.result.content[0].text,'ok:read_files');
    assert.deepEqual(r.calls,['read_files']);
  }
});


test('bearer MCP exposes only core tools from legacy and offline agents',async()=>{
  const r=await start(undefined,'legacy',['project_context','run_command','read_file','write_file']);
  const url=r.base+'/mcp';
  assert.deepEqual((await r.names(url)).sort(),['list_devices','project_context','run_command']);
  const legacy=await r.rpc(url,'tools/call',{name:'read_file',arguments:{path:'x'}});
  assert.match(legacy.result.content[0].text,/^UNKNOWN_TOOL: read_file$/);
  const unavailable=await r.rpc(url,'tools/call',{name:'read_files',arguments:{path:'.',files:[{path:'x'}]}});
  assert.match(unavailable.result.content[0].text,/UNKNOWN_TOOL: read_files/);
  assert.deepEqual(r.calls,[]);

  await r.disconnect();
  assert.deepEqual(await r.names(url),['list_devices']);
  const offline=await r.rpc(url,'tools/call',{name:'project_context',arguments:{path:'.'}});
  assert.match(offline.result.content[0].text,/No device is online/);
});
