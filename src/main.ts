import { Actor, log } from 'apify';
import { runCrawler } from './crawler.js';

await Actor.main(async () => {
    const charging = Actor.getChargingManager();
    const { isPayPerEvent } = charging.getPricingInfo();
    const startEvent = 'actor-start';
    const pageEvent = 'page-extracted';
    const pageBudget = () => charging.calculateMaxEventChargeCountWithinLimit(pageEvent);
    const summary = await runCrawler(await Actor.getInput(), {
        chargeStart: async () => {
            if (charging.getChargedEventCount(startEvent)) {
                return {
                    chargedCount: 1,
                    eventChargeLimitReached: false,
                    chargeableWithinLimit: { [pageEvent]: pageBudget() },
                };
            }
            // Avoid requesting even one unaffordable event. The SDK may send an extra charge
            // when a caller exceeds the budget, which can trigger a platform abort.
            if (isPayPerEvent && charging.calculateMaxEventChargeCountWithinLimit(startEvent) === 0) {
                return { chargedCount: 0, eventChargeLimitReached: true };
            }
            const result = await Actor.charge({ eventName: startEvent, count: 1, idempotencyKey: startEvent });
            if (isPayPerEvent) result.chargeableWithinLimit[pageEvent] = pageBudget();
            return result;
        },
        pushPages: async (pages) => {
            const before = charging.getChargedEventCount(pageEvent);
            const result = await Actor.pushData(pages, pageEvent);
            // The SDK can aggregate multiple event types in chargedCount. Count only our page event.
            const chargedCount = isPayPerEvent ? charging.getChargedEventCount(pageEvent) - before : pages.length;
            if (isPayPerEvent) result.chargeableWithinLimit[pageEvent] = pageBudget();
            return { ...result, chargedCount };
        },
        saveSummary: (record) => Actor.setValue('SUMMARY', record),
    });
    log.info('Crawl completed', {
        pagesCrawled: summary.pagesCrawled,
        pagesExtracted: summary.pagesExtracted,
        errorCount: summary.errorCount,
        eventChargeLimitReached: summary.eventChargeLimitReached,
    });
});
