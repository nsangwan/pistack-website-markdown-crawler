import { gzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { runCrawler } from '../src/crawler.js';
import type { CrawlInput, Page, Summary } from '../src/types.js';

const site = 'https://example.test';
const outside = 'https://outside.test';
const baseInput: CrawlInput = { startUrls: [site], minWordCount: 1 };
const html = (body: string) => new Response(`<main>${body}</main>`, { headers: { 'content-type': 'text/html' } });
const missing = () => new Response(null, { status: 404 });

function fixture(routes: Record<string, () => Response | Promise<Response>>) {
    const fetcher = vi.fn<typeof fetch>(async (input) => {
        const url = new URL(String(input));
        const route = routes[url.href] ?? (url.origin === site ? routes[url.pathname + url.search] : undefined);
        return route ? route() : missing();
    });
    const pages: Page[] = [];
    const chargeStart = vi.fn(async () => ({ chargedCount: 1, eventChargeLimitReached: false }));
    const pushPages = vi.fn(async (batch: Page[]) => {
        pages.push(...batch);
        return { chargedCount: batch.length, eventChargeLimitReached: false };
    });
    const saveSummary = vi.fn<(summary: Summary) => Promise<void>>(async () => undefined);
    return {
        fetcher, pages, chargeStart, pushPages, saveSummary,
        run: (input: Partial<CrawlInput> = {}) => runCrawler({ ...baseInput, ...input }, {
            fetch: fetcher, chargeStart, pushPages, saveSummary,
        }),
        requestedPaths: () => fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname),
    };
}

