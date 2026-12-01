/** Public onboarding shared by the agent and relay, including offline catalogs. */
export const CODE_MODE_MAX_ADMITTED = 12;
export const CODE_MODE_MAX_RUNNABLE = 8;
export const CODE_MODE_TOOL_CHOICE = {
  use: 'OPTIONAL for complex branching or multi-step local work that saves remote calls. Skip for known files, edits or commands.',
  instead: 'Use direct read_file/read_multiple_files, edit_block edits[], edit_files or run_command for simple work. Large or truncated Code Mode output is NOT a fallback signal by itself.',
  caveat: 'Discover only unknown schemas. Ordinary tools.call is sequential. Reuse existing handles when useful; never replay uncertain mutations. Specialists are permission scopes, not extra LLMs.',
};
export const CODE_MODE_WORKFLOW_GUIDANCE = [
  'START: tools.search/describe and tools.help only for unfamiliar tools. Reuse hashes and exact mismatch windows; read missing or changed context only.',
  'PARALLEL: await tools.parallelSafe([{tool:"git_status",args:{path:root}},{tool:"git_diff",args:{path:root}}]); serialize dependent and overlapping writes. Independent outer workflows: up to 12 admitted / 8 runnable, adjusted to pressure. Limits are not targets.',
  'FEATURES: tools.help("features") for optional semantic search, snippets, sessions, result handles, durable steps, fibers, specialists, workers and traces. Default execution is in RAM; set durable:true for persistent recovery, save_workflow:true for reusable scripts.',
  'NEXT: follow needed handles/pages, use get_job/wait_jobs for unfinished work. Return compact verified evidence; do not build after every small edit.',
].join(' ');
export const CODE_MODE_DISCOVERY_DESCRIPTION = 'USE WHEN: '+CODE_MODE_TOOL_CHOICE.use+
  '\nUSE INSTEAD: '+CODE_MODE_TOOL_CHOICE.instead+
  '\nIMPORTANT: '+CODE_MODE_TOOL_CHOICE.caveat+
  '\nHOW / NEXT: '+CODE_MODE_WORKFLOW_GUIDANCE;
