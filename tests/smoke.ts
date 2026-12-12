import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import type { CrawlInput, Page, Summary } from '../src/types.js';

const exec = promisify(execFile);
const pricing = JSON.parse(await readFile(new URL('../.actor/pay_per_event.json', import.meta.url), 'utf8'));
const events = pricing.pricingPerEvent.actorChargeEvents;
const pageLimit = 2;
assert.equal(events['actor-start'].eventPriceUsd, 0.001);
assert.equal(events['page-extracted'].eventPriceUsd, 0.0006);
assert.equal(events['page-extracted'].isPrimaryEvent, true);
// The SDK's local test mode uses unit prices.
const localBudget = 1 + pageLimit;

async function readJson<T>(file: string): Promise<T> {
    return JSON.parse(await readFile(file, 'utf8')) as T;
}

async function readDataset<T>(storage: string, alias: string) {
    const directory = join(storage, 'datasets', alias);
    const files = (await readdir(directory)).filter((file) => /^\d+\.json$/.test(file)).sort();
    return Promise.all(files.map((name) => readJson<T>(join(directory, name))));
}

async function smoke(url: string, brand: string, topic: RegExp) {
    const storage = await mkdtemp(join(tmpdir(), 'pistack-crawler-smoke-'));
    try {
        const keyValues = join(storage, 'key_value_stores', 'default');
        await mkdir(keyValues, { recursive: true });
        const input: CrawlInput = { startUrls: [url], mode: 'auto', maxPages: 6, maxDepth: 1, chunkSizeChars: 512, chunkOverlapChars: 48 };
        await writeFile(join(keyValues, 'INPUT.json'), JSON.stringify(input));

        const started = performance.now();
        await exec(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
            timeout: 90_000,
            env: {
                PATH: process.env.PATH,
                CRAWLEE_STORAGE_DIR: storage,
                ACTOR_TEST_PAY_PER_EVENT: 'true',
                ACTOR_MAX_TOTAL_CHARGE_USD: String(localBudget),
                ACTOR_USE_CHARGING_LOG_DATASET: 'true',
            },
        });

        const summary = await readJson<Summary>(join(keyValues, 'SUMMARY.json'));
        assert.equal(summary.pagesExtracted, pageLimit, JSON.stringify(summary));
        const pages = await readDataset<Page>(storage, 'default');
        const datasets = await readdir(join(storage, 'datasets'));
        const chargeLog = datasets.find((name) => name !== 'default');
        assert.ok(chargeLog, 'local billing log missing');
        const charges = await readDataset<{ eventName: string; chargedCount: number }>(storage, chargeLog);
        const totals = Object.fromEntries(['actor-start', 'page-extracted'].map((event) => [
            event, charges.filter(({ eventName }) => eventName === event).reduce((sum, charge) => sum + charge.chargedCount, 0),
        ]));

        assert.equal(pages.length, pageLimit, `${brand} did not fill the two-page budget: ${JSON.stringify(summary)}`);
        assert.deepEqual(totals, { 'actor-start': 1, 'page-extracted': pageLimit });
        assert.equal(summary.pagesExtracted, pageLimit);
        assert.equal(summary.eventChargeLimitReached, true);
        assert.equal(summary.totalEstimatedTokens, pages.reduce((sum, page) => sum + page.estimatedTokens, 0));
        assert.equal(summary.totalWords, pages.reduce((sum, page) => sum + page.wordCount, 0));
        assert.equal(new Set(pages.map(({ markdown }) => markdown)).size, pages.length);

        for (const page of pages) {
            assert.equal(new URL(page.url).hostname, new URL(url).hostname);
            assert.equal(page.httpStatus, 200);
            assert.ok(page.title?.includes(brand), `Unexpected title for ${page.url}: ${page.title}`);
            assert.match(page.markdown, /^#{1,6} /m);
            assert.match(page.markdown, topic);
            assert.doesNotMatch(page.markdown, /<(?:script|nav|html)\b/i);
            assert.ok(page.wordCount >= 20);
            assert.equal(page.estimatedTokens, Math.ceil(page.markdown.length / 4));
            assert.ok(page.chunks?.length);
            for (const chunk of page.chunks) {
                assert.equal(chunk.markdown, page.markdown.slice(chunk.startChar, chunk.endChar));
            }
        }

        console.log(`${brand}: ${pages.length} live pages, ${summary.totalWords} words, ${summary.totalEstimatedTokens} estimated tokens, ${Math.round(performance.now() - started)} ms including Actor startup`);
        for (const page of pages) console.log(`  ${page.title} | ${page.url}`);
        console.log(`  SUMMARY and simulated PPE verified (1 start + ${pageLimit} page events)`);
    } catch (error) {
        console.error(`Smoke failed for ${url}`);
        throw error;
    } finally {
        await rm(storage, { recursive: true, force: true });
    }
}

const results = await Promise.allSettled([
    smoke('https://clearexport.preps.in', 'ClearExport', /ClearExport|Jira/i),
    smoke('https://clearsearch.preps.in', 'ClearSearch', /ClearSearch|Confluence/i),
]);
for (const result of results) {
    if (result.status === 'rejected') {
        console.error(result.reason);
        process.exitCode = 1;
    }
}
