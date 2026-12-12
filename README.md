# PiStack Fast Website & Sitemap to Clean LLM Markdown Crawler

Turn a documentation site, SaaS website, blog, or knowledge base into a dataset of **clean, citation-ready Markdown**. Give PiStack a homepage or sitemap. Get one record per extracted page, with canonical URLs, headings, link metadata, token estimates, and optional chunks ready for a retrieval pipeline.

- **$0.60 per 1,000 extracted pages** plus $0.001 per run. The default content deduplication skips identical Markdown before billing.
- **Pure HTTP** with concurrent fetches. The Actor checks LLM indexes and sitemaps first, then falls back to a breadth-first link crawl when it finds no eligible URLs.
- **GitHub-flavored Markdown** keeps headings, links, tables, and fenced code blocks with their language identifiers when available. The Actor removes navigation, footers, cookie banners, and other common layout elements from the extracted text.

## Start with one site

Paste this input into Apify Console after deploying the Actor. Open the default dataset to download the results as JSON.

```json
{
  "startUrls": [{ "url": "https://clearexport.preps.in/" }],
  "mode": "auto",
  "maxPages": 50,
  "chunkSizeChars": 2000,
  "chunkOverlapChars": 200
}
```

Point `startUrls` at the sites you want to index. Set `includeGlobs` to paths such as `/docs/**` when you only want the documentation. Use `mode: "sitemap"` for a sitemap inventory or `mode: "urls"` for a list you already have.

## Pricing and speed

| Event | Price | When it applies |
| --- | ---: | --- |
| `actor-start` | $0.001 per run | Once for a run with valid input and enough budget to start |
| `page-extracted` | $0.0006 per page | For each page written to the dataset |

One run with 100 extracted pages costs **$0.061**. One run with 1,000 extracted pages costs **$0.601**. Robots-denied, failed, thin, and deduplicated pages generate no page event. Chunks are included in the page event. Set the run's maximum charge in Apify Console or with `maxTotalChargeUsd` in the API.

| Actor | Free-plan primary event price per 1,000 | Fetch approach |
| --- | ---: | --- |
| PiStack | **$0.60** | Concurrent HTTP with sitemap and link discovery |
| Apify RAG Web Browser | $2.28 | Web search and page fetching with browser rendering available |
| Apify Web Fetch | $1.50 | HTTP fetching with browser-capable unblocking |

On these event rates, PiStack's page price is **74% lower** than RAG Web Browser's and **60% lower** than Web Fetch's. Event definitions, start fees, plan discounts, and search charges differ. [RAG Web Browser pricing](https://apify.com/apify/rag-web-browser/pricing) · [Web Fetch pricing](https://apify.com/apify/web-fetch/pricing)

PiStack skips browser startup, JavaScript execution, and asset loading. That reduces work on sites that send their content in the initial HTTP response. Sites that require client-side rendering, an authenticated session, or interactive access work best with a browser-capable crawler. The smoke command reports end-to-end time on two live sites. The 10× speedup in the product spec is a target pending a head-to-head benchmark.

## Input controls

| Field | Default | Behavior |
| --- | --- | --- |
| `startUrls` | Required | Absolute HTTP(S) URLs using strings or objects with a `url` field. |
| `mode` | `auto` | `auto` checks `/llms.txt`, `/llms-full.txt`, robots-declared sitemaps, and `/sitemap.xml` per origin, then crawls links where discovery yields no eligible URLs. `sitemap` uses only sitemaps. Supply an explicit `.xml` or `.xml.gz` URL to target a particular sitemap tree. `crawl` follows links breadth-first. `urls` visits only the supplied page URLs, with HTTP redirects subject to scope and robots rules. |
| `includeGlobs`, `excludeGlobs` | `[]`, `[]` | Match URL paths without queries or fragments. Use globs such as `/docs/**`, or regexes with a `regex:` prefix, a leading `^`, or literal flags such as `/docs/i`. Exclusions take precedence. In link crawls, seeds can provide discovery links even if they miss the include filter. |
| `sameDomainOnly` | `true` | Restricts requests to starting hostnames. List both hostnames explicitly if you want to crawl separate subdomains. |
| `respectRobotsTxt` | `true` | Honors the `PiStackCrawler` user-agent rules and crawl delays, including at redirect destinations. An unavailable robots file due to network errors, 429, or 5xx blocks requests for that origin. |
| `maxPages` | `100` | Caps content URL attempts at 1–10,000. Discovery files are separate. Failed or thin pages can leave fewer output rows than the cap. |
| `maxDepth` | `3` | Maximum link depth in breadth-first crawling. A seed is depth 0. |
| `concurrency` | `8` | Up to 64 simultaneous content requests. The remaining page budget and robots crawl delays can reduce concurrency. |
| `minWordCount` | `20` | Drops empty pages and pages below the minimum extracted word count. |
| `deduplicateByContentHash` | `true` | Skips repeated SHA-256 hashes of the full extracted Markdown within the run. |
| `chunkSizeChars`, `chunkOverlapChars` | `0`, `0` | Use a size of 2–100,000 to enable chunking. Keep overlap smaller than the size. The chunker prefers paragraph and line boundaries when possible. |

