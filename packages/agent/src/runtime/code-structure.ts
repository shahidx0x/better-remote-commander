/** Multilingual syntax adapters, with explicit generic fallback. No semantic language-server claims. */
import type ts from 'typescript';
import path from 'node:path';
import { textFile } from './workspace.js';
import {validatePath} from '../core/tools/filesystem.js';
import {withCallContext} from '../context.js';
import {readOnlyCoalescer} from './read-only-coalescer.js';
import {sourceByteAdmission,withSourceBufferScope} from './memory-admission.js';
import { AgentError } from './errors.js';
import { checkCancelled, getCallContext } from '../context.js';
import {commandCpuAdmission} from './resource-admission.js';
import { languageFor } from './languages.js';
import { parseInWorker, closeParserWorkers, parserStatus } from './parser-pool.js';
import { genericStructure } from './generic-code.js';
export const CODE_EXT = /\.(?:[cm]?[jt]sx?)$/i;
export interface CodeSymbol {
    name: string;
    qualifiedName: string;
    kind: string;
    start: number;
    end: number;
    line: number;
    endLine: number;
    signature: string;
    exported: boolean;
    confidence?: string;
    canReplace?: boolean;
}
export interface SyntaxIssue {
    code: number;
    line: number;
    column: number;
    message: string;
    category: string;
}
export interface ParsedCode {
    language: string;
    provider: 'typescript' | 'tree-sitter' | 'generic';
    syntaxSupported: boolean;
    provides: string[];
    path: string;
    sha256: string;
    text: string;
    symbols: CodeSymbol[];
    imports: {
        specifier: string;
        line: number;
        kind?: string;
        confidence?: string;
    }[];
    diagnostics: SyntaxIssue[];
    truncated: boolean;
}
type CacheRow={parsed:ParsedCode;bytes:number;at:number};
const cache=new Map<string,CacheRow>();
let cachedBytes=0,cacheGeneration=0,cacheHits=0,cacheMisses=0,sharedParses=0,actualParses=0,sizeMeasurements=0;
const retainedBytes=(p:ParsedCode)=>{
 sizeMeasurements++;
 return p.text.length*2+JSON.stringify([p.symbols,p.imports,p.diagnostics]).length*2+1024;
};
function removeCached(key:string){const row=cache.get(key);if(row){cachedBytes-=row.bytes;cache.delete(key);}}
function remember(key:string,parsed:ParsedCode,generation:number){
 if(generation!==cacheGeneration)return;
 const bytes=retainedBytes(parsed);
 if(bytes>4*1024*1024)return;
 for(const [k,row]of cache)if(row.parsed.path===parsed.path)removeCached(k);
 cache.set(key,{parsed,bytes,at:Date.now()});cachedBytes+=bytes;
 while(cache.size>32||cachedBytes>4*1024*1024)removeCached(cache.keys().next().value!);
}
export async function parseCode(file:string):Promise<ParsedCode>{
 return withSourceBufferScope(async()=>{
  pruneCodeCache();
  const f=await textFile(file,1024*1024);
  checkCancelled();
  const key=f.path+'\0'+f.sha256,hit=cache.get(key);
  if(hit){cacheHits++;hit.at=Date.now();cache.delete(key);cache.set(key,hit);return hit.parsed;}
  cacheMisses++;
  const origin=getCallContext(),generation=cacheGeneration;
  // The key is a freshly authorized, full-content snapshot, not mtime.
  // Subscriber cancellation does not cancel an independent reader; the
  // shared parser owns its own reservation until it actually settles.
  const work=async(signal:AbortSignal)=>{
   const release=sourceByteAdmission.reserve(f.text.length*2+1024);
   try{
    actualParses++;
    const run=()=>parseSource(f.path,f.text,f.sha256);
    const parsed=origin?await withCallContext({...origin,signal},run):await run();
    signal.throwIfAborted();remember(key,parsed,generation);return parsed;
   }finally{release();}
  };
  const {value,coalesced}=await readOnlyCoalescer.run('read_symbol',{path:f.path,sha256:f.sha256},origin?.signal,work,'verified-parser',f.path);
  if(coalesced)sharedParses++;
  checkCancelled();
  const current=await validatePath(file);
  if((process.platform==='win32'?current.toLowerCase():current)!==(process.platform==='win32'?f.path.toLowerCase():f.path))
   throw new AgentError('FILE_CHANGED','Source path changed during parsing. Read again.',true);
  checkCancelled();return value;
 });
}
export async function parseSource(file: string, text: string, hash = ''): Promise<ParsedCode> {
    const spec = languageFor(file);
    if (Buffer.byteLength(text) > 1024 * 1024)
        throw new AgentError('FILE_TOO_LARGE', 'Syntax tools accept at most 1 MiB. Use text range tools for larger files.');
    if (spec.engine !== 'typescript') {
        const data = spec.grammar ? await parseInWorker(spec.grammar, spec.id, text) : genericStructure(text);
        checkCancelled();
        return { path: file, sha256: hash, text, language: spec.id, provider: spec.engine, syntaxSupported: spec.engine !== 'generic', ...data };
    }
    // TypeScript AST parsing runs on the agent event loop, unlike Tree-sitter.
    // Coordinate its CPU-heavy section with toolchain commands when enabled.
    const releaseCpu=await commandCpuAdmission.acquire(getCallContext()?.signal,8000);
    try{
    checkCancelled();
    const ts = await import('typescript');
    const lower = file.toLowerCase();
    const kind = lower.endsWith('.tsx') ? ts.ScriptKind.TSX : lower.endsWith('.jsx') ? ts.ScriptKind.JSX : /\.[cm]?js$/.test(lower) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
    const symbols: CodeSymbol[] = [];
    let visited = 0, truncated = false;
    const walk = (node: ts.Node, parents: string[]) => {
        if (++visited > 40000 || symbols.length >= 500) {
            truncated = true;
            return;
        }
        let label: string | undefined, symbolKind: string | undefined, target: ts.Node = node;
        if (ts.isFunctionDeclaration(node)) {
            label = node.name?.text ?? 'default';
            symbolKind = 'function';
        }
        else if (ts.isClassDeclaration(node)) {
            label = node.name?.text ?? 'default';
            symbolKind = 'class';
        }
        else if (ts.isInterfaceDeclaration(node)) {
            label = node.name.text;
            symbolKind = 'interface';
        }
        else if (ts.isTypeAliasDeclaration(node)) {
            label = node.name.text;
            symbolKind = 'type';
        }
        else if (ts.isEnumDeclaration(node)) {
            label = node.name.text;
            symbolKind = 'enum';
        }
        else if (ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
            label = node.name.getText(sf);
            symbolKind = 'method';
        }
        else if (ts.isConstructorDeclaration(node)) {
            label = 'constructor';
            symbolKind = 'constructor';
        }
        else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
            label = node.name.text;
            symbolKind = node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) ? 'function' : 'variable';
            const list = node.parent, statement = list.parent;
            if (ts.isVariableDeclarationList(list) && list.declarations.length === 1 && ts.isVariableStatement(statement))
                target = statement;
        }
        else if (ts.isPropertyDeclaration(node)) {
            label = node.name.getText(sf);
            symbolKind = 'property';
        }
        if (label && symbolKind) {
            const start = target.getStart(sf), end = target.getEnd();
            const startLine = sf.getLineAndCharacterOfPosition(start).line + 1, endLine = sf.getLineAndCharacterOfPosition(Math.max(start, end - 1)).line + 1;
            const modifiers = ts.canHaveModifiers(target) ? ts.getModifiers(target) : undefined;
            const body = (node as ts.FunctionDeclaration).body;
            const sigEnd = body && typeof body.pos === 'number' ? Math.min(body.getStart(sf), end) : Math.min(end, start + 240);
            symbols.push({ name: label.slice(0, 120), qualifiedName: [...parents, label].join('.').slice(0, 400), kind: symbolKind, start, end, line: startLine, endLine, signature: text.slice(start, sigEnd).replace(/\s+/g, ' ').slice(0, 240), exported: !!modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword || m.kind === ts.SyntaxKind.DefaultKeyword) });
        }
        const nextParents = label && ['class', 'interface', 'function'].includes(symbolKind ?? '') ? [...parents, label] : parents;
        ts.forEachChild(node, child => walk(child, nextParents));
    };
    walk(sf, []);
    const raw = (sf as ts.SourceFile & {
        parseDiagnostics?: readonly ts.DiagnosticWithLocation[];
    }).parseDiagnostics ?? [];
    const diagnostics = raw.slice(0, 100).map(d => { const pos = sf.getLineAndCharacterOfPosition(d.start ?? 0); return { code: d.code, line: pos.line + 1, column: pos.character + 1, message: ts.flattenDiagnosticMessageText(d.messageText, ' ').slice(0, 2000), category: ts.DiagnosticCategory[d.category] }; });
    const imports = ts.preProcessFile(text, true, true).importedFiles.slice(0, 200).map(i => ({ specifier: i.fileName, line: sf.getLineAndCharacterOfPosition(i.pos).line + 1 }));
    return { path: file, sha256: hash, text, symbols, imports, diagnostics, truncated: truncated || raw.length > 100, language: spec.id, provider: 'typescript', syntaxSupported: true, provides: [] };
    }finally{releaseCpu();}
}
export function selectSymbol(parsed: ParsedCode, name: string, line?: number): CodeSymbol {
    const choices = parsed.symbols.filter(s => (s.name === name || s.qualifiedName === name) && (line === undefined || s.line === line));
    if (!choices.length)
        throw new AgentError('SYMBOL_NOT_FOUND', `No symbol named ${name}. Use code_outline first.`);
    if (choices.length !== 1)
        throw new AgentError('AMBIGUOUS_SYMBOL', `Found ${choices.length} matches. Supply the qualified name and start line from code_outline.`);
    return choices[0];
}
export function pruneCodeCache(now = Date.now(), all = false, ttl = 300000) { let n=0;if(all)cacheGeneration++;for(const [key,row] of cache)if(all||now-row.at>ttl){removeCached(key);n++;}return n;}
export function clearCodeCache() { cacheGeneration++;cache.clear(); cachedBytes = 0; closeParserWorkers(); }
export function codeCacheStatus() { return { entries: cache.size, bytes: cachedBytes, hits: cacheHits, misses: cacheMisses, sharedParses, actualParses, sizeMeasurements, parser: parserStatus(), persistent: false }; }
