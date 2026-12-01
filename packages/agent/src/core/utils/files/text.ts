/**
 * Text file handler
 * Handles reading, writing, and editing text files
 *
 * Binary detection is handled at the factory level (factory.ts) using isBinaryFile.
 * This handler only receives files that have been confirmed as text.
 *
 * TECHNICAL DEBT:
 * This handler is missing editRange() - text search/replace logic currently lives in
 * src/tools/edit.ts (performSearchReplace function) instead of here.
 *
 * For architectural consistency with ExcelFileHandler.editRange(), the fuzzy
 * search/replace logic should be moved here. See comment in src/tools/edit.ts.
 */

import fs from "fs/promises";
import { atomicWrite } from "../../../runtime/file-safety.js";
import {nativeMode} from "../../../runtime/native-mode.js";
import {nativeWrite} from "../../../runtime/native-file-write.js";
import path from "path";
import { createReadStream } from 'fs';
import { createInterface } from 'readline';
import {
    FileHandler,
    ReadOptions,
    FileResult,
    FileInfo
} from './base.js';

// TODO: Centralize these constants with filesystem.ts to avoid silent drift
// These duplicate concepts from filesystem.ts and should be moved to a shared
// constants module (e.g., src/utils/files/constants.ts) during reorganization
const FILE_SIZE_LIMITS = {
    LARGE_FILE_THRESHOLD: 10 * 1024 * 1024,  // 10MB
    LINE_COUNT_LIMIT: 10 * 1024 * 1024,      // 10MB for line counting
} as const;

const READ_PERFORMANCE_THRESHOLDS = {
    SMALL_READ_THRESHOLD: 100,    // For very small reads
    DEEP_OFFSET_THRESHOLD: 1000,  // For byte estimation
    SAMPLE_SIZE: 10000,           // Sample size for estimation
    CHUNK_SIZE: 8192,             // 8KB chunks for reverse reading
} as const;

// ---------------------------------------------------------------------------
// BRC: byte-level line indexing for UTF-8 files.
// Line boundaries are found with Buffer.indexOf (native memchr) instead of
// decoding the whole file and splitting strings or walking it with readline.
// Results match readline (crlfDelay: Infinity): lines split on \n and \r\n.
// Files containing a lone \r (old Mac line endings) use the original paths.
// ---------------------------------------------------------------------------
const NL = 0x0a;
const CR = 0x0d;
const SCAN_CHUNK = 1024 * 1024;

/** true if buf has a \r that is not followed by \n (a \r as the last byte of the range is ignored). */
function hasLoneCR(buf: Buffer, end = buf.length): boolean {
    let i = buf.indexOf(CR);
    while (i !== -1 && i < end - 1) {
        if (buf[i + 1] !== NL) return true;
        i = buf.indexOf(CR, i + 2);
    }
    return false;
}

/** Same result as TextFileHandler.countLines(buf.toString()) without decoding. */
function countLinesInBuffer(buf: Buffer): number {
    if (buf.length === 0) return 0;
    let n = 0;
    let i = buf.indexOf(NL);
    while (i !== -1) { n++; i = buf.indexOf(NL, i + 1); }
    return buf[buf.length - 1] === NL ? n : n + 1;
}

/** Byte offset after skipping `lines` lines starting at `from` (buf.length if there are fewer). */
function lineStartOffset(buf: Buffer, lines: number, from = 0): number {
    let pos = from;
    for (let l = 0; l < lines; l++) {
        const i = buf.indexOf(NL, pos);
        if (i === -1) return buf.length;
        pos = i + 1;
    }
    return pos;
}

/** Decode a byte range into lines the way readline would emit them. */
function bytesToLines(buf: Buffer, start: number, end: number): string[] {
    if (start >= end) return [];
    let text = buf.toString('utf8', start, end);
    if (text.endsWith('\n')) text = text.slice(0, -1);
    return text.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
}

/**
 * Text file handler implementation
 * Binary detection is done at the factory level - this handler assumes file is text
 */
export class TextFileHandler implements FileHandler {
    canHandle(_path: string): boolean {
        // Text handler accepts all files that pass the factory's binary check
        // The factory routes binary files to BinaryFileHandler before reaching here
        return true;
    }

    private async detectTextEncoding(filePath: string): Promise<'utf8' | 'utf16le'> {
        const fd = await fs.open(filePath, 'r');
        try {
            const bom = Buffer.alloc(2);
            const { bytesRead } = await fd.read(bom, 0, bom.length, 0);
            if (bytesRead === 2 && bom[0] === 0xff && bom[1] === 0xfe) {
                return 'utf16le';
            }
            return 'utf8';
        } finally {
            await fd.close();
        }
    }

