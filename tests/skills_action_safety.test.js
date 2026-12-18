// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import minecraftData from 'minecraft-data';
import { startDoorInterval, useDoor } from '../src/agent/library/skills.js';

const registry = minecraftData('1.21.11');

test('door recovery timers are independent between bots', () => {
    const originalSetInterval = globalThis.setInterval;
    const originalClearInterval = globalThis.clearInterval;
    const cleared = [];
    let nextId = 0;
    globalThis.setInterval = (callback, delay) => ({ id: ++nextId, callback, delay });
    globalThis.clearInterval = timer => { if (timer) cleared.push(timer); };
    const makeBot = () => ({
        entity: { position: new Vec3(0, 64, 0) },
        blockAt: () => null,
        activateBlock: async () => {},
        interrupt_code: false,
    });
    try {
        const firstBot = makeBot();
        const secondBot = makeBot();
        const firstTimer = startDoorInterval(firstBot);
        const secondTimer = startDoorInterval(secondBot);

        assert.ok(!cleared.includes(firstTimer), 'starting another bot must not clear the first bot timer');
        assert.ok(!cleared.includes(secondTimer));

        const replacement = startDoorInterval(firstBot);
        assert.ok(cleared.includes(firstTimer), 'restarting the same bot replaces its previous timer');
        assert.ok(!cleared.includes(secondTimer), 'restarting one bot must leave the other bot timer running');
        globalThis.clearInterval(replacement);
        globalThis.clearInterval(secondTimer);
    } finally {
        globalThis.setInterval = originalSetInterval;
        globalThis.clearInterval = originalClearInterval;
    }
});

test('useDoor returns a clear failure if the selected door disappears before arrival', async () => {
    const bot = {
        output: '',
        registry,
        game: { gameMode: 'survival' },
        inventory: { items: () => [] },
        entity: { position: new Vec3(0, 64, 0), height: 1.8, width: 0.6 },
        pathfinder: { setGoal() {}, isMoving: () => false, setMovements() {} },
        blockAt: () => null,
        lookAt: async () => assert.fail('must not look at a missing door'),
        activateBlock: async () => assert.fail('must not activate a missing door'),
        setControlState: () => assert.fail('must not walk through a missing door'),
    };

    assert.equal(await useDoor(bot, new Vec3(3, 64, 0)), false);
    assert.match(bot.output, /no longer present/);
});
