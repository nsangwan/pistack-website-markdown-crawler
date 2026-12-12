export type Mode = 'auto' | 'sitemap' | 'crawl' | 'urls';

export interface CrawlInput {
    startUrls: (string | { url: string })[];
    mode?: Mode;
    includeGlobs?: string[];
    excludeGlobs?: string[];
    sameDomainOnly?: boolean;
    respectRobotsTxt?: boolean;
    maxPages?: number;
    maxDepth?: number;
    concurrency?: number;
    minWordCount?: number;
    deduplicateByContentHash?: boolean;
    chunkSizeChars?: number;
    chunkOverlapChars?: number;
}

export interface Heading {
    level: number;
    text: string;
}

export interface Chunk {
    index: number;
    startChar: number;
    endChar: number;
    markdown: string;
    estimatedTokens: number;
}

export interface Page {
    url: string;
    canonicalUrl: string;
    title: string | null;
    description: string | null;
    lang: string | null;
    author: string | null;
    publishedAt: string | null;
    h1: string | null;
    headings: Heading[];
    markdown: string;
    wordCount: number;
    estimatedTokens: number;
    outboundLinks: string[];
    internalLinks: string[];
    httpStatus: number;
    contentType: string;
    chunks?: Chunk[];
    scrapedAt: string;
}

export interface Summary {
    mode: Mode;
    pagesCrawled: number;
    pagesExtracted: number;
    pagesSkipped: number;
    pagesDeduped: number;
    skippedByReason: Record<string, number>;
    totalWords: number;
    totalEstimatedTokens: number;
    errorCount: number;
    errors: { url: string; stage: 'discovery' | 'page' | 'billing' | 'run'; message: string }[];
    eventChargeLimitReached: boolean;
    startedAt: string;
    finishedAt: string;
}

export interface BillingResult {
    chargedCount: number;
    eventChargeLimitReached: boolean;
    chargeableWithinLimit?: Record<string, number>;
}

export interface CrawlServices {
    fetch?: typeof fetch;
    chargeStart: () => Promise<BillingResult>;
    pushPages: (pages: Page[]) => Promise<BillingResult>;
    saveSummary: (summary: Summary) => Promise<void>;
}