    async read(filePath: string, options?: ReadOptions): Promise<FileResult> {
        const offset = options?.offset ?? 0;
        const length = options?.length ?? 1000; // Default from config
        const includeStatusMessage = options?.includeStatusMessage ?? true;

        // Binary detection is done at factory level - just read as text
        return this.readFileWithSmartPositioning(filePath, offset, length, 'text/plain', includeStatusMessage, options?.signal);
    }

    async write(path: string, content: string, mode: 'rewrite' | 'append' = 'rewrite'): Promise<void> {
        if (mode === 'append') {
            await fs.appendFile(path, content);
        } else {
            if(nativeMode())await nativeWrite(path,content);else await atomicWrite(path, content,undefined,false,true);
        }
    }

    async getInfo(path: string): Promise<FileInfo> {
        const stats = await fs.stat(path);

        const info: FileInfo = {
            size: stats.size,
            created: stats.birthtime,
            modified: stats.mtime,
            accessed: stats.atime,
            isDirectory: stats.isDirectory(),
            isFile: stats.isFile(),
            permissions: stats.mode.toString(8).slice(-3),
            fileType: 'text',
            metadata: {}
        };

        // For text files that aren't too large, count lines
        if (stats.isFile() && stats.size < FILE_SIZE_LIMITS.LINE_COUNT_LIMIT) {
            try {
                const encoding = await this.detectTextEncoding(path);
                let lineCount: number;
                if (encoding === 'utf8') {
                    lineCount = countLinesInBuffer(await fs.readFile(path));
                } else {
                    let content = await fs.readFile(path, encoding);
                    if (content.charCodeAt(0) === 0xfeff) content = content.slice(1);
                    lineCount = TextFileHandler.countLines(content);
                }
                info.metadata!.lineCount = lineCount;
            } catch (error) {
                // If reading fails, skip line count
            }
        }

        return info;
    }

    // ========================================================================
    // Private Helper Methods (extracted from filesystem.ts)
    // ========================================================================

    /**
     * Count lines in text content
     * Made static and public for use by other modules (e.g., writeFile telemetry in filesystem.ts)
     */
    static countLines(content: string): number {
        if (content.length === 0) return 0;
        // Native indexOf avoids allocating an array of every line during writes.
        let lines = 1;
        for (let pos = content.indexOf('\n'); pos !== -1; pos = content.indexOf('\n',pos + 1)) lines++;
        return content.endsWith('\n') ? lines - 1 : lines;
    }

    /**
     * Get file line count (for files under size limit)
     */
    private async getFileLineCount(
        filePath: string,
        signal?: AbortSignal,
        encoding: 'utf8' | 'utf16le' = 'utf8'
    ): Promise<number | undefined> {
        try {
            const stats = await fs.stat(filePath);
            if (stats.size < FILE_SIZE_LIMITS.LINE_COUNT_LIMIT) {
                let content = await fs.readFile(filePath, { encoding, signal });
                if (encoding === 'utf16le' && content.charCodeAt(0) === 0xfeff) {
                    content = content.slice(1);
                }
                return TextFileHandler.countLines(content);
            }
        } catch (error) {
            // If we can't read the file, return undefined
        }
        return undefined;
    }

    /**
     * Generate enhanced status message
     */
    private generateEnhancedStatusMessage(
        readLines: number,
        offset: number,
        totalLines?: number,
        isNegativeOffset: boolean = false
    ): string {
        if (isNegativeOffset) {
            if (totalLines !== undefined) {
                return `[Reading last ${readLines} lines (total: ${totalLines} lines)]`;
            } else {
                return `[Reading last ${readLines} lines]`;
            }
        } else {
            if (totalLines !== undefined) {
                const endLine = offset + readLines;
                const remainingLines = Math.max(0, totalLines - endLine);

                if (offset === 0) {
                    return `[Reading ${readLines} lines from start (total: ${totalLines} lines, ${remainingLines} remaining)]`;
                } else {
                    return `[Reading ${readLines} lines from line ${offset} (total: ${totalLines} lines, ${remainingLines} remaining)]`;
                }
            } else {
                if (offset === 0) {
                    return `[Reading ${readLines} lines from start]`;
                } else {
                    return `[Reading ${readLines} lines from line ${offset}]`;
                }
            }
        }
    }

