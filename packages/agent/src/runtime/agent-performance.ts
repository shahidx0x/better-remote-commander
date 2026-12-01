/** Fixed-size process-local timings. No paths, commands, source, or guest data. */
type Phase='mutationReceiptBegin'|'mutationReceiptSettle'|'verificationEvidence'|'mutationChain'|'mutationChainLink'|'durableLookup'|'durableFinish'|'recoveryCheckpoint'|'preflightRead'|'preflightFull'|'nativeToolExecution'|'resultProjection'|'workerFirstMessage'|'rangeSourceRead';
type Metric={count:number;thrown:number;totalMs:number;maxMs:number};
const metrics=new Map<Phase,Metric>();
const LATENCY_BUCKETS=[1,2,5,10,20,50,100,200,500,1000,2000,5000,10000,30000,60000,120000];
type ToolMetric={count:number;errors:number;pending:number;totalMs:number;maxMs:number;textChars:number;latency:number[]};
function percentile(m:ToolMetric,p:number){let n=0;for(let i=0;i<m.latency.length;i++){n+=m.latency[i];if(n>=Math.ceil(m.count*p))return LATENCY_BUCKETS[i]??m.maxMs;}return 0;}
const toolMetrics=new Map<string,ToolMetric>();
let rssHighWater=0,lastRssSample=-Infinity;
function sampleRss(){const now=performance.now();if(now-lastRssSample>=1000){lastRssSample=now;rssHighWater=Math.max(rssHighWater,process.memoryUsage.rss());}}
export function recordToolPerformance(name:string,ms:number,result:{content?:unknown[]},phase:string){
 sampleRss();
 const key=toolMetrics.has(name)||toolMetrics.size<95?name:'other';
 const row=toolMetrics.get(key)??{count:0,errors:0,pending:0,totalMs:0,maxMs:0,textChars:0,latency:new Array<number>(LATENCY_BUCKETS.length+1).fill(0)};
 const bucket=LATENCY_BUCKETS.findIndex(x=>ms<=x);row.latency[bucket<0?LATENCY_BUCKETS.length:bucket]++;
 row.count++;row.errors+=Number(phase==='ERROR');row.pending+=Number(phase==='PENDING');row.totalMs+=ms;row.maxMs=Math.max(row.maxMs,ms);
 for(const block of result.content??[])if(block&&typeof block==='object'&&'text' in block&&typeof block.text==='string')row.textChars+=block.text.length;
 toolMetrics.set(key,row);
}
let rangeReuses=0;
export function recordDuration(phase:Phase,ms:number,thrown=false){
 const row=metrics.get(phase)??{count:0,thrown:0,totalMs:0,maxMs:0};
 const elapsed=Math.max(0,ms);
 row.count++;if(thrown)row.thrown++;row.totalMs+=elapsed;row.maxMs=Math.max(row.maxMs,elapsed);
 metrics.set(phase,row);
}
export async function measureAsync<T>(phase:Phase,fn:()=>Promise<T>):Promise<T>{
 const start=performance.now();let threw=false;
 try{return await fn();}catch(error){threw=true;throw error;}
 finally{recordDuration(phase,performance.now()-start,threw);}
}
export function recordRangeReuse(){rangeReuses++;}
export function agentPerformanceStatus(){
 sampleRss();
 const round=(n:number)=>Math.round(n*100)/100;
 return {scope:'process-local',rangeReuses,
  topTools:[...toolMetrics].map(([tool,m])=>({tool,count:m.count,errors:m.errors,pending:m.pending,totalMs:round(m.totalMs),meanMs:round(m.totalMs/m.count),maxMs:round(m.maxMs),p50UpperMs:round(percentile(m,.5)),p95UpperMs:round(percentile(m,.95)),p99UpperMs:round(percentile(m,.99)),textChars:m.textChars})).sort((a,b)=>b.totalMs-a.totalMs).slice(0,12),
  phases:[...metrics].map(([phase,m])=>({phase,count:m.count,thrown:m.thrown,totalMs:round(m.totalMs),meanMs:round(m.totalMs/m.count),maxMs:round(m.maxMs)})).sort((a,b)=>b.totalMs-a.totalMs),
  process:{rssBytes:process.memoryUsage.rss(),sampledRssHighWaterBytes:rssHighWater,cpuMicros:process.cpuUsage()},
  note:'Latency percentiles are bounded histogram upper estimates. Aggregate elapsed times; concurrent phases can overlap. workerFirstMessage includes guest startup and work before its first message. thrown counts exceptions, not all tool-level errors. Tool timings are inclusive of nested calls; textChars is not an API token count.'};
}
