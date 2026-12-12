import { gzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { chunkMarkdown, ChunkSizeLimitError, estimateTokens } from '../src/chunker.js';
import { createPathFilter } from '../src/crawler.js';
import { createHttp, normalizeUrl, SkippedRequest } from '../src/http.js';
import { extractPage } from '../src/markdown.js';
import { parseRobots } from '../src/robots.js';
import { parseLlms, parseSitemap } from '../src/sitemap.js';

const origin = 'https://example.test';

describe('discovery parsers', () => {
    it('reads namespaced sitemap entries, relative URLs and XML entities', () => {
        expect(parseSitemap(`<?xml version="1.0"?>
          <sm:urlset xmlns:sm="http://www.sitemaps.org/schemas/sitemap/0.9">
            <sm:url><sm:loc>/docs?a=1&amp;b=2#heading</sm:loc></sm:url>
            <sm:url><image:image><image:loc>https://other.test/p.png</image:loc></image:image></sm:url>
            <sm:url><sm:loc>javascript:alert(0)</sm:loc></sm:url>
          </sm:urlset>`, origin)).toEqual({ pages: [`${origin}/docs?a=1&b=2`], sitemaps: [] });
        expect(parseSitemap('<sitemapindex><sitemap><loc>child.xml.gz</loc></sitemap></sitemapindex>', `${origin}/nested/index.xml`))
            .toEqual({ pages: [], sitemaps: [`${origin}/nested/child.xml.gz`] });
        expect(parseSitemap('<html><body>Not a sitemap</body></html>', origin)).toBeNull();
    });

    it('resolves Markdown links in llms indexes and ignores images, fenced examples and duplicates', () => {
        expect(parseLlms([
            '# Example', '## Guides', '- [Install](/install): Setup',
            '- [API](<api.md> "API docs")', '- [Install](/install#sample)', '![logo](/logo.svg)',
            '```md', '[sample](/sample)', '```', '[mail](mailto:team@example.test)', '[toc](#setup)',
            '[Guide](/guides/Setup_(Basic))',
        ].join('\n'), `${origin}/docs/llms.txt`)).toEqual([`${origin}/install`, `${origin}/docs/api.md`, `${origin}/guides/Setup_(Basic)`]);
    });

    it('selects named robots groups, uses the most specific path and prefers allow on ties', () => {
        const rules = parseRobots(`
            User-agent: *
            Disallow: /
            User-agent: PiStackCrawler
            User-agent: OtherBot
            Disallow: /private*
            Allow: /private/guide$
            Disallow: /tie
            User-agent: pistackcrawler
            Allow: /tie
            Disallow: /caf%C3%A9
            Disallow: /query?probe=1
            Disallow:
            Crawl-delay: 0.5
            Sitemap: /sitemap.xml
            Sitemap: https://cdn.example.test/other.xml.gz # mirrored
        `, origin);
        expect(rules.sitemaps).toEqual([`${origin}/sitemap.xml`, 'https://cdn.example.test/other.xml.gz']);
        expect(rules.crawlDelayMs).toBe(500);
        expect(['/public', '/private/guide', '/tie', '/query?probe=2'].every((path) => rules.allows(origin + path))).toBe(true);
        expect(['/private/guide?q=1', '/private-area', '/café', '/query?probe=1'].some((path) => rules.allows(origin + path))).toBe(false);
        expect(parseRobots('User-agent: *\nDisallow: /private', origin, 'Unknown').allows(`${origin}/private`)).toBe(false);
    });
});

describe('HTTP documents', () => {
    it('checks every redirect before fetching and refuses non-page types before reading their body', async () => {
        const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(
            new Response(null, { status: 302, headers: { location: '/image' } }),
        ).mockResolvedValueOnce(new Response('data', { headers: { 'content-type': 'image/png' } }));
        const beforeRequest = vi.fn();
        await expect(createHttp(fetcher)(origin, { beforeRequest, accept: () => false })).rejects.toThrow(SkippedRequest);
        expect(beforeRequest.mock.calls.flat()).toEqual([origin, `${origin}/image`]);
        expect(normalizeUrl('https://user:pass@example.test')).toBeUndefined();
    });

    it('decodes split gzip headers, reports bad gzip, and caps decompressed bytes', async () => {
        const packed = gzipSync('é'.repeat(1024));
        const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => {
            const stream = new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(Uint8Array.from(packed.subarray(0, 1)));
                    controller.enqueue(Uint8Array.from(packed.subarray(1)));
                    controller.close();
                },
            });
            return new Response(stream);
        });
        await expect(createHttp(fetcher)(origin)).resolves.toMatchObject({ body: 'é'.repeat(1024) });
        await expect(createHttp(fetcher)(origin, { maxBytes: 20 })).rejects.toThrow('Response exceeds');
        const broken = createHttp(async () => new Response(Uint8Array.from(packed.subarray(0, 5))));
        await expect(broken(origin)).rejects.toThrow();
    });
});

