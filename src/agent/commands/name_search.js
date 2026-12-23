import * as mc from '../../utils/mcdata.js';

/**
 * Search Minecraft's item/block catalogue.
 * Prefix matches rank first, then remaining substring matches are ordered deterministically.
 * One extra internal result slot supports an accurate "and more" indicator for public 1–200 limits.
 */
export function searchCatalogueNames(query, kind = 'both', limit = 25) {
    if (!['items', 'blocks', 'both'].includes(kind)) {
        throw new TypeError("kind must be 'items', 'blocks', or 'both'");
    }
    const maximum = Number.isSafeInteger(limit) ? Math.min(201, Math.max(0, limit)) : 25;
    const needle = typeof query === 'string' ? query.trim().toLowerCase() : '';
    if (maximum === 0 || !/[a-z0-9]/.test(needle)) return [];

    const names = [];
    if (kind === 'items' || kind === 'both') {
        for (const item of mc.getAllItems()) {
            if (typeof item?.name === 'string' && item.name.toLowerCase().includes(needle)) names.push(item.name);
        }
    }
    if (kind === 'blocks' || kind === 'both') {
        for (const block of mc.getAllBlocks()) {
            if (typeof block?.name === 'string' && block.name.toLowerCase().includes(needle)) names.push(block.name);
        }
    }
    return [...new Set(names)].sort((a, b) => {
        const prefixOrder = Number(!a.toLowerCase().startsWith(needle)) - Number(!b.toLowerCase().startsWith(needle));
        return prefixOrder || (a < b ? -1 : a > b ? 1 : 0);
    }).slice(0, maximum);
}
