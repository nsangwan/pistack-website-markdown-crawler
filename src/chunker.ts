import type { Chunk } from './types.js';

export const estimateTokens = (text: string) => Math.ceil(text.length / 4);

export class ChunkSizeLimitError extends Error {}

export function chunkMarkdown(markdown: string, size: number, overlap = 0, maxBytes = Infinity): Chunk[] {
    if (!Number.isSafeInteger(size) || !Number.isSafeInteger(overlap) || size < 2 || overlap < 0 || overlap >= size) {
        throw new RangeError('Chunk size must be at least 2 and overlap must be smaller than chunk size');
    }

    const boundary = (index: number) => {
        const unit = markdown.charCodeAt(index);
        return unit >= 0xdc00 && unit <= 0xdfff ? index - 1 : index;
    };

    const chunks: Chunk[] = [];
    let bytes = 2; // JSON array brackets.
    for (let start = 0; start < markdown.length; ) {
        let end = boundary(Math.min(start + size, markdown.length));
        if (end < markdown.length) {
            const min = start + Math.max(Math.ceil(size * 0.65), overlap + 1);
            const paragraph = markdown.lastIndexOf('\n\n', end - 2) + 2;
            const line = markdown.lastIndexOf('\n', end - 1) + 1;
            if (paragraph >= min) end = paragraph;
            else if (line >= min) end = line;
        }
        const text = markdown.slice(start, end);
        const chunk = { index: chunks.length, startChar: start, endChar: end, markdown: text, estimatedTokens: estimateTokens(text) };
        if (Number.isFinite(maxBytes)) {
            bytes += Buffer.byteLength(JSON.stringify(chunk)) + Number(chunks.length > 0);
            if (bytes > maxBytes) throw new ChunkSizeLimitError();
        }
        chunks.push(chunk);
        if (end === markdown.length) break;
        const next = boundary(end - overlap);
        // When the overlap would prevent progress, advance past one Unicode code point.
        start = next > start ? next : start + (markdown.codePointAt(start)! > 0xffff ? 2 : 1);
    }
    return chunks;
}
