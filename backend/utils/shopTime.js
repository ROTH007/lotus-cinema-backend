// The shop runs on Phnom Penh time (UTC+7, no daylight saving). Timestamps are stored as UTC ISO strings;
// "which day" (receipt numbers, reports, void days) is always the Phnom Penh calendar day.
const OFFSET_HOURS = 7;
const DAY_MS = 24 * 3600 * 1000;

// 'YYYY-MM-DD' of the Phnom Penh day containing this instant.
const shopDay = (d = new Date()) => new Date(d.getTime() + OFFSET_HOURS * 3600 * 1000).toISOString().slice(0, 10);

// The instant (UTC ISO) at which that Phnom Penh day ends, i.e. the next local midnight.
const endOfShopDay = (d = new Date()) => new Date(Date.parse(`${shopDay(d)}T00:00:00.000Z`) - OFFSET_HOURS * 3600 * 1000 + DAY_MS).toISOString();

// 'YYYY-MM-DDTHH:MM' Phnom Penh wall clock of this instant: the same text form shifts store, so "has it ended" is a text comparison.
const shopNow = (d = new Date()) => new Date(d.getTime() + OFFSET_HOURS * 3600 * 1000).toISOString().slice(0, 16);

module.exports = { shopDay, endOfShopDay, shopNow };