The Actor reads HTML, XHTML, Markdown, and plain text. It bounds content responses at 4 MiB and skips pages whose complete record would exceed Apify's dataset item size limit. Sitemaps can be nested or gzip-compressed.

## Output schema

Each default dataset record describes one page. Missing optional metadata is represented by `null`. The `chunks` property is present when chunking is enabled.

| Fields | Shape |
| --- | --- |
| `url`, `canonicalUrl` | Final fetched URL and declared canonical URL, with the final URL as fallback |
| `title`, `description`, `lang`, `author`, `publishedAt`, `h1` | Strings or `null`. Publication format comes from the source. |
| `headings` | Ordered array of `{ level, text }` objects |
| `markdown` | Full cleaned Markdown |
| `wordCount`, `estimatedTokens` | Integers. Token estimate is `Math.ceil(markdown.length / 4)`. |
| `internalLinks`, `outboundLinks` | Arrays of distinct absolute URLs from retained content, classified by hostname |
| `httpStatus`, `contentType`, `scrapedAt` | HTTP status, media type, and UTC extraction timestamp |
| `chunks` | Optional array of `{ index, startChar, endChar, markdown, estimatedTokens }`. Offsets are zero-based UTF-16 positions with an exclusive end. |

The default key-value store contains a `SUMMARY` record with `mode`, `pagesCrawled`, `pagesExtracted`, `pagesSkipped`, `pagesDeduped`, `skippedByReason`, `totalWords`, `totalEstimatedTokens`, `errorCount`, `errors`, `eventChargeLimitReached`, `startedAt`, and `finishedAt`. The deduped count is part of the skipped count. Word and token totals count persisted rows only. The error list retains up to 1,000 examples while `errorCount` includes all recorded errors.

## Feed a RAG pipeline

Run the Actor after deploying it under your Apify username. The synchronous endpoint is suitable for small crawls. For longer crawls, start an asynchronous run and read its default dataset after completion. [Apify run API](https://docs.apify.com/api/v2/actor-run-sync-get-dataset-items-post)

```sh
curl --fail-with-body -sS \
  'https://api.apify.com/v2/actors/YOUR_USERNAME~pistack-website-markdown-crawler/run-sync-get-dataset-items?maxTotalChargeUsd=1' \
  -H "Authorization: Bearer $APIFY_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"startUrls":[{"url":"https://clearexport.preps.in/"}],"maxPages":50,"chunkSizeChars":2000,"chunkOverlapChars":200}' \
  -o pages.json
```

Convert the dataset to JSON Lines for your embedding and indexing job. Use canonical URLs for citations and use the chunk position to distinguish passages on the same page.

```sh
jq -c '.[] as $page | ($page.chunks // [{index: 0, startChar: 0, markdown: $page.markdown}])[]
  | {text: .markdown, source: $page.canonicalUrl, fetchedUrl: $page.url, title: $page.title,
     chunkIndex: .index, startChar: .startChar}' pages.json > rag-passages.jsonl
```

## Call it from an MCP client

After deployment, add this remote Apify MCP server to a client that supports Streamable HTTP and OAuth. Replace `YOUR_USERNAME` with your Apify username and sign in when prompted. [Apify MCP setup and tool selection](https://docs.apify.com/mcp)

```json
{
  "mcpServers": {
    "pistack-crawler": {
      "url": "https://mcp.apify.com?tools=YOUR_USERNAME/pistack-website-markdown-crawler,storage"
    }
  }
}
```

Example prompt

> Crawl https://clearsearch.preps.in/ in auto mode with maxPages set to 25. Retrieve the Markdown dataset, summarize the setup instructions, and cite each page using its canonical URL.

## Local development and publishing

```sh
export PATH="/usr/local/bin:$PATH"
npm ci
npm test
npm run build
npm run smoke
```

The smoke check runs the Actor against ClearExport and ClearSearch using isolated local storage. It checks real Markdown, headings, chunks, dataset rows, the `SUMMARY` record, and simulated PPE events with a two-page budget.

To run locally with your own input, save the JSON to `storage/key_value_stores/default/INPUT.json` and run `npm start` after building. The local SDK writes dataset items and the summary under `storage/`.

On Apify, configure Pay Per Event in the Actor's Monetization settings using the pricing in [`.actor/pay_per_event.json`](.actor/pay_per_event.json). That file records the intended prices and event definitions. Apify Console controls the live prices. Add the custom `actor-start` and primary `page-extracted` events and remove the automatic synthetic startup and default-dataset events to avoid duplicate charges. [Apify PPE configuration](https://docs.apify.com/actors/monetize/pay-per-event)
