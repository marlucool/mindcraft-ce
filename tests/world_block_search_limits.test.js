import test from 'node:test';
import assert from 'node:assert/strict';
import * as world from '../src/agent/library/world.js';

test('caps synchronous block searches to bounded distance and result counts', () => {
    let options;
    const bot = {findBlocks: value => { options = value; return []; }};
    world.getNearestBlocksWhere(bot, () => true, 512, 10000);
    assert.equal(options.maxDistance, 128);
    assert.equal(options.count, 4000);
});
test('preserves smaller valid block-search requests', () => {
    let options;
    const bot = {findBlocks: value => { options = value; return []; }};
    world.getNearestBlocksWhere(bot, () => true, 32, 12);
    assert.equal(options.maxDistance, 32);
    assert.equal(options.count, 12);
});
