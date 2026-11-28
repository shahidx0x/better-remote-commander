/** Bounded executable onboarding; no commands, model calls or state writes. */
import {CODE_MODE_MAX_ADMITTED,CODE_MODE_MAX_RUNNABLE} from 'brc-shared';
import {MAX_LIGHTWEIGHT_PARALLELISM,lightweightConcurrencyLimit} from './parallel-capacity.js';

const parallelism = {
  default:'PARALLEL FIRST: Prefer parallel Code Mode for suitable independent coding work. Start independent reads/searches and explicit run_command calls with parallelSafe; submit independent outer code_mode workflows concurrently when the host supports it. Use sequential calls for dependencies or competing writes.',
  safeReads:'await tools.parallelSafe([{tool:"git_status",args:{path:root}},{tool:"git_diff",args:{path:root}}])',
  searches:'await tools.parallelSafe([{tool:"start_search",args:{path:root,pattern:"TODO",searchType:"content",wait:true,maxResults:20}},{tool:"start_search",args:{path:root,pattern:"test",searchType:"files",wait:true,maxResults:20}}])',
  capacity:'Omit max_concurrency for adaptive lightweight fanout up to six. Moderate/high/critical pressure lowers admission to 3/2/1; smaller machines use lower hardware caps. CPU-heavy commands/builds/tests stay serialized. An explicit lower max_concurrency is respected.',
  preflight:'Use tools.describe(name).parallelSafe or await tools.parallelSafe(calls,{preflight:true}) to check eligibility and DAG without starting tools. Denied plans return denied.index/tool/code; ordinary parallelSafe still rejects an unsafe batch before any call.',
  planning:'When six independent operations are known, submit them together instead of repeated three-call batches. Legacy max_concurrency:3 examples impose a caller limit; omit that option for adaptive capacity. Three submitted calls can only run three jobs. Never duplicate or invent work to fill slots.',
  results:'parallelSafe returns an envelope: reply.results contains bounded replies in input order (text, structuredContent, isError, pending, jobId). reply.map(fn) maps those replies too. Read source from item.structuredContent.text; check outputTruncated/resultUnavailable and follow source next or get_job. Summary remains in reply.structuredContent. This is not an array of full unbounded results.',
  commands:'Explicit {tool:"run_command",args:{program,args,cwd}} calls also work in parallelSafe and route through normal run_parallel command/path checks and resource limits. Commands may mutate; choose independent work and serialize competing writes. Direct run_parallel also supports commands and depends_on DAGs.',
  workflows:'The calling AI host may submit independent code_mode requests concurrently. Each has an isolated QuickJS worker, ledger and cancellation signal. BRC never spawns another AI model.',
  limits:{maxAdmitted:CODE_MODE_MAX_ADMITTED,maxRunnable:CODE_MODE_MAX_RUNNABLE,maxRunnablePerProject:3,maxSafeReadFanout:MAX_LIGHTWEIGHT_PARALLELISM,hardwareReadFanout:lightweightConcurrencyLimit(),adaptive:true},
  ordering:'Ordinary tools.call and specialist steps stay sequential. Do not Promise.all them inside one workflow. parallelSafe accepts independent verified reads, get_job status/output reads, blocking start_search (omitted wait defaults to true) and explicit run_command calls; it rejects explicit wait:false, direct file mutations, search cursors and other job-control tools before starting any calls. depends_on:[0] refers to an earlier call.',
  safety:'Await dependent reads before edits; serialize overlapping writes. Reduce fanout under pressure. Capacity is not a target worker count.',
  completion:'Inspect response.structuredContent, pending and actual exitCode. Follow get_job/wait_jobs for pending work; never rerun completed mutations to retrieve output.',
  liveConsole:'⚡ marks parallel calls. Live PARALLEL JOBS counters show active jobs, limit, queued, done and observed peak. CODE MODE counters show active/queued/parked workflows. These count scheduled jobs/workflows, not OS threads.',
};
const features = [
  {api:'tools.search(query), tools.describe(name), tools.call(name,args)',use:'Discover exact schemas for permitted native and installed-plugin tools. Search accepts a string or {query:string}, up to 160 characters. Replies expose text, structuredContent, isError and pending.'},
  {api:'text(value)',use:'Emit JSON-compatible output without an explicit return. One emission returns its value; multiple return an array. An explicit non-undefined return takes precedence. Output is capped at 64 emissions and 128000 serialized characters.'},
  {api:'tools.call("read_code_file",{path,offset,length,maxChars}), tools.call("read_multiple_files",{paths,maxChars})',use:'Compact defaults: 12000 source characters / 32000 combined batch text. Source lives in structuredContent.text with sha256 and exact next cursor; follow next without restarting. Explicit larger budgets may produce result handles. Return only needed source/context, not duplicate full replies. To recheck an already available exact page, pass its receipt as ifNoneMatch; notModified means reuse the previous page, not empty source.'},
  {api:'tools.call("context_pack",{path,query,mode:"graded",ifNoneMatch})',use:'Task-ranked retrieval: start with graded for exact focus pages, related import references and candidate tests; use outline for metadata-only orientation. estimate:true skips fresh source pages. Expand exact ranges with read_code_ranges/read_symbol/read_code_file. Reuse the receipt from the identical previously received pack, not a receipt for an unseen or truncated page. Graph metadata may be stale; edits require fresh source hashes. Code Mode compacts repeated successful read reports; report=full retains all step details.'},
  {api:'tools.parallelSafe(calls,options)',use:'Bounded read/command DAGs with ordinary tool policies; see tools.help("parallelism").'},
  {api:'tools.semantic.search({path,query,offset,limit,preview_chars})',use:'Page local semantic/hybrid project retrieval; follow continuation.next. Retrieval is not compiler-semantic proof.'},
  {api:'tools.workflows.match(query), tools.workflows.run(query,context)',use:'Exact read-only templates: brc:locate-code {path,query,focus?}, brc:read-ranges {files}, brc:active-jobs {group?}, brc:review-diff {path}. Supply fresh inputs. Explicit saved workflows remain available; auto-saved scripts need exact name/ID. No permission grants or automatic mutation replay.'},
  {api:'tools.scripts.run({path,expected_sha256,context})',use:'Explicitly load reviewed UTF-8 JavaScript (up to 256 KiB, 4 loads per workflow) from an allowed file with its exact SHA-256. Runs inside the same QuickJS sandbox, with the same nested-call, time and memory limits. No Node imports, automatic script execution or policy bypass. Verify with read_code_file; reuse the reviewed file and exact hash in later workflows rather than resending its source. If the hash changes, review again. Result handles expire on policy changes, reconnect or agent restart; fetch fresh reads, not repeated mutations.'},
  {api:'tools.snippets.search(query), tools.snippets.get(id), tools.snippets.save({name,source,...})',use:'Find/read/save bounded local reusable workflows.'},
  {api:'tools.sessions.open({name,root,state}), tools.sessions.get(id), tools.sessions.update(id,patch), tools.sessions.list(limit)',use:'Reuse project context/session state across calls.'},
  {api:'tools.results.store(value,label), tools.results.search(id,query,options), tools.results.get(id,{offset,length}), tools.results.drop(id)',use:'Filter/page large local results. search options: offset, limit, length (combined snippet chars), contextBefore/After, caseSensitive. Follow nextOffset when hasMore. tools.results.peek(id,{length}) returns head/tail. resultHandle/continuation means stay in Code Mode, not direct fallback.'},
  {api:'tools.step(name,async()=>...)',use:'Reuse a recorded named step within a matching durable workflow. Inspect recovery status; never replay uncertain mutations.'},
  {api:'tools.terminal.use({op,name,...}), tools.browser.use({op,name,...})',use:'Reuse terminal or installed browser-plugin sessions. Describe reusable_terminal/reusable_browser for operations. Browser actions need an authorized browser task.'},
  {api:'tools.fibers.run({op,name,steps,...})',use:'Create/start/status/wait/resume named job-backed fibers. Describe durable_fiber first; pending means unfinished.'},
  {api:'tools.agent.roles(), tools.agent.specialist({role,specialty,task,steps})',use:'Permission-scoped explorer/reviewer/tester/coder execution of parent-authored sequential steps; complex/multi-domain calls can auto-route. These are not concurrent AI workers.'},
  {api:'tools.call("worker_tasks",...), tools.call("worker_patch",...), tools.call("worker_integrate",...)',use:'Coordinate genuine host-native AI workers when available: scoped claims, proposed patches, parent preview/apply/verify. Otherwise use parallelSafe/run_parallel/concurrent workflows.'},
  {api:'tools.harness.status(), tools.trace.current()',use:'Inspect scheduler active/parked/queued/peak counters, pressure, cache/retry health and current bounded trace.'},
  {api:'tools.call("spawn_job",...), tools.call("get_job",...), tools.call("wait_jobs",...)',use:'Start/follow long work; inspect actual completion. Recovery receipts do not authorize replay. Describe exact job schemas.'},
];
const errors = {
  PARALLEL_SAFE_TOOL_DENIED:'parallelSafe accepts get_job status/output reads, blocking start_search and explicit run_command calls. Keep direct file mutations, cursors and other job-control calls separate. No calls in the rejected batch were started; see tools.help("parallelism").',
  CODE_MODE_NESTED_PARALLEL_DENIED:'Use parallelSafe for eligible reads, run_parallel for independent operations, or concurrent outer code_mode calls. Ordinary tools.call/specialist runs stay sequential.',
  CODE_MODE_SCRIPT_FAILED:'Inspect returned JavaScript error and exact schemas. Replies use .text / .structuredContent; do not assume arbitrary fields.',
  EDIT_MISMATCH:'Inspect candidateWindows/currentAnchor and currentSha256 in the failed reply; correct exact anchors and replacement indentation. Follow next if necessary. Do not relax guards.',
  FILE_CONFLICT:'Re-read current source/hash. Serialize competing writes; never retry uncertain mutations blindly.',
  PATCH_SYNTAX:'Describe apply_patch; use exact patch grammar without Markdown fences. Re-read affected source for PATCH_CONTEXT_MISMATCH.',
  COMMAND_FAILED:'Inspect stderr/exitCode. Prefer run_command program + literal args + cwd. JavaScript passed to node -e has another quoting layer: escape literal backslashes/newlines or use a file. Never repair/re-execute uncertain commands automatically.',
  HTTP_REQUEST_FAILED:'Inspect httpStatus and stderr. Verify the endpoint/ref for 404, authentication or rate limits for 401/403/429. The request failed; no automatic command replay.',
  ENOENT:'Verify exact allowed path with list_directory/start_search. Do not invent files or change allowedDirectories.',
  SEARCH_FAILED:'Inspect search error and verify root/globs. Use literalSearch:true for literal text; narrow scope for timeouts. Do not loop over identical invalid arguments.',
};
const editing={
  tools:['read_code_file','edit_files','edit_block','apply_patch'],
  read:'Read current source and SHA-256 with read_code_file before editing; follow source pagination for unseen lines.',
  edit:'Describe edit_files for exact multi-file edits using expected_sha256 and unique old_string anchors. Use dryRun:true to preview. Describe edit_block or apply_patch for their exact schemas.',
  recovery:'EDIT_MISMATCH or FILE_CONFLICT requires fresh source/hash and corrected exact anchors. Candidate lines never authorize approximate edits; uncertain writes are not replayed.',
};
export const CODE_MODE_HELP_TOPICS=['overview','parallelism','features','errors','editing'] as const;
const aliases:Record<string,string>={parallel:'parallelism',parallel_safe:'parallelism',parallelsafe:'parallelism',concurrency:'parallelism',tools:'features',api:'features',capabilities:'features',edit:'editing',edits:'editing',error:'errors',troubleshooting:'errors',recovery:'errors',help:'overview'};
export function codeModeHelp(topic:string='overview') {
  const requestedTopic=topic;
  topic=topic.trim().toLowerCase();topic=aliases[topic]??topic;
  if(topic==='parallelism')return parallelism;
  if(topic==='features')return {features};
  if(topic==='errors')return errors;
  if(topic==='editing')return editing;
  return {version:1,topics:CODE_MODE_HELP_TOPICS,parallelism,features,errors,editing,
    ...(!CODE_MODE_HELP_TOPICS.some(t=>t===topic)?{requestedTopic,topicFound:false}:{}),
    start:'Read parallelism for real fanout, features for the full API map, errors for recovery. Discover exact schemas with tools.search/describe.',
    limits:{sourceChars:50_000,fileScriptBytes:262144,fileScriptLoads:4,defaultCalls:48,maxCalls:96,defaultRuntimeMs:85_000,maxRuntimeMs:105_000},
    sandbox:'QuickJS on the paired device. No Node/fs/process/require/fetch/browser globals. Bridged calls retain permissions, path/hash checks, cancellation and structured errors.'};
}
