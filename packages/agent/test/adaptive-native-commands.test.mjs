import {test} from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
const {heavyConcurrencyLimit}=await import('../dist/runtime/system-pressure.js');
const {commandCpuAdmission}=await import('../dist/runtime/resource-admission.js');
const {adaptiveTaskConcurrency}=await import('../dist/runtime/task-parallelism.js');
test('command admission and task planning agree on the same adaptive two-job limit',async t=>{
 const orig={availableParallelism:os.availableParallelism,totalmem:os.totalmem,freemem:os.freemem,cpus:os.cpus};
 const old=process.env.BRC_MAX_HEAVY_JOBS,oldBudget=process.env.BRC_SHARED_CPU_BUDGET;
 t.after(()=>{Object.assign(os,orig);if(old===undefined)delete process.env.BRC_MAX_HEAVY_JOBS;else process.env.BRC_MAX_HEAVY_JOBS=old;if(oldBudget===undefined)delete process.env.BRC_SHARED_CPU_BUDGET;else process.env.BRC_SHARED_CPU_BUDGET=oldBudget;});
 process.env.BRC_MAX_HEAVY_JOBS='2';process.env.BRC_SHARED_CPU_BUDGET='1';
 let free=12*1024**3,idle=100000000,total=120000000;
 os.availableParallelism=()=>16;os.totalmem=()=>32*1024**3;os.freemem=()=>free;
 os.cpus=()=>{idle+=1000;total+=1000;return Array.from({length:16},()=>({times:{idle,user:total-idle,sys:0,nice:0,irq:0}}));};
 // Give the real sampler time to obtain a non-initial sample.
 for(let i=0;i<4&&heavyConcurrencyLimit()!==2;i++)await delay(1050);
 assert.equal(heavyConcurrencyLimit(),2);
 assert.equal(adaptiveTaskConcurrency([{command:'pnpm lint'},{command:'pnpm test'}],6).effective,2);
 const first=await commandCpuAdmission.acquire();
 const second=await commandCpuAdmission.acquire(undefined,500);
 try{
 assert.equal(commandCpuAdmission.status().active,2);
 free=2*1024**3;
 assert.equal(heavyConcurrencyLimit(),1);
 assert.equal(commandCpuAdmission.status().effectiveMaxActive,1);
 assert.equal(adaptiveTaskConcurrency([{command:'pnpm lint'},{command:'pnpm test'}],6).effective,1);
 // Already-running tasks are not killed when capacity drops.
 assert.equal(commandCpuAdmission.status().active,2);
 }finally{second();first();}
 assert.equal(commandCpuAdmission.status().active,0);
});