describe('crawl discovery and traversal', () => {
    it('combines both llms files with robots and default sitemap discovery and handles nested gzip indexes and cycles', async () => {
        const f = fixture({
            '/robots.txt': () => new Response('User-agent: *\nDisallow: /private\nSitemap: /indexes/root.xml'),
            '/llms.txt': () => new Response('# Docs\n- [Intro](/intro.md)'),
            '/llms-full.txt': () => new Response('# Full docs\n- [API](/api)'),
            '/sitemap.xml': () => new Response('<urlset><url><loc>/default-guide</loc></url></urlset>'),
            '/indexes/root.xml': () => new Response('<sitemapindex><sitemap><loc>nested.xml.gz</loc></sitemap></sitemapindex>'),
            '/indexes/nested.xml.gz': () => new Response(Uint8Array.from(gzipSync(
                '<sitemapindex><sitemap><loc>root.xml</loc></sitemap><sitemap><loc>pages.xml.gz</loc></sitemap></sitemapindex>',
            ))),
            '/indexes/pages.xml.gz': () => new Response(Uint8Array.from(gzipSync(
                '<urlset><url><loc>/intro.md</loc></url><url><loc>/library</loc></url><url><loc>/private</loc></url></urlset>',
            ))),
            '/intro.md': () => new Response('# Introduction', { headers: { 'content-type': 'text/markdown' } }),
            '/api': () => html('<h1>API Reference</h1><a href="/not-listed">Unlisted document</a>'),
            '/default-guide': () => html('<h1>Default sitemap guide</h1>'),
            '/library': () => html('<h1>Library document</h1>'),
        });
        const summary = await f.run();
        expect(f.pages.map(({ url }) => url)).toEqual(['/intro.md', '/api', '/default-guide', '/library'].map((path) => site + path));
        expect(f.requestedPaths().filter((path) => path === '/indexes/root.xml')).toHaveLength(1);
        expect(f.requestedPaths()).not.toContain('/private');
        expect(f.requestedPaths()).not.toContain('/not-listed');
        expect(summary).toMatchObject({ pagesExtracted: 4, pagesCrawled: 4, skippedByReason: { robotsDenied: 1 }, errorCount: 0 });
    });

    it('takes an explicit sitemap seed in sitemap mode and performs no llms or link discovery', async () => {
        const f = fixture({
            '/custom.xml': () => new Response('<urlset><url><loc>/one</loc></url></urlset>'),
            '/one': () => html('<h1>One</h1><a href="/two">Two</a>'),
        });
        await f.run({ mode: 'sitemap', startUrls: [`${site}/custom.xml`] });
        expect(f.pages.map(({ url }) => url)).toEqual([`${site}/one`]);
        expect(f.requestedPaths()).toEqual(['/robots.txt', '/custom.xml', '/one']);
    });

    it('falls back to BFS on HTML discovery fallback pages and follows navigation links through a thin seed', async () => {
        const f = fixture({
            '/sitemap.xml': () => html('Fallback page'),
            '/llms.txt': () => html('<a href="/bogus">Not an LLM index</a>'),
            '/': () => new Response('<nav><a href="/docs/one">One</a><a href="/docs/two">Two</a><a href="/docs/draft">Draft</a></nav><main></main>', {
                headers: { 'content-type': 'text/html' },
            }),
            '/docs/one': async () => {
                await new Promise((resolve) => setTimeout(resolve, 15));
                return html('<h1>One document</h1><a href="/docs/three">Three</a>');
            },
            '/docs/two': () => html('<h1>Two documents</h1>'),
            '/docs/three': () => html('<h1>Level two document</h1><a href="/docs/deep">Too deep</a>'),
        });
        const summary = await f.run({ includeGlobs: ['/docs/**'], excludeGlobs: ['**/draft'], maxDepth: 2 });
        expect(f.requestedPaths().slice(-4)).toEqual(['/', '/docs/one', '/docs/two', '/docs/three']);
        expect(f.pages.map(({ h1 }) => h1)).toEqual(['One document', 'Two documents', 'Level two document']);
        expect(summary).toMatchObject({ pagesExtracted: 3, pagesCrawled: 4, pagesSkipped: 2, errorCount: 0 });
    });

    it('honors crawl depth, per-run concurrency and the cap on actual content requests', async () => {
        let active = 0;
        let peak = 0;
        const leaf = (num: number) => async () => {
            active++;
            peak = Math.max(peak, active);
            await new Promise((resolve) => setTimeout(resolve, 15));
            active--;
            return html(`<h1>Leaf ${num}</h1><a href="/deep">Deeper</a>`);
        };
        const routes = {
            '/': () => html('<a href="/one">One</a><a href="/two">Two</a><a href="/three">Three</a>'),
            '/one': leaf(1), '/two': leaf(2), '/three': leaf(3),
        };
        const capped = fixture(routes);
        await capped.run({ mode: 'crawl', maxDepth: 2, maxPages: 3, concurrency: 2, respectRobotsTxt: false });
        expect(peak).toBe(2);
        expect(capped.requestedPaths()).toEqual(['/', '/one', '/two']);
        const shallow = fixture(routes);
        await shallow.run({ mode: 'crawl', maxDepth: 1, maxPages: 10, respectRobotsTxt: false });
        expect(shallow.requestedPaths()).toEqual(['/', '/one', '/two', '/three']);
    });

    it('rejects out-of-domain and robots-blocked redirects before fetching their targets', async () => {
        const f = fixture({
            '/robots.txt': () => new Response('User-agent: *\nDisallow: /restricted'),
            '/redirect': () => new Response(null, { status: 302, headers: { location: outside } }),
            '/protected': () => new Response(null, { status: 307, headers: { location: '/restricted' } }),
        });
        const input: Partial<CrawlInput> = {
            mode: 'urls', startUrls: [{ url: `${site}/redirect` }, `${site}/protected`],
        };
        const summary = await f.run(input);
        expect(f.requestedPaths()).toEqual(['/robots.txt', '/redirect', '/protected']);
        expect(summary).toMatchObject({ pagesCrawled: 2, pagesExtracted: 0, skippedByReason: { outsideDomain: 1, robotsDenied: 1 } });

        const unrestricted = fixture({
            '/redirect': () => new Response(null, { status: 301, headers: { location: outside } }),
            [`${outside}/`]: () => html('<h1>Cross-domain redirect</h1><a href="/unlisted">Unlisted</a>'),
        });
        await unrestricted.run({ ...input, startUrls: [`${site}/redirect`], sameDomainOnly: false, respectRobotsTxt: false });
        expect(unrestricted.pages.map(({ url }) => url)).toEqual([`${outside}/`]);
        expect(unrestricted.requestedPaths()).toEqual(['/redirect', '/']);
    });

    it('records errors, skips binary and thin content, and fails closed on an unavailable robots file', async () => {
        const f = fixture({
            '/removed': missing,
            '/thin': () => html('<h1>One</h1>'),
            '/pdf': () => new Response('pdf', { headers: { 'content-type': 'application/pdf' } }),
            '/good': () => html('<h1>Useful content here</h1>'),
        });
        const summary = await f.run({
            mode: 'urls', minWordCount: 2, startUrls: ['/removed', '/thin', '/pdf', '/good'].map((path) => site + path),
        });
        expect(summary).toMatchObject({
            pagesCrawled: 4, pagesExtracted: 1, skippedByReason: { error: 1, thinContent: 1, unsupportedContentType: 1 },
            errors: [{ stage: 'page', url: `${site}/removed`, message: 'HTTP 404' }], totalWords: 3,
        });
        const denied = fixture({ '/robots.txt': () => new Response(null, { status: 503 }) });
        expect(await denied.run({ mode: 'urls' })).toMatchObject({
            pagesCrawled: 0, pagesSkipped: 1, errors: [{ stage: 'discovery', message: 'HTTP 503' }],
        });
        expect(denied.requestedPaths()).toEqual(['/robots.txt']);
    });
});

