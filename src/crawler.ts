import { createHash } from 'node:crypto';
import { Minimatch } from 'minimatch';
import { chunkMarkdown, ChunkSizeLimitError } from './chunker.js';
import { createHttp, normalizeUrl, SkippedRequest } from './http.js';
import { extractPage } from './markdown.js';
import { createRobots } from './robots.js';
import { discover } from './sitemap.js';
import type { CrawlInput, CrawlServices, Mode, Page, Summary } from './types.js';

const PAGE_EVENT = 'page-extracted';
const MAX_DATASET_ITEM_BYTES = 9_000_000;
const MODES: Mode[] = ['auto', 'sitemap', 'crawl', 'urls'];

function integer(name: keyof CrawlInput, value: unknown, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER) {
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
        throw new Error(`${name} must be an integer between ${min} and ${max}`);
    }
    return value;
}

function boolean(name: keyof CrawlInput, value: unknown, fallback: boolean) {
    if (value === undefined) return fallback;
    if (typeof value !== 'boolean') throw new Error(`${name} must be a boolean`);
    return value;
}

function matcher(pattern: string): (path: string) => boolean {
    const literal = /^\/(.+)\/([imsu]+)$/.exec(pattern);
    if (pattern.startsWith('regex:') || pattern.startsWith('^') || literal) {
        const regex = literal ? new RegExp(literal[1], literal[2]) : new RegExp(pattern.replace(/^regex:/, ''));
        return (path) => regex.test(path);
    }
    const glob = new Minimatch(pattern.startsWith('/') ? pattern : `/${pattern}`, { dot: true });
    return (path) => glob.match(path);
}

export function createPathFilter(includeGlobs: unknown = [], excludeGlobs: unknown = []) {
    function compile(value: unknown, name: string) {
        if (!Array.isArray(value) || value.some((pattern) => typeof pattern !== 'string' || !pattern.trim())) {
            throw new Error(`${name} must be an array of non-empty glob strings or regular expressions`);
        }
        return (value as string[]).map(matcher);
    }

    const include = compile(includeGlobs, 'includeGlobs');
    const exclude = compile(excludeGlobs, 'excludeGlobs');
    return {
        includes: (pathname: string) => !include.length || include.some((match) => match(pathname)),
        excludes: (pathname: string) => exclude.some((match) => match(pathname)),
    };
}

function validateInput(raw: unknown) {
    if (!raw || typeof raw !== 'object') throw new Error('Actor input must be an object');
    const input = raw as Partial<CrawlInput>;
    const mode = input.mode === undefined ? 'auto' : input.mode;
    if (!MODES.includes(mode)) throw new Error('mode must be auto, sitemap, crawl, or urls');
    if (!Array.isArray(input.startUrls) || !input.startUrls.length) throw new Error('startUrls must contain at least one URL');
    const startUrls = [...new Set(input.startUrls.map((entry, index) => {
        const value = typeof entry === 'string' ? entry : entry?.url;
        const url = typeof value === 'string' && normalizeUrl(value);
        if (!url) throw new Error(`startUrls[${index}] must be an absolute HTTP(S) URL without credentials`);
        return url;
    }))];
    const chunkSizeChars = integer('chunkSizeChars', input.chunkSizeChars, 0, 0, 100_000);
    const chunkOverlapChars = integer('chunkOverlapChars', input.chunkOverlapChars, 0, 0);
    if (chunkSizeChars === 1 || (chunkOverlapChars > 0 && chunkOverlapChars >= chunkSizeChars)) {
        throw new Error('chunkSizeChars must be 0 or at least 2, and nonzero overlap must be smaller than chunk size');
    }
    return {
        mode, startUrls, chunkSizeChars, chunkOverlapChars,
        filter: createPathFilter(input.includeGlobs, input.excludeGlobs),
        sameDomainOnly: boolean('sameDomainOnly', input.sameDomainOnly, true),
        respectRobotsTxt: boolean('respectRobotsTxt', input.respectRobotsTxt, true),
        deduplicateByContentHash: boolean('deduplicateByContentHash', input.deduplicateByContentHash, true),
        maxPages: integer('maxPages', input.maxPages, 100, 1, 10_000),
        maxDepth: integer('maxDepth', input.maxDepth, 3, 0),
        concurrency: integer('concurrency', input.concurrency, 8, 1, 64),
        minWordCount: integer('minWordCount', input.minWordCount, 20, 0),
    };
}

