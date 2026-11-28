import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
const scratch=await fs.mkdtemp(path.join(os.tmpdir(),'brc-incremental-quota-'));
process.env.BRC_HOME=scratch;
delete process.env.BRC_INCREMENTAL_STORAGE;
const {BoundedLocalStore}=await import('../dist/runtime/bounded-local-store.js');
const exec=promisify(execFile);
const moduleUrl=new URL('../dist/runtime/bounded-local-store.js',import.meta.url).href;
const stores=[];
const store=(name,quota=1024*1024)=>{const x=new BoundedLocalStore(name,quota,600*1024);stores.push(x);return x;};
after(async()=>{for(const s of stores)s.clearAccounting();await fs.rm(scratch,{recursive:true,force:true,maxRetries:8,retryDelay:100});});
test('incremental accounting maintains exact byte totals and eliminates warm full scans',async()=>{
 const s=store('account-bench',4*1024*1024);
 for(let i=0;i<160;i++)await s.put('row','r'+i,{data:'x'.repeat(500),i});
 // A fresh explicit scan establishes the comparison baseline.
 const first=await s.status();assert.equal(first.records,160);
 const run=async(enabled)=>{
  process.env.BRC_INCREMENTAL_STORAGE=enabled?'1':'0';
  s.clearAccounting();
  await s.put('row','r0',{data:'warm',i:0});
  const before=s.telemetry(),start=performance.now();
  for(let i=1;i<=24;i++)await s.put('row','r'+i,{data:'x'.repeat(500+i),i});
  const elapsed=performance.now()-start,after=s.telemetry();
  return {scans:after.scans-before.scans,checks:after.metadataChecks-before.metadataChecks,elapsed,accounting:after.accounting};
 };
 const full=await run(false),warm=await run(true);
 assert.equal(full.scans,24);
 assert.equal(warm.scans,0,JSON.stringify(warm));
 assert.equal(warm.accounting.entries,160);
 assert.ok(warm.accounting.estimatedBytes<=768*1024);
 const status=await s.status();
 assert.equal(status.bytes,warm.accounting.accountedBytes);
 console.log('BENCH 160 records, 24 updates: scans '+full.scans+' -> '+warm.scans+', enumerated record metadata checks '+full.checks+' -> '+warm.checks+', elapsed '+full.elapsed.toFixed(1)+' -> '+warm.elapsed.toFixed(1)+'ms (same lease protocol; full vs incremental)');
 delete process.env.BRC_INCREMENTAL_STORAGE;
});
test('other cooperating process invalidates generation; concurrent publications obey shared quota', {timeout:30000},async()=>{
 const s=store('shared-quota');
 await s.put('row','one',{data:'a'.repeat(450*1024)});
 await s.put('row','one',{data:'a'.repeat(451*1024)});
 const before=s.telemetry();
 const source='import {BoundedLocalStore} from '+JSON.stringify(moduleUrl)+';const s=new BoundedLocalStore("shared-quota",1048576,614400);await s.put("row","child",{data:"b".repeat(450*1024)});';
 await exec(process.execPath,['--input-type=module','-e',source],{env:process.env,timeout:15000});
 await s.put('row','parent',{data:'c'.repeat(450*1024)});
 assert.ok(s.telemetry().accounting.reconciliations>before.accounting.reconciliations);
 const status=await s.status();assert.ok(status.bytes<=1024*1024);assert.ok(await s.get('row','parent'));
 // Run two independent store instances concurrently (same directory/lease).
 const other=store('shared-quota');
 await Promise.all([s.put('row','p2',{data:'d'.repeat(450*1024)}),other.put('row','p3',{data:'e'.repeat(450*1024)})]);
 assert.ok((await s.status()).bytes<=1024*1024);
 assert.ok(!(await fs.readdir(s.root())).some(n=>n.endsWith('.tmp')));
});
test('live external lease blocks publication and stale abandoned lease reconciles', {timeout:30000},async()=>{
 const s=store('lease-fixture');await s.put('row','one',{version:1});
 const lockPath=s.root()+'.brc-storage.lock';
 // Fixture models a live cooperating lock, then a crash after the stale lease interval.
 await fs.mkdir(lockPath);
 try{await assert.rejects(s.put('row','one',{version:2}),{code:'LOCAL_STORE_BUSY'});
  assert.equal((await s.get('row','one')).version,1);
  const past=new Date(Date.now()-60_000);await fs.utimes(lockPath,past,past);
  await s.put('row','one',{version:3});
  assert.equal((await s.get('row','one')).version,3);
 }finally{await fs.rmdir(lockPath).catch(()=>{});}
});
test('observed external target change and explicit status force reconciliation',async()=>{
 const s=store('out-of-band');await s.put('row','one',{data:'a'});
 const file=path.join(s.root(),'row--one.json');
 await fs.writeFile(file,JSON.stringify({data:'b'.repeat(50*1024)}));
 const before=s.telemetry();
 await s.put('row','one',{data:'c'});
 assert.ok(s.telemetry().accounting.reconciliations>before.accounting.reconciliations);
 await fs.writeFile(file,JSON.stringify({data:'d'.repeat(80*1024)}));
 await s.status();
 const next=s.telemetry();
 await s.put('row','two',{data:'e'});
 assert.ok(s.telemetry().accounting.reconciliations>next.accounting.reconciliations);
 assert.ok((await s.status()).bytes<=1024*1024);
});
