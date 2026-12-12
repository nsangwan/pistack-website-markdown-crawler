import { load } from 'cheerio';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';
import { estimateTokens } from './chunker.js';
import { normalizeUrl, type HttpDocument } from './http.js';
import { parseLlms } from './sitemap.js';
import type { Heading, Page } from './types.js';

const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-', emDelimiter: '*' });
turndown.use(gfm);
turndown.addRule('preserveCodeFences', {
    filter: 'pre',
    replacement(_content, node) {
        const code = node.querySelector('code');
        const language = [code, node].map((el) => {
            const classes = el?.getAttribute('class') ?? '';
            return /(?:^|\s)(?:language|lang|highlight-source)-([\w+#.-]+)/i.exec(classes)?.[1]
                ?? el?.getAttribute('data-language')?.match(/^[\w+#.-]+$/)?.[0];
        }).find(Boolean) ?? '';
        const text = (code ?? node).textContent ?? '';
        let backticks = 2;
        for (const match of text.matchAll(/^ {0,3}(`{3,})/gm)) backticks = Math.max(backticks, match[1].length);
        const fence = '`'.repeat(backticks + 1);
        return `\n\n${fence}${language}\n${text}${text.endsWith('\n') ? '' : '\n'}${fence}\n\n`;
    },
});

turndown.addRule('normalizeTables', {
    filter: 'table',
    replacement(_content, node) {
        const rows = Array.from(node.querySelectorAll('tr')).filter((row) => row.closest('table') === node);
        const header = rows[0]?.parentElement?.tagName === 'THEAD'
            || Array.from(rows[0]?.children ?? []).every((cell) => cell.tagName === 'TH');
        const data = rows.map((row) => Array.from(row.children).filter((cell) => ['TD', 'TH'].includes(cell.tagName))
            .map((cell) => turndown.turndown(cell.innerHTML).replace(/\\?\|/g, '\\|').replace(/\s*\n+\s*/g, ' ')));
        const width = data.reduce((max, row) => Math.max(max, row.length), 0);
        if (!width) return '';
        const format = (row: string[]) => `| ${Array.from({ length: width }, (_, index) => row[index] ?? '').join(' | ')} |`;
        const title = format(header ? data.shift()! : []);
        const separator = format(Array<string>(width).fill('---'));
        const caption = Array.from(node.children).find((element) => element.tagName === 'CAPTION');
        const label = caption ? `${turndown.turndown(caption.innerHTML)}\n\n` : '';
        return `\n\n${label}${[title, separator, ...data.map(format)].join('\n')}\n\n`;
    },
});

const noise = [
    'nav', '[role="navigation"]', 'footer', 'aside', '[role="complementary"]', '[role="banner"]',
    '[role="contentinfo"]', '[role="dialog"]', '[aria-modal="true"]',
    'script', 'style', 'noscript', 'template', 'iframe', 'svg', 'form', 'button',
    '[class*="cookie-banner" i]', '[id*="cookie-banner" i]', '[class*="cookie-consent" i]',
    '[id*="cookie-consent" i]', '[id*="onetrust" i]', '.advertisement', '.adsbygoogle',
    '.sidebar', '.pagination', '.breadcrumbs', '.site-header', '.site-footer', '.skip-link',
].join(', ');

const clean = (value?: string | null) => value?.replace(/\s+/g, ' ').trim() || null;
function countWords(text: string) {
    let count = 0;
    for (const _word of text.matchAll(/[\p{L}\p{N}]+(?:[’'-][\p{L}\p{N}]+)*/gu)) count++;
    return count;
}

function splitLinks(links: Iterable<string>, url: string) {
    const internalLinks: string[] = [];
    const outboundLinks: string[] = [];
    const hostname = new URL(url).hostname;
    for (const link of new Set(links)) {
        (new URL(link).hostname === hostname ? internalLinks : outboundLinks).push(link);
    }
    return { internalLinks, outboundLinks };
}

export function extractPage(document: HttpDocument): { page: Page; crawlLinks: string[] } {
    const { url, status: httpStatus, contentType, body } = document;
    const baseFields = { url, httpStatus, contentType, scrapedAt: new Date().toISOString() };
    if (['text/markdown', 'text/x-markdown', 'text/plain'].includes(contentType)) {
        const markdown = body.trim();
        const headings: Heading[] = [];
        let fence: string | undefined;
        for (const line of markdown.split(/\r?\n/)) {
            const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
            if (marker && (!fence || (marker[0] === fence[0] && marker.length >= fence.length))) {
                fence = fence ? undefined : marker;
                continue;
            }
            const heading = !fence && /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
            if (heading) headings.push({ level: heading[1].length, text: heading[2] });
        }
        const h1 = headings.find(({ level }) => level === 1)?.text ?? null;
        const crawlLinks = parseLlms(markdown, url);
        const page = {
            ...baseFields, canonicalUrl: url, title: h1, description: null, lang: null,
            author: null, publishedAt: null, h1, headings, markdown, wordCount: countWords(markdown),
            estimatedTokens: estimateTokens(markdown), ...splitLinks(crawlLinks, url),
        };
        return { page, crawlLinks };
    }

    const $ = load(body);
    const base = normalizeUrl($('base[href]').first().attr('href') ?? url, url) ?? url;
    const meta = (...keys: string[]) => {
        for (const key of keys) {
            const content = clean($(`meta[name="${key}"], meta[property="${key}"]`).first().attr('content'));
            if (content) return content;
        }
        return null;
    };
    const links = (anchors: typeof contentAnchors) => anchors.toArray().flatMap((anchor) => {
        const href = $(anchor).attr('href')?.trim();
        const target = href && !href.startsWith('#') && normalizeUrl(href, base);
        return target ? [target] : [];
    });
    $('[hidden], [aria-hidden="true"], template, noscript').remove();
    $('[style]').filter((_, element) =>
        /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important\s*)?(?:;|$)/i
            .test($(element).attr('style') ?? ''),
    ).remove();
    const contentAnchors = $('a[href]').not('[rel~="nofollow" i]');
    const crawlLinks = [...new Set(links(contentAnchors))];
    const canonical = $('link[rel~="canonical"]').first().attr('href')?.trim();
    const canonicalUrl = (canonical && normalizeUrl(canonical, base)) || url;
    const title = clean($('title').first().text()) ?? meta('og:title', 'twitter:title');
    const description = meta('description', 'og:description', 'twitter:description');
    const lang = clean($('html').attr('lang')) ?? meta('og:locale');
    const author = meta('author', 'article:author') ?? clean($('[rel~="author"], [itemprop="author"]').first().text());
    const publishedAt = meta('article:published_time', 'datePublished', 'date', 'pubdate')
        ?? clean($('time[itemprop="datePublished"], time[pubdate]').first().attr('datetime'));

    $(noise).remove();
    $('body > header').filter((_, element) => !$(element).find('h1').length).remove();
    // Prefer landmarks. Fall back to body for sites without an explicit content region.
    const candidates = $('main, [role="main"]');
    const regions = candidates.length ? candidates : $('article');
    const root = regions.toArray().reduce<typeof regions | undefined>((best, element) => {
        const region = $(element);
        return !best || region.text().trim().length > best.text().trim().length ? region : best;
    }, undefined) ?? $('body');

    // Some templates put the page heading just before the main landmark.
    const outsideHeading = $('body h1').first();
    const pageH1 = clean(outsideHeading.text());
    if (pageH1 && !root.find('h1').length && !root.is('body')) {
        const heading = $('<h1></h1>').text(pageH1);
        root.prepend(heading);
    }

    const headings = root.find('h1, h2, h3, h4, h5, h6').toArray().flatMap((el) => {
        const text = clean($(el).text());
        return text ? [{ level: Number(el.name[1]), text }] : [];
    });
    const pageLinks = splitLinks(links(root.find('a[href]')), url);

    root.find('a[href], img[src]').each((_, element) => {
        const attr = element.name === 'a' ? 'href' : 'src';
        const value = $(element).attr(attr)?.trim();
        if (!value || value.startsWith('#')) return;
        const target = normalizeUrl(value, base);
        if (target) $(element).attr(attr, new URL(value, base).href);
        else $(element).removeAttr(attr);
    });
    const markdown = turndown.turndown(root.html() ?? '').trim();
    root.find('address, blockquote, br, dd, div, dl, dt, h1, h2, h3, h4, h5, h6, li, p, pre, section, th, td')
        .before(' ').after(' ');
    const h1 = headings.find(({ level }) => level === 1)?.text ?? null;

    return {
        page: {
            ...baseFields, canonicalUrl, title: title ?? h1, description, lang, author, publishedAt,
            h1, headings, markdown, wordCount: countWords(root.text()), estimatedTokens: estimateTokens(markdown),
            ...pageLinks,
        },
        crawlLinks,
    };
}