describe('PPE and run summary', () => {
    it('deduplicates normalized URLs and SHA-256 Markdown before pushing and charging', async () => {
        const f = fixture({
            '/a': () => html('<h1>Mirrored content</h1>'),
            '/b': () => html('<h1>Mirrored content</h1><footer>Different boilerplate</footer>'),
            '/c': () => html('<h1>Original content</h1>'),
        });
        const input: Partial<CrawlInput> = {
            mode: 'urls', startUrls: ['/a', '/a#fragment', '/b', '/c'].map((path) => site + path),
            chunkSizeChars: 10, chunkOverlapChars: 2,
        };
        const summary = await f.run(input);
        expect(f.chargeStart).toHaveBeenCalledTimes(1);
        expect(f.pushPages).toHaveBeenCalledTimes(1);
        expect(f.pages.map(({ url }) => url)).toEqual([`${site}/a`, `${site}/c`]);
        expect(f.pages[0].chunks?.length).toBeGreaterThan(1);
        expect(summary).toMatchObject({
            pagesCrawled: 3, pagesExtracted: 2, pagesSkipped: 1, pagesDeduped: 1, totalWords: 4,
            totalEstimatedTokens: f.pages.reduce((total, page) => total + page.estimatedTokens, 0),
        });
        expect(f.saveSummary).toHaveBeenCalledWith(summary);
        f.pages.length = 0;
        expect((await f.run({ ...input, deduplicateByContentHash: false })).pagesExtracted).toBe(3);
    });

    it('halts before discovery if start or first page does not fit in the budget', async () => {
        const f = fixture({});
        f.chargeStart.mockResolvedValueOnce({ chargedCount: 0, eventChargeLimitReached: true });
        expect(await f.run()).toMatchObject({ eventChargeLimitReached: true, pagesCrawled: 0 });
        expect(f.fetcher).not.toHaveBeenCalled();
        const f2 = fixture({});
        f2.chargeStart.mockImplementation(async () => ({
            chargedCount: 1, eventChargeLimitReached: false, chargeableWithinLimit: { 'page-extracted': 0 },
        }));
        expect(await f2.run()).toMatchObject({ eventChargeLimitReached: true, pagesCrawled: 0 });
        expect(f2.fetcher).not.toHaveBeenCalled();
    });

    it('uses the page budget independently of the start-event limit and never fetches a second batch after hitting it', async () => {
        const f = fixture({
            '/one': () => html('<h1>First</h1>'), '/two': () => html('<h1>Second</h1>'),
        });
        f.chargeStart.mockImplementation(async () => ({
            chargedCount: 1, eventChargeLimitReached: true, chargeableWithinLimit: { 'page-extracted': 1 },
        }));
        f.pushPages.mockImplementation(async (batch) => ({
            chargedCount: batch.length, eventChargeLimitReached: true, chargeableWithinLimit: { 'page-extracted': 0 },
        }));
        expect(await f.run({ mode: 'urls', startUrls: [`${site}/one`, `${site}/two`], respectRobotsTxt: false }))
            .toMatchObject({ pagesExtracted: 1, pagesCrawled: 1, eventChargeLimitReached: true });
        expect(f.requestedPaths()).toEqual(['/one']);
    });

    it('totals only persisted rows if a batch is partially charged and immediately stops', async () => {
        const f = fixture({
            '/one': () => html('<h1>First</h1>'), '/two': () => html('<h1>Second</h1>'),
            '/three': () => html('<h1>Third</h1>'),
        });
        f.pushPages.mockResolvedValueOnce({ chargedCount: 1, eventChargeLimitReached: true });
        expect(await f.run({
            mode: 'urls', startUrls: ['/one', '/two', '/three'].map((path) => site + path),
            concurrency: 2, respectRobotsTxt: false,
        })).toMatchObject({
            pagesCrawled: 2, pagesExtracted: 1, pagesSkipped: 1, totalWords: 1,
            skippedByReason: { chargeLimit: 1 }, eventChargeLimitReached: true,
        });
        expect(f.requestedPaths()).toEqual(['/one', '/two']);
        expect(f.pushPages).toHaveBeenCalledTimes(1);
    });

    it('writes a summary on invalid input or billing failure', async () => {
        const invalid = fixture({});
        await expect(invalid.run({ chunkSizeChars: 10, chunkOverlapChars: 10 })).rejects.toThrow('overlap');
        expect(invalid.chargeStart).not.toHaveBeenCalled();
        expect(invalid.saveSummary).toHaveBeenCalledWith(expect.objectContaining({ errorCount: 1 }));
        const failed = fixture({ '/': () => html('<h1>Page</h1>') });
        failed.pushPages.mockRejectedValueOnce(new Error('Storage unavailable'));
        await expect(failed.run({ mode: 'urls' })).rejects.toThrow('Storage unavailable');
        expect(failed.saveSummary).toHaveBeenCalledWith(expect.objectContaining({
            pagesExtracted: 0, errors: [{ stage: 'billing', url: '', message: 'Storage unavailable' }],
        }));
    });
});