describe('Markdown and RAG', () => {
    it('strips layout chrome while preserving metadata, links, all heading levels, tables and language fences', () => {
        const result = extractPage({
            url: `${origin}/docs/start`, status: 200, contentType: 'text/html',
            body: `<!doctype html><html lang="en"><head><title>Setup Guide</title>
              <meta name="description" content="Install and configure"><meta name="author" content="PiStack">
              <meta property="article:published_time" content="2026-01-01">
              <link rel="canonical" href="/guide"><base href="/docs/"></head><body>
              <nav><a href="/index">Skip Navigation</a></nav><header><h1>Setup</h1></header>
              <a href="/hidden" style="display: none !important">Hidden</a>
              <a href="/nofollow" rel="noopener nofollow">Unfollowed</a>
              <main><h2>Installation</h2><h3>Setup notes</h3><h4>Flags</h4><h5>Shell</h5><h6>Examples</h6>
              <p>Read the <a href="next#step">next step</a> or <a href="https://example.org">external guide</a>.</p>
              <table><tr><th>Option</th><th>Meaning</th></tr><tr><td><code>A|B</code></td><td>Both <em>options</em></td></tr></table>
              <table><tr><td>Data</td><td>No header</td></tr></table>
              <pre><code class="language-js">const x = 1;\n  &#96;&#96;&#96;\n    secondLine();\n</code></pre>
              <script>hidden script</script><div class="cookie-banner">Accept cookies</div>
              <div class="advertisement">Sponsored</div><aside>Sidebar</aside></main><footer>Footer</footer></body></html>`,
        });
        expect(result.page).toMatchObject({
            canonicalUrl: `${origin}/guide`, title: 'Setup Guide', description: 'Install and configure',
            lang: 'en', author: 'PiStack', publishedAt: '2026-01-01', h1: 'Setup',
            internalLinks: [`${origin}/docs/next`], outboundLinks: ['https://example.org/'],
        });
        expect(result.crawlLinks).toContain(`${origin}/index`);
        expect(result.crawlLinks).not.toContain(`${origin}/hidden`);
        expect(result.crawlLinks).not.toContain(`${origin}/nofollow`);
        expect(result.page.headings.map(({ level }) => level)).toEqual([1, 2, 3, 4, 5, 6]);
        expect(result.page.markdown).toContain('| Option | Meaning |\n| --- | --- |\n| `A\\|B` | Both *options* |');
        expect(result.page.markdown).toContain('|  |  |\n| --- | --- |\n| Data | No header |');
        expect(result.page.markdown).toContain('````js\nconst x = 1;\n  ```\n    secondLine();\n````');
        expect(result.page.markdown).toContain(`[next step](${origin}/docs/next#step)`);
        expect(result.page.markdown).not.toMatch(/Skip Navigation|Accept cookies|Sponsored|Sidebar|Footer|hidden script/);
        expect(result.page.estimatedTokens).toBe(Math.ceil(result.page.markdown.length / 4));
    });

    it('accepts native Markdown and leaves fenced heading examples out of metadata', () => {
        const body = '# Guide\n\nRead [Next](next.md).\n\n```md\n## Sample\n```';
        const { page } = extractPage({ url: `${origin}/docs/start.md`, status: 200, contentType: 'text/markdown', body });
        expect(page.markdown).toBe(body);
        expect(page.headings).toEqual([{ level: 1, text: 'Guide' }]);
        expect(page.internalLinks).toEqual([`${origin}/docs/next.md`]);
    });

    it('makes exact source slices with overlap, offsets, token estimates and full coverage', () => {
        const text = '# First heading\n\nFirst paragraph with words.\n\n# Next\n\nFinal long paragraph.';
        const chunks = chunkMarkdown(text, 26, 4);
        expect(chunks.length).toBeGreaterThan(2);
        chunks.forEach((chunk, index) => {
            expect(chunk.index).toBe(index);
            expect(chunk.markdown).toBe(text.slice(chunk.startChar, chunk.endChar));
            expect(chunk.markdown.length).toBeLessThanOrEqual(26);
            expect(chunk.estimatedTokens).toBe(estimateTokens(chunk.markdown));
            if (index > 0) expect(chunk.startChar).toBe(chunks[index - 1].endChar - 4);
        });
        expect(chunks[0].startChar).toBe(0);
        expect(chunks.at(-1)?.endChar).toBe(text.length);
        expect(chunkMarkdown('🧪🧪🧪🧪', 3, 2).map(({ markdown }) => markdown)).toEqual(Array(4).fill('🧪'));
        expect(() => chunkMarkdown(text, 5, 5)).toThrow(RangeError);
        expect(() => chunkMarkdown(text, 5, 4, 100)).toThrow(ChunkSizeLimitError);
    });

    it('matches path globs and regexes, including recursive folders and exclusion precedence in the caller', () => {
        const filter = createPathFilter(['/docs/**', 'regex:^/v[0-9]+/?$', '/help/i'], ['**/draft-*', '^/docs/private/']);
        expect(filter.includes('/docs/reference/install')).toBe(true);
        expect(filter.includes('/help/')).toBe(true);
        expect(filter.includes('/v2')).toBe(true);
        expect(filter.includes('/vA')).toBe(false);
        expect(filter.excludes('/docs/reference/draft-new')).toBe(true);
        expect(filter.excludes('/docs/private/setup')).toBe(true);
        expect(filter.excludes('/docs/public/setup')).toBe(false);
        expect(() => createPathFilter(['regex:['])).toThrow(SyntaxError);
    });
});