    /**
     * Split text into lines while preserving line endings
     * Made static and public for use by other modules (e.g., readFileInternal in filesystem.ts)
     */
    static splitLinesPreservingEndings(content: string): string[] {
        if (!content) return [''];

        const lines: string[] = [];
        let currentLine = '';

        for (let i = 0; i < content.length; i++) {
            const char = content[i];
            currentLine += char;

            if (char === '\n') {
                lines.push(currentLine);
                currentLine = '';
            } else if (char === '\r') {
                if (i + 1 < content.length && content[i + 1] === '\n') {
                    currentLine += content[i + 1];
                    i++;
                }
                lines.push(currentLine);
                currentLine = '';
            }
        }

        if (currentLine) {
            lines.push(currentLine);
        }

        return lines;
    }

    /**
     * Read file with smart positioning for optimal performance
     */
    private async readFileWithSmartPositioning(
        filePath: string,
        offset: number,
        length: number,
        mimeType: string,
        includeStatusMessage: boolean = true,
        signal?: AbortSignal
    ): Promise<FileResult> {
        const stats = await fs.stat(filePath);
        const fileSize = stats.size;
        // Fast path: for ordinary small UTF-8 files the same read supplies the
        // encoding probe, total lines and requested window. Avoid opening and
        // closing the file a second time just to inspect two BOM bytes.
        let encoding: 'utf8' | 'utf16le' = 'utf8';
        if (fileSize < FILE_SIZE_LIMITS.LINE_COUNT_LIMIT) {
            const buf = await fs.readFile(filePath, { signal });
            const utf16Bom = buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe;
            if (utf16Bom) encoding = 'utf16le';
            if (!utf16Bom && !hasLoneCR(buf)) {
                const total = countLinesInBuffer(buf);
                const isNegative = offset < 0;
                const first = isNegative ? Math.max(0, total - Math.abs(offset)) : offset;
                const count = isNegative ? Math.abs(offset) : length;
                const start = lineStartOffset(buf, first);
                const end = lineStartOffset(buf, count, start);
                const lines = bytesToLines(buf, start, end);
                const body = lines.join('\n');
                const content = includeStatusMessage
                    ? `${this.generateEnhancedStatusMessage(lines.length, offset, total, isNegative)}\n\n${body}`
                    : body;
                return { content, mimeType, metadata: {} };
            }
        }

        // Only large files require a separate encoding probe.
        if (fileSize >= FILE_SIZE_LIMITS.LINE_COUNT_LIMIT)
            encoding = await this.detectTextEncoding(filePath);

        // BRC fast path: large UTF-8 files, positive offset. Scan chunks for newline bytes to find the
        // exact window (previously a byte-position estimate that could land on the wrong line).
        if (encoding === 'utf8' && offset > 0 && fileSize >= FILE_SIZE_LIMITS.LINE_COUNT_LIMIT) {
            const fast = await this.readWindowByScanning(filePath, offset, length, signal);
            if (fast) {
                const body = fast.join('\n');
                const content = includeStatusMessage
                    ? `${this.generateEnhancedStatusMessage(fast.length, offset, undefined, false)}\n\n${body}`
                    : body;
                return { content, mimeType, metadata: {} };
            }
        }

        const totalLines = await this.getFileLineCount(filePath, signal, encoding);

        // UTF-16LE needs character-aware streaming. Skip the two-byte BOM and keep
        // the same line pagination/status semantics as ordinary text reads.
        if (encoding === 'utf16le') {
            if (offset < 0) {
                return await this.readFromEndWithReadline(
                    filePath, Math.abs(offset), mimeType, includeStatusMessage,
                    totalLines, signal, 'utf16le', 2
                );
            }
            return await this.readFromStartWithReadline(
                filePath, offset, length, mimeType, includeStatusMessage,
                totalLines, signal, 'utf16le', 2
            );
        }

        // For negative offsets (tail behavior), use reverse reading
        if (offset < 0) {
            const requestedLines = Math.abs(offset);

            if (fileSize > FILE_SIZE_LIMITS.LARGE_FILE_THRESHOLD &&
                requestedLines <= READ_PERFORMANCE_THRESHOLDS.SMALL_READ_THRESHOLD) {
                return await this.readLastNLinesReverse(filePath, requestedLines, mimeType, includeStatusMessage, totalLines, signal);
            } else {
                return await this.readFromEndWithReadline(filePath, requestedLines, mimeType, includeStatusMessage, totalLines, signal);
            }
        }
        // For positive offsets
        else {
            if (fileSize < FILE_SIZE_LIMITS.LARGE_FILE_THRESHOLD || offset === 0) {
                return await this.readFromStartWithReadline(filePath, offset, length, mimeType, includeStatusMessage, totalLines, signal);
            } else {
                if (offset > READ_PERFORMANCE_THRESHOLDS.DEEP_OFFSET_THRESHOLD) {
                    return await this.readFromStartWithReadline(filePath, offset, length, mimeType, includeStatusMessage, totalLines, signal);
                } else {
                    return await this.readFromStartWithReadline(filePath, offset, length, mimeType, includeStatusMessage, totalLines, signal);
                }
            }
        }
    }

