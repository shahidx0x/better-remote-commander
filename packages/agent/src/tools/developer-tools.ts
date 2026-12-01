import {zodToJsonSchema} from 'zod-to-json-schema';
import type {ToolDefinition} from '../core/tool-definitions.js';
import type {ToolResult} from 'brc-shared';
import {WorkspaceBatchSchema,workspaceBatch} from './workspace-batch.js';
import {ReadImagesSchema,readImages} from './image-tools.js';
export const DEVELOPER_TOOL_HANDLERS:Record<string,(a:Record<string,unknown>)=>Promise<ToolResult>>={workspace_batch:workspaceBatch,read_images:readImages};
export function buildDeveloperToolDefinitions():ToolDefinition[]{return [
 {name:'workspace_batch',description:'Create, rewrite or edit up to 64 files; optional readback. Set dryRun:false to write. No rollback.',inputSchema:zodToJsonSchema(WorkspaceBatchSchema)},
 {name:'read_images',description:'Read resized image previews or contact sheets from selected files.',inputSchema:zodToJsonSchema(ReadImagesSchema),annotations:{readOnlyHint:true}}
];}
