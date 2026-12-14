// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { getNearestBlocksWhere } from '../src/agent/library/world.js';
test('filters positions whose chunks unload before blockAt resolves', () => {
    const loaded = { name: 'stone', position: { x: 1, y: 64, z: 1 } };
    const bot = { findBlocks: () => [{x:1,y:64,z:1},{x:2,y:64,z:1},{x:3,y:64,z:1}],
        blockAt: pos => pos.x === 1 ? loaded : pos.x === 2 ? null : undefined };
    assert.deepEqual(getNearestBlocksWhere(bot, () => true, 8, 10), [loaded]);
});
test('propagates findBlocks errors with their original cause', () => {
    const cause = new Error('chunk unloaded');
    const bot = { findBlocks: () => { throw cause; } };
    assert.throws(
        () => getNearestBlocksWhere(bot, () => true, 8, 10),
        error => error.message === 'World block search failed: chunk unloaded' && error.cause === cause
    );
});