    /**
     * BRC: lines [offset, offset+length) of a large UTF-8 file, found by scanning 1 MB chunks for
     * newline bytes; only the requested window is decoded. Returns null (caller falls back to the
     * original readers) if a lone \r is seen before the window is complete.
     */
    private async readWindowByScanning(
        filePath: string,
        offset: number,
        length: number,
        signal?: AbortSignal
    ): Promise<string[] | null> {
        const fd = await fs.open(filePath, 'r');
        try {
            const chunk = Buffer.allocUnsafe(SCAN_CHUNK);
            let filePos = 0;
            let line = 0;               // line number at the scan position
            const parts: Buffer[] = []; // bytes of the requested window
            let collected = 0;          // complete lines collected
            for (;;) {
                if (signal?.aborted) {
                    const err = new Error('Read aborted') as NodeJS.ErrnoException;
                    err.code = 'ABORT_ERR';
                    throw err;
                }
                const { bytesRead } = await fd.read(chunk, 0, SCAN_CHUNK, filePos);
                if (bytesRead === 0) break;
                if (hasLoneCR(chunk, bytesRead)) return null;
                let pos = 0;
                while (line < offset) {
                    const i = chunk.indexOf(NL, pos);
                    if (i === -1 || i >= bytesRead) { pos = bytesRead; break; }
                    pos = i + 1;
                    line++;
                }
                if (line >= offset) {
                    const winStart = pos;
                    while (collected < length) {
                        const i = chunk.indexOf(NL, pos);
                        if (i === -1 || i >= bytesRead) { pos = bytesRead; break; }
                        pos = i + 1;
                        collected++;
                    }
                    if (pos > winStart) parts.push(Buffer.from(chunk.subarray(winStart, pos)));
                    if (collected >= length) break;
                }
                filePos += bytesRead;
            }
            const window = Buffer.concat(parts);
            return bytesToLines(window, 0, window.length);
        } finally {
            await fd.close();
        }
    }

    /**
     * Read last N lines efficiently by reading file backwards
     */
    private async readLastNLinesReverse(
        filePath: string,
        n: number,
        mimeType: string,
        includeStatusMessage: boolean = true,
        fileTotalLines?: number,
        signal?: AbortSignal
    ): Promise<FileResult> {
        const fd = await fs.open(filePath, 'r');
        try {
            const stats = await fd.stat();
            const fileSize = stats.size;

            let position = fileSize;
            let lines: string[] = [];
            let partialLine = '';

            while (position > 0 && lines.length < n) {
                if (signal?.aborted) {
                    const err = new Error('Read aborted') as NodeJS.ErrnoException;
                    err.code = 'ABORT_ERR';
                    throw err;
                }
                const readSize = Math.min(READ_PERFORMANCE_THRESHOLDS.CHUNK_SIZE, position);
                position -= readSize;

                const buffer = Buffer.alloc(readSize);
                await fd.read(buffer, 0, readSize, position);

                const chunk = buffer.toString('utf-8');
                const text = chunk + partialLine;
                const chunkLines = text.split('\n');

                partialLine = chunkLines.shift() || '';
                lines = chunkLines.concat(lines);
            }

            if (position === 0 && partialLine) {
                lines.unshift(partialLine);
            }

            const result = lines.slice(-n);
            const content = includeStatusMessage
                ? `${this.generateEnhancedStatusMessage(result.length, -n, fileTotalLines, true)}\n\n${result.join('\n')}`
                : result.join('\n');

            return { content, mimeType, metadata: {} };
        } finally {
            await fd.close();
        }
    }

