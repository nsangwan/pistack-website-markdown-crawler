# PiStack Fast Website & Sitemap to Clean LLM Markdown Crawler — Specification

## 1. Product Goal & Wedge
A blazing-fast, pure-HTTP Apify Pay-Per-Event (PPE) Actor that converts any documentation site, SaaS website, blog, or knowledge base into clean, token-efficient **LLM/RAG-ready Markdown** — ZERO headless browser, 10× faster and 2–4× cheaper than `apify/rag-web-browser` (16,395 u30 @ `$2.28/1k`) and `apify/web-fetch` (44,381 u30 @ `$1.50/1k`).

**Pricing:** `$0.60 / 1,000 pages` (`$0.0006` per `page-extracted` PPE event, `$0.001` `actor-start`).

## 2. Core Features (100% Pure HTTP + Deterministic Extraction)
1. **Smart URL Discovery (`mode`):**
   - `auto` (default): checks `/llms.txt`, `/llms-full.txt`, `robots.txt` Sitemaps, and `/sitemap.xml` (including nested sitemap indexes & `.xml.gz` gzipped sitemaps!) first, falling back to polite BFS internal link crawling.
   - `sitemap`: sitemap-only crawl.
   - `crawl`: BFS internal link crawl from `startUrls` up to `maxDepth`.
   - `urls`: fetch exact `startUrls` only (zero discovery).
2. **Noise-Stripped Markdown Extraction:**
   - Uses `linkedom` / `cheerio` + `@mozilla/readability` (or clean semantic DOM extractor) + `turndown` (with GFM tables & fenced code-block language preservation!) to strip navbars, footers, cookie banners, ads, and scripts while keeping headings (`h1`–`h6`), tables, links, and code snippets intact.
   - Supports optional `chunkSizeChars` / `chunkOverlapChars` to emit pre-chunked RAG segments right alongside full Markdown!
3. **Rich Metadata per Page:**
   - `url`, `canonicalUrl`, `title`, `description`, `lang`, `author`, `publishedAt`, `h1`, `headings[]`, `markdown`, `wordCount`, `estimatedTokens` (`Math.ceil(markdown.length / 4)`), `outboundLinks[]`, `internalLinks[]`, `httpStatus`, `contentType`, `chunks[]` (optional), `scrapedAt`.
4. **Controls & Filtering:**
   - `includeGlobs` / `excludeGlobs` (path glob or regex filtering), `sameDomainOnly` (default `true`), `respectRobotsTxt` (default `true`), `maxPages` (default `100`, max `10000`), `maxDepth` (default `3`), `concurrency` (default `8`), `minWordCount` (default `20` — skips thin/empty pages), `deduplicateByContentHash` (default `true` — SHA-256 content dedup so mirrored URLs aren't double-charged!).
5. **PPE Billing & Summary:**
   - Charge `actor-start` (1) and `page-extracted` per unique pushed page via `Actor.pushData(batch, 'page-extracted')`, immediately halting on `eventChargeLimitReached`.
   - Write `SUMMARY` KV record with pages crawled, skipped/deduped, total words/tokens, and errors.

## 3. Verification & Deliverables
- TypeScript strict ESM, Node 22, `Dockerfile` (`FROM apify/actor-node:22`).
- `.actor/{actor.json,input_schema.json,output_schema.json,dataset_schema.json,pay_per_event.json}`
- Vitest unit tests covering `sitemap.xml` / sitemap-index parsing, `robots.txt` parsing, `llms.txt` discovery, HTML-to-GFM Markdown with code blocks & tables, content-hash dedup, glob filtering, chunking, and PPE charge-limit enforcement.
- `npm run smoke` verified live against `https://clearexport.preps.in` and `https://clearsearch.preps.in`.
- Conversion-focused `README.md` with comparison vs browser crawlers, RAG/MCP usage, and pricing table.
