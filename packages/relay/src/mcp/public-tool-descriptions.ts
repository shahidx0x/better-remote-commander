import {NATIVE_TOOL_DESCRIPTIONS,type ToolDefinition} from 'brc-shared';
export function publicToolDescription(tool:ToolDefinition):string{return NATIVE_TOOL_DESCRIPTIONS[tool.name]??tool.description;}
