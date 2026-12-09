// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { hasActiveFurnaceFuel, waitForSmeltingProgress } from '../src/agent/library/skills.js';

function withFakeClock(run) {
    const realSetTimeout = global.setTimeout;
    const realDateNow = Date.now;
    let now = 0;

    global.setTimeout = (callback, milliseconds = 0, ...args) => {
        now += milliseconds;
        return realSetTimeout(callback, 0, ...args);
    };
    Date.now = () => now;

    return Promise.resolve()
        .then(() => run(() => now))
        .finally(() => {
            global.setTimeout = realSetTimeout;
            Date.now = realDateNow;
        });
}

test('detects active burn when the fuel slot is empty', () => {
    assert.equal(hasActiveFurnaceFuel({fuel: 0.4, fuelItem: () => null}), true);
    assert.equal(hasActiveFurnaceFuel({fuel: 0, fuelItem: () => null}), false);
    assert.equal(hasActiveFurnaceFuel({fuel: null, fuelItem: () => null}), false);
    assert.equal(hasActiveFurnaceFuel({fuel: Number.NaN}), false);
    assert.equal(hasActiveFurnaceFuel({fuel: -1}), false);
});

test('does not time out a smelt while furnace progress continues beyond 11 seconds', async () => {
    await withFakeClock(async now => {
        let outputTaken = false;
        const furnace = {
            get progress() { return Math.floor(now() / 1000) / 20; },
            get fuel() { return 1 - now() / 30000; },
            outputItem() { return now() >= 12000 && !outputTaken ? {name: 'iron_ingot'} : null; },
            async takeOutput() {
                outputTaken = true;
                return {type: 265, name: 'iron_ingot', count: 1};
            },
        };

        const result = await waitForSmeltingProgress({interrupt_code: false}, furnace, 1);
        assert.equal(result.total, 1);
        assert.equal(result.smelted_item.name, 'iron_ingot');
        assert.ok(now() >= 12000, 'the wait continued past the old 11-second cutoff');
    });
});

test('stops a furnace that reports no progress or output for 30 seconds', async () => {
    await withFakeClock(async now => {
        const furnace = {
            progress: null,
            fuel: null,
            outputItem: () => null,
            takeOutput: async () => null,
        };

        const result = await waitForSmeltingProgress({interrupt_code: false}, furnace, 1);
        assert.equal(result.total, 0);
        assert.equal(result.smelted_item, null);
        assert.ok(now() >= 30500 && now() <= 31000, 'the no-progress timeout stays bounded');
    });
});

test('respects an action interruption while waiting for smelting', async () => {
    await withFakeClock(async now => {
        let interrupted = false;
        const furnace = {
            progress: null,
            fuel: null,
            outputItem: () => null,
            takeOutput: async () => null,
        };
        const bot = {get interrupt_code() { return interrupted; }};
        // Flip interruption after the first wait has elapsed.
        const realSetTimeout = global.setTimeout;
        global.setTimeout = (callback, milliseconds = 0, ...args) => {
            if (!interrupted) interrupted = true;
            return realSetTimeout(callback, 0, ...args);
        };
        try {
            const result = await waitForSmeltingProgress(bot, furnace, 1);
            assert.equal(result.total, 0);
            assert.ok(now() < 1000, 'interruption ends the wait promptly');
        } finally {
            global.setTimeout = realSetTimeout;
        }
    });
});