    /**
     * Read from end using readline with circular buffer
     */
    private async readFromEndWithReadline(
        filePath: string,
        requestedLines: number,
        mimeType: string,
        includeStatusMessage: boolean = true,
        fileTotalLines?: number,
        signal?: AbortSignal,
        encoding?: BufferEncoding,
        start?: number
    ): Promise<FileResult> {
        const rl = createInterface({
            input: createReadStream(filePath, { signal, encoding, start }),
            crlfDelay: Infinity
        });

        const buffer: string[] = new Array(requestedLines);
        let bufferIndex = 0;
        let totalLines = 0;

        for await (const line of rl) {
            buffer[bufferIndex] = line;
            bufferIndex = (bufferIndex + 1) % requestedLines;
            totalLines++;
        }

        rl.close();

        let result: string[];
        if (totalLines >= requestedLines) {
            result = [
                ...buffer.slice(bufferIndex),
                ...buffer.slice(0, bufferIndex)
            ].filter(line => line !== undefined);
        } else {
            result = buffer.slice(0, totalLines);
        }

        const content = includeStatusMessage
            ? `${this.generateEnhancedStatusMessage(result.length, -requestedLines, fileTotalLines, true)}\n\n${result.join('\n')}`
            : result.join('\n');

        return { content, mimeType, metadata: {} };
    }

    /**
     * Read from start/middle using readline
     */
    private async readFromStartWithReadline(
        filePath: string,
        offset: number,
        length: number,
        mimeType: string,
        includeStatusMessage: boolean = true,
        fileTotalLines?: number,
        signal?: AbortSignal,
        encoding?: BufferEncoding,
        start?: number
    ): Promise<FileResult> {
        const input = createReadStream(filePath, { signal, encoding, start });
        const rl = createInterface({ input, crlfDelay: Infinity });

        const result: string[] = [];
        let lineNumber = 0;

        try {
            for await (const line of rl) {
                if (lineNumber >= offset && result.length < length) result.push(line);
                if (result.length >= length) break;
                lineNumber++;
            }
        } finally {
            rl.close();
            input.destroy(); // A ranged read must not leave a paused file stream open.
        }

        if (includeStatusMessage) {
            const statusMessage = this.generateEnhancedStatusMessage(result.length, offset, fileTotalLines, false);
            const content = `${statusMessage}\n\n${result.join('\n')}`;
            return { content, mimeType, metadata: {} };
        } else {
            const content = result.join('\n');
            return { content, mimeType, metadata: {} };
        }
    }

    /**
     * Read from estimated byte position for very large files
     */
    private async readFromEstimatedPosition(
        filePath: string,
        offset: number,
        length: number,
        mimeType: string,
        includeStatusMessage: boolean = true,
        fileTotalLines?: number,
        signal?: AbortSignal
    ): Promise<FileResult> {
        // First, do a quick scan to estimate lines per byte
        const rl = createInterface({
            input: createReadStream(filePath, { signal }),
            crlfDelay: Infinity
        });

        let sampleLines = 0;
        let bytesRead = 0;

        for await (const line of rl) {
            bytesRead += Buffer.byteLength(line, 'utf-8') + 1;
            sampleLines++;
            if (bytesRead >= READ_PERFORMANCE_THRESHOLDS.SAMPLE_SIZE) break;
        }

        rl.close();

        if (sampleLines === 0) {
            return await this.readFromStartWithReadline(filePath, offset, length, mimeType, includeStatusMessage, fileTotalLines, signal);
        }

        // Estimate position
        const avgLineLength = bytesRead / sampleLines;
        const estimatedBytePosition = Math.floor(offset * avgLineLength);

        const fd = await fs.open(filePath, 'r');
        try {
            const stats = await fd.stat();
            const startPosition = Math.min(estimatedBytePosition, stats.size);

            const stream = createReadStream(filePath, { start: startPosition, signal });
            const rl2 = createInterface({
                input: stream,
                crlfDelay: Infinity
            });

            const result: string[] = [];
            let firstLineSkipped = false;

            for await (const line of rl2) {
                if (!firstLineSkipped && startPosition > 0) {
                    firstLineSkipped = true;
                    continue;
                }

                if (result.length < length) {
                    result.push(line);
                } else {
                    break;
                }
            }

            rl2.close();

            const content = includeStatusMessage
                ? `${this.generateEnhancedStatusMessage(result.length, offset, fileTotalLines, false)}\n\n${result.join('\n')}`
                : result.join('\n');

            return { content, mimeType, metadata: {} };
        } finally {
            await fd.close();
        }
    }
}
