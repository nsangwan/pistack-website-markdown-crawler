# AGENTS.md — PiStack Website & Sitemap to Clean LLM Markdown Crawler

- Runtime: Node 22 (`PATH="/usr/local/bin:$PATH"`), TypeScript strict ESM.
- Pure HTTP (`fetch`) + lightweight HTML/Markdown parsing (`cheerio` / `linkedom` + `turndown` + `turndown-plugin-gfm`) only: ZERO Playwright/Puppeteer/Chromium.
- Modular `src/`: `types.ts`, `http.ts`, `robots.ts`, `sitemap.ts`, `markdown.ts`, `chunker.ts`, `crawler.ts`, `main.ts`.
- Run `npm test`, `npm run build`, and `npm run smoke` cleanly before finishing.
