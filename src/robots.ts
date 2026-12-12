import { setTimeout } from 'node:timers/promises';
import { BOT_NAME, normalizeUrl, type HttpGet } from './http.js';

interface RobotsRules {
    sitemaps: string[];
    crawlDelayMs: number;
    allows: (url: string) => boolean;
}

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function normalizePath(value: string): string {
    return encodeURI(value).replace(/%25([\da-f]{2})/gi, (_, hex: string) => {
        const char = String.fromCharCode(parseInt(hex, 16));
        return /[\w.~-]/.test(char) ? char : `%${hex.toUpperCase()}`;
    });
}

export function parseRobots(text: string, base: string, agent = BOT_NAME): RobotsRules {
    type Group = { agents: string[]; rules: { allow: boolean; path: string }[]; delay: number; hasRules: boolean };
    const groups: Group[] = [];
    const sitemaps = new Set<string>();
    let group: Group | undefined;
    for (const line of text.split(/\r?\n/)) {
        const match = /^\s*([\w-]+)\s*:\s*(.*?)\s*$/.exec(line.split('#', 1)[0]);
        if (!match) continue;
        const [, field, value] = match;
        switch (field.toLowerCase()) {
            case 'sitemap': {
                const url = value && normalizeUrl(value, base);
                if (url) sitemaps.add(url);
                break;
            }
            case 'user-agent':
                if (!value) break;
                if (!group || group.hasRules) {
                    group = { agents: [], rules: [], delay: 0, hasRules: false };
                    groups.push(group);
                }
                group.agents.push(value.toLowerCase());
                break;
            case 'allow':
            case 'disallow':
                if (!group) break;
                group.hasRules = true;
                if (value.startsWith('/')) group.rules.push({ allow: field.toLowerCase() === 'allow', path: value });
                break;
            case 'crawl-delay': {
                if (!group || !/^\d+(?:\.\d+)?$/.test(value)) break;
                group.hasRules = true;
                group.delay = Math.max(group.delay, Number(value) * 1000);
                break;
            }
        }
    }

    const named = groups.filter(({ agents }) => agents.includes(agent.toLowerCase()));
    const selected = named.length ? named : groups.filter(({ agents }) => agents.includes('*'));
    const rules = selected.flatMap(({ rules }) => rules).map(({ allow, path }) => {
        const anchored = path.endsWith('$');
        const pattern = normalizePath(anchored ? path.slice(0, -1) : path);
        const specificity = pattern.replace(/\*/g, '').replace(/%[0-9A-F]{2}/g, '_').length;
        const regex = new RegExp(`^${pattern.split(/\*+/).map(escapeRegex).join('.*')}${anchored ? '$' : ''}`);
        return { allow, regex, specificity };
    }).sort((a, b) => b.specificity - a.specificity || Number(b.allow) - Number(a.allow));

    return {
        sitemaps: [...sitemaps],
        crawlDelayMs: Math.max(0, ...selected.map(({ delay }) => delay)),
        allows: (url) => {
            const { pathname, search } = new URL(url);
            return rules.find(({ regex }) => regex.test(normalizePath(pathname + search)))?.allow ?? true;
        },
    };
}

export function createRobots(get: HttpGet, onError: (url: string, error: unknown) => void) {
    const cache = new Map<string, Promise<RobotsRules>>();
    const nextRequest = new Map<string, number>();
    const waitUntil = async (time: number) => {
        // Node timers clamp delays above the signed 32-bit millisecond range.
        while (time > Date.now()) await setTimeout(Math.min(time - Date.now(), 2_147_483_647));
    };

    return {
        forOrigin(origin: string): Promise<RobotsRules> {
            let entry = cache.get(origin);
            if (!entry) {
                const url = new URL('/robots.txt', origin).href;
                const unavailable = { sitemaps: [], crawlDelayMs: 0, allows: () => false };
                entry = get(url, { maxBytes: 512_000 }).then((response) => {
                    if (response.status >= 500 || response.status === 429) {
                        onError(url, new Error(`HTTP ${response.status}`));
                        return unavailable;
                    }
                    return parseRobots(response.body, response.url);
                }).catch((error: unknown) => {
                    onError(url, error);
                    return unavailable;
                });
                cache.set(origin, entry);
            }
            return entry;
        },
        async wait(origin: string, delay: number) {
            if (!delay || !Number.isFinite(delay)) return;
            const time = Math.max(Date.now(), nextRequest.get(origin) ?? 0);
            nextRequest.set(origin, time + delay);
            await waitUntil(time);
        },
    };
}