interface Candidate {
    url: string;
    depth: number;
    follow: boolean;
    seed: boolean;
}

const contentTypes = new Set(['', 'text/html', 'application/xhtml+xml', 'text/markdown', 'text/x-markdown', 'text/plain']);

export async function runCrawler(rawInput: unknown, services: CrawlServices): Promise<Summary> {
    const summary: Summary = {
        mode: 'auto', pagesCrawled: 0, pagesExtracted: 0, pagesSkipped: 0, pagesDeduped: 0,
        skippedByReason: {}, totalWords: 0, totalEstimatedTokens: 0, errorCount: 0, errors: [],
        eventChargeLimitReached: false, startedAt: new Date().toISOString(), finishedAt: '',
    };
    function report(stage: Summary['errors'][number]['stage'], url: string, error: unknown) {
        summary.errorCount++;
        if (summary.errors.length < 1000) {
            summary.errors.push({ url, stage, message: (error instanceof Error ? error.message : String(error)).slice(0, 1000) });
        }
    }
    function skip(reason: string, count = 1) {
        summary.pagesSkipped += count;
        summary.skippedByReason[reason] = (summary.skippedByReason[reason] ?? 0) + count;
    }

    let stage: 'run' | 'billing' = 'run';
    try {
        const input = validateInput(rawInput);
        summary.mode = input.mode;
        stage = 'billing';
        const start = await services.chargeStart();
        let pageBudget = start.chargeableWithinLimit?.[PAGE_EVENT] ?? Infinity;
        // A successful start can exhaust the more expensive start event while leaving room for page events.
        if ((start.eventChargeLimitReached && !start.chargedCount) || pageBudget === 0) {
            summary.eventChargeLimitReached = true;
            return summary;
        }
        stage = 'run';

        const get = createHttp(services.fetch);
        const discoveryError = (url: string, error: unknown) => report('discovery', url, error);
        const robots = createRobots(get, discoveryError);
        const seedsByOrigin = new Map<string, string[]>();
        const hosts = new Set<string>();
        for (const url of input.startUrls) {
            const { origin, hostname } = new URL(url);
            hosts.add(hostname);
            const seeds = seedsByOrigin.get(origin) ?? [];
            seeds.push(url);
            seedsByOrigin.set(origin, seeds);
        }

        const inScope = (hostname: string) => !input.sameDomainOnly || hosts.has(hostname);
        function isEligible(url: string) {
            const { hostname, pathname } = new URL(url);
            return inScope(hostname) && !input.filter.excludes(pathname) && input.filter.includes(pathname);
        }

        async function beforeRequest(url: string, candidate?: Candidate) {
            const { origin, hostname, pathname } = new URL(url);
            if (!inScope(hostname)) throw new SkippedRequest('outsideDomain');
            if (candidate && (input.filter.excludes(pathname) || (!candidate.seed && !input.filter.includes(pathname)))) {
                throw new SkippedRequest('filtered');
            }
            if (input.respectRobotsTxt) {
                const rules = await robots.forOrigin(origin);
                if (!rules.allows(url)) throw new SkippedRequest('robotsDenied');
                await robots.wait(origin, rules.crawlDelayMs);
            }
        }

        const queue: Candidate[] = [];
        const seen = new Set<string>();
        const fetched = new Set<string>();
        const hashes = new Set<string>();
        function enqueue(url: string, depth: number, follow: boolean, seed = false) {
            if (seen.has(url)) return;
            seen.add(url);
            const { hostname, pathname } = new URL(url);
            if (!inScope(hostname)) return;
            if (input.filter.excludes(pathname) || (!seed && !input.filter.includes(pathname))) {
                skip('filtered');
                return;
            }
            queue.push({ url, depth, follow, seed });
        }

        for (const [origin, seeds] of seedsByOrigin) {
            if (input.mode === 'auto' || input.mode === 'sitemap') {
                const { sitemaps } = await robots.forOrigin(origin);
                const explicitSitemaps = seeds.filter((url) => /\.xml(?:\.gz)?$/i.test(new URL(url).pathname));
                const discovered = await discover(origin, input.mode, sitemaps, explicitSitemaps, get, beforeRequest, isEligible, discoveryError);
                if (discovered.length || input.mode === 'sitemap') {
                    for (const url of discovered) enqueue(url, 0, false);
                    continue;
                }
            }
            const follow = input.mode !== 'urls';
            for (const url of seeds) enqueue(url, 0, follow, follow);
        }

        for (let cursor = 0; cursor < queue.length && summary.pagesCrawled < input.maxPages;) {
            const batch: Candidate[] = [];
            const size = Math.min(input.concurrency, input.maxPages - summary.pagesCrawled, pageBudget);
            // Finish each BFS depth before starting requests at the next depth.
            const depth = queue[cursor].depth;
            while (cursor < queue.length && queue[cursor].depth === depth && batch.length < size) {
                const candidate = queue[cursor++];
                if (fetched.has(candidate.url)) skip('duplicateUrl');
                else batch.push(candidate);
            }

            const results = await Promise.all(batch.map(async (candidate) => {
                let attempted = false;
                try {
                    const document = await get(candidate.url, {
                        accept: (type) => contentTypes.has(type),
                        beforeRequest: async (url) => {
                            await beforeRequest(url, candidate);
                            if (!attempted) {
                                attempted = true;
                                summary.pagesCrawled++;
                            }
                        },
                    });
                    if (document.status < 200 || document.status >= 300) throw new Error(`HTTP ${document.status}`);
                    return extractPage(document);
                } catch (error) {
                    if (error instanceof SkippedRequest) skip(error.message);
                    else {
                        skip('error');
                        report('page', candidate.url, error);
                    }
                    return undefined;
                }
            }));

            const pages: Page[] = [];
            for (const [index, result] of results.entries()) {
                if (!result) continue;
                const candidate = batch[index];
                const { page, crawlLinks } = result;
                if (fetched.has(page.url)) {
                    skip('duplicateUrl');
                    continue;
                }
                fetched.add(page.url);
                if (candidate.follow && depth < input.maxDepth) {
                    for (const url of crawlLinks) enqueue(url, depth + 1, true);
                }
                if (!isEligible(page.url)) {
                    skip('filtered');
                    continue;
                }
                if (!page.markdown || page.wordCount < input.minWordCount) {
                    skip('thinContent');
                    continue;
                }
                const hash = input.deduplicateByContentHash
                    ? createHash('sha256').update(page.markdown).digest('hex')
                    : undefined;
                if (hash && hashes.has(hash)) {
                    skip('duplicateContent');
                    summary.pagesDeduped++;
                    continue;
                }
                const remainingBytes = MAX_DATASET_ITEM_BYTES - Buffer.byteLength(JSON.stringify(page));
                try {
                    if (remainingBytes <= 0) throw new ChunkSizeLimitError();
                    if (input.chunkSizeChars) {
                        page.chunks = chunkMarkdown(page.markdown, input.chunkSizeChars, input.chunkOverlapChars, remainingBytes - 10);
                    }
                } catch (error) {
                    if (!(error instanceof ChunkSizeLimitError)) throw error;
                    skip('datasetItemTooLarge');
                    report('page', page.url, new Error('Page and chunks exceed the dataset item size limit'));
                    continue;
                }
                if (hash) hashes.add(hash);
                pages.push(page);
            }

            if (!pages.length) continue;
            stage = 'billing';
            const result = await services.pushPages(pages);
            stage = 'run';
            for (const page of pages.slice(0, result.chargedCount)) {
                summary.pagesExtracted++;
                summary.totalWords += page.wordCount;
                summary.totalEstimatedTokens += page.estimatedTokens;
            }
            pageBudget = result.chargeableWithinLimit?.[PAGE_EVENT] ?? pageBudget - result.chargedCount;
            if (result.eventChargeLimitReached || result.chargedCount < pages.length || pageBudget === 0) {
                if (result.chargedCount < pages.length) skip('chargeLimit', pages.length - result.chargedCount);
                summary.eventChargeLimitReached = true;
                break;
            }
        }
        return summary;
    } catch (error) {
        report(stage, '', error);
        throw error;
    } finally {
        summary.finishedAt = new Date().toISOString();
        await services.saveSummary(summary);
    }
}
