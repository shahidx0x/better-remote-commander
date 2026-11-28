/** On-demand evidence-based hints. No new sampling loop, disk reads,
 * persistence, paths, input payloads or command contents. */
import {byteAdmissionStatus} from './memory-admission.js';
import {streamingHashStatus} from './file-safety.js';
import {schedulerAdmissionStatus} from './operations.js';
import {commandCpuAdmission,searchIoAdmission,storageIoAdmission,pluginStartupAdmission} from './resource-admission.js';
import {systemPressureStatus} from './system-pressure.js';
import {harnessStateStore,semanticCacheStore,jobHistoryStore,operationalStores,additionalRecoveryStores} from './bounded-local-store.js';

export function resourceDiagnostics(){
 const memory=byteAdmissionStatus(),scheduler=schedulerAdmissionStatus();
 const lanes={cpu:commandCpuAdmission.status(),search:searchIoAdmission.status(),storage:storageIoAdmission.status(),startup:pluginStartupAdmission.status()};
 const pressure=systemPressureStatus();
 const storage=[harnessStateStore,semanticCacheStore,jobHistoryStore,...operationalStores,...additionalRecoveryStores].map(s=>{
  const t=s.telemetry();return {store:s.name,scans:t.scans,metadataChecks:t.metadataChecks,recordReads:t.recordReads,recordWrites:t.recordWrites,accountingHits:t.accounting.hits,
   discoveryHits:t.readOnlyAccountingHits,markerWrites:t.accounting.markerWrites,unchangedWrites:t.unchangedWrites,revisionConflicts:t.revisionConflicts,incompleteScans:t.rejectedIncompleteScans};
 });
 const findings:{signal:string;observation:string;action:string}[]=[];
 for(const lane of memory.lanes){
  if(lane.estimatedBytes>lane.effectiveMaxBytes*.8||lane.active>=lane.maxEntries)
   findings.push({signal:'byte_capacity',observation:lane.name+' near its current admission limit',action:'Reduce batch size; allow admitted work to finish.'});
  else if(lane.rejected>0)
   findings.push({signal:'historical_byte_rejections',observation:lane.name+' has '+lane.rejected+' admission rejections since startup',action:'Review peak managed bytes before increasing limits.'});
 }
 if(pressure.level==='high'||pressure.level==='critical')
  findings.push({signal:'machine_pressure',observation:'Current host pressure is '+pressure.level,action:'Let heavy work settle; capacity is reduced automatically.'});
 for(const [name,lane] of Object.entries(lanes)){
  if(lane.queued>0||lane.waitP95Ms>=250)
   findings.push({signal:'admission_wait',observation:name+' has '+lane.queued+' queued and recent P95 wait '+lane.waitP95Ms+' ms',action:'Inspect concurrent workloads rather than raising CPU limits blindly.'});
 }
 if(lanes.storage.serviceLimited)
  findings.push({signal:'storage_service',observation:'Repeated slow storage transactions reduced admission to one slot',action:'Check disk load and lock contention. Service time is not a physical disk-latency measurement.'});
 if(scheduler.admitted>=5&&scheduler.waitP95UpperMs>=250)
  findings.push({signal:'scheduler_wait',observation:'Remote scheduler lifetime P95 upper estimate '+scheduler.waitP95UpperMs+' ms',action:'Compare queue wait with native tool timings.'});
 return {memory,hashing:streamingHashStatus(),scheduler,lanes,pressure:{level:pressure.level,cpuPercent:pressure.cpuPercent,freeBytes:pressure.memory.freeBytes,eventLoop:pressure.eventLoop,sampling:pressure.sampling},storage,findings:findings.slice(0,12),
  policy:'Process-local counters and bounded heuristic hints, not a causal diagnosis. Lifetime counters reset on agent restart; storage counts are logical operations, not physical disk bytes. No additional sampling or background workers.'};
}
