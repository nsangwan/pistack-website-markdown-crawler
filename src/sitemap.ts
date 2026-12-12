import { load } from 'cheerio';
import { normalizeUrl, SkippedRequest, type HttpGet } from './http.js';

export function parseSitemap(xml: string, base: string) {
    const $ = load(xml, { xml: true });
    const root = $.root().children().first();
    const localName = (name: string) => name.split(':').at(-1);
    const kind = localName(root.prop('tagName')?.toLowerCase() ?? '');
    if (kind !== 'urlset' && kind !== 'sitemapindex') return null;
    const entryName = kind === 'urlset' ? 'url' : 'sitemap';
    const urls = root.children().toArray().flatMap((entry) => {
        if (localName(entry.name) !== entryName) return [];
        const loc = $(entry).children().toArray().find((child) => localName(child.name) === 'loc');
        const value = loc && $(loc).text().trim();
        const url = value && normalizeUrl(value, base);
        return url ? [url] : [];
    });
    return kind === 'urlset' ? { pages: urls, sitemaps: [] } : { pages: [], sitemaps: urls };
}

export function parseLlms(text: string, base: string): string[] {
    const urls = new Set<string>();
    let fence: string | undefined;
    for (const line of text.split(/\r?\n/)) {
        const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
        if (marker && (!fence || (marker[0] === fence[0] && marker.length >= fence.length))) {
            fence = fence ? undefined : marker;
            continue;
        }
        if (fence || /^\s*</.test(line)) continue;
        for (const match of line.matchAll(/(?<!!)\[[^\]]+\]\(\s*(?:<([^>]+)>|((?:[^\s()]|\([^\s()]*\))+))/g)) {
            const target = match[1] ?? match[2];
            if (target.startsWith('#')) continue;
            const url = normalizeUrl(target, base);
            if (url) urls.add(url);
        }
    }
    return [...urls];
}

export async function discover(
    origin: string,
    mode: 'auto' | 'sitemap',
    robotsSitemaps: string[],
    explicitSitemaps: string[],
    get: HttpGet,
    beforeRequest: (url: string) => Promise<void>,
    isEligible: (url: string) => boolean,
    onError: (url: string, error: unknown) => void,
): Promise<string[]> {
    async function read(url: string, optional: boolean, maxBytes?: number) {
        try {
            const result = await get(url, { beforeRequest, maxBytes });
            if (result.status >= 200 && result.status < 300) return result;
            if (!optional || ![404, 410].includes(result.status)) throw new Error(`HTTP ${result.status}`);
        } catch (error) {
            if (!(error instanceof SkippedRequest)) onError(url, error);
        }
    }

    const pages = new Set<string>();
    if (mode === 'auto') {
        const files = await Promise.all(['/llms.txt', '/llms-full.txt'].map((path) =>
            read(new URL(path, origin).href, true)));
        for (const file of files) {
            if (!file) continue;
            if (file.contentType === 'text/html' && /^\s*</.test(file.body)) continue;
            for (const url of parseLlms(file.body, file.url)) if (isEligible(url)) pages.add(url);
        }
    }

    const fallback = new URL('/sitemap.xml', origin).href;
    const queue = [...new Set(explicitSitemaps.length ? explicitSitemaps : [...robotsSitemaps, fallback])];
    const visited = new Set(queue);
    // Bound discovery separately from content requests to tolerate very large indexes.
    for (let cursor = 0; cursor < queue.length;) {
        const batch = queue.slice(cursor, cursor + 4);
        cursor += batch.length;
        const documents = await Promise.all(batch.map((url) =>
            read(url, url === fallback && !robotsSitemaps.includes(url) && !explicitSitemaps.length, 52_428_800)));
        for (const document of documents) {
            if (!document) continue;
            const sitemap = parseSitemap(document.body, document.url);
            if (!sitemap) {
                const optional = document.url === fallback && !robotsSitemaps.includes(fallback) && !explicitSitemaps.length;
                const html = document.contentType === 'text/html' || /^\s*(?:<!doctype html|<html)/i.test(document.body);
                if (!optional || !html) {
                    onError(document.url, new Error('Expected a sitemap urlset or sitemapindex'));
                }
                continue;
            }
            for (const url of sitemap.pages) if (isEligible(url)) pages.add(url);
            for (const url of sitemap.sitemaps) {
                if (visited.has(url) || queue.length >= 1000) continue;
                visited.add(url);
                queue.push(url);
            }
        }
    }
    return [...pages];
}
