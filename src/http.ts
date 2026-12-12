import { createGunzip } from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const BOT_NAME = 'PiStackCrawler';
const MAX_REDIRECTS = 5;
const MAX_PAGE_BYTES = 4 * 1024 * 1024;

export function normalizeUrl(value: string, base?: string): string | undefined {
    try {
        const url = new URL(value, base);
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return;
        url.hash = '';
        return url.href;
    } catch {
        return undefined;
    }
}

export class SkippedRequest extends Error {}

export interface HttpDocument {
    url: string;
    status: number;
    contentType: string;
    body: string;
}

export function createHttp(fetcher: typeof fetch = fetch) {
    return async function get(
        initialUrl: string,
        options: {
            beforeRequest?: (url: string) => Promise<void> | void;
            maxBytes?: number;
            accept?: (contentType: string) => boolean;
            signal?: AbortSignal;
        } = {},
    ): Promise<HttpDocument> {
        const { beforeRequest, maxBytes = MAX_PAGE_BYTES, accept } = options;
        let url = initialUrl;
        for (let redirects = 0; ; redirects++) {
            options.signal?.throwIfAborted();
            await beforeRequest?.(url);
            const timeout = AbortSignal.timeout(15_000);
            const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
            const response = await fetcher(url, {
                redirect: 'manual',
                signal,
                headers: { 'user-agent': BOT_NAME },
            });
            const contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() ?? '';
            const location = response.headers.get('location');
            if ([301, 302, 303, 307, 308].includes(response.status) && location) {
                await response.body?.cancel();
                const target = normalizeUrl(location, url);
                if (!target || redirects >= MAX_REDIRECTS) throw new Error('Invalid or excessive redirects');
                url = target;
                continue;
            }
            if (!response.ok) {
                await response.body?.cancel();
                return { url, status: response.status, contentType, body: '' };
            }
            if (accept && !accept(contentType)) {
                await response.body?.cancel();
                throw new SkippedRequest('unsupportedContentType');
            }
            if (!response.body) return { url, status: response.status, contentType, body: '' };

            const reader = response.body.getReader();
            async function* readBytes() {
                let done = false;
                try {
                    for (;;) {
                        const result = await reader.read();
                        if (result.done) {
                            done = true;
                            break;
                        }
                        if (result.value.length) yield Buffer.from(result.value);
                    }
                } finally {
                    if (!done) await reader.cancel().catch(() => undefined);
                    reader.releaseLock();
                }
            }
            const source = readBytes();
            const parts: Buffer[] = [];
            let size = 0;
            try {
                // Node fetch decodes Content-Encoding. Standalone .gz files retain the gzip magic bytes.
                let first = (await source.next()).value ?? Buffer.alloc(0);
                if (first.length === 1) {
                    first = Buffer.concat([first, (await source.next()).value ?? Buffer.alloc(0)]);
                }
                const bytes = Readable.from((async function* () {
                    yield first;
                    yield* source;
                })());
                const collect = async (stream: AsyncIterable<Buffer>) => {
                    for await (const chunk of stream) {
                        size += chunk.length;
                        if (size > maxBytes) throw new Error(`Response exceeds ${maxBytes} bytes`);
                        parts.push(chunk);
                    }
                };
                if (first[0] === 0x1f && first[1] === 0x8b) await pipeline(bytes, createGunzip(), collect);
                else await collect(bytes);
            } finally {
                await source.return(undefined);
            }
            const charset = /charset\s*=\s*["']?([^\s;"']+)/i.exec(response.headers.get('content-type') ?? '')?.[1];
            let decoder: TextDecoder;
            try {
                decoder = new TextDecoder(charset);
            } catch {
                decoder = new TextDecoder();
            }
            return { url, status: response.status, contentType, body: decoder.decode(Buffer.concat(parts, size)) };
        }
    };
}

export type HttpGet = ReturnType<typeof createHttp>;
