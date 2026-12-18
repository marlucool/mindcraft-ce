// SPDX-License-Identifier: CC0-1.0
import test, { before } from 'node:test';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import minecraftData from 'minecraft-data';
import { Vec3 } from 'vec3';
import settings from '../settings.js';
import { setSettings } from '../src/agent/settings.js';
import { initBot } from '../src/utils/mcdata.js';
import { moveAway, moveAwayFromEntity } from '../src/agent/library/skills.js';

const VERSION = '1.21.11';
const registry = minecraftData(VERSION);

before(() => {
    setSettings({ ...settings, minecraft_version: VERSION, host: '127.0.0.1', port: 1, auth: 'offline' });
    const loader = initBot('MoveAwayContractTest');
    loader.on('error', () => {});
    loader.emit('login');
    loader.end();
});

function fakeBot({ destination = null, position = new Vec3(0, 64, 0) } = {}) {
    const bot = Object.assign(new EventEmitter(), {
        registry,
        version: VERSION,
        game: { minY: -64 },
        entity: { position, effects: {} },
        output: '',
        interrupt_code: false,
        inventory: { items: () => [], slots: [] },
        entities: {},
        modes: { isOn: () => false },
        chat() {},
        pathfinder: {
            bestHarvestTool: () => null,
            setMovements() {},
            async getPathTo() {
                return { status: 'success', path: [{ x: 8, y: 64, z: 0 }] };
            },
            async goto() {
                if (destination) bot.entity.position = destination.clone();
            },
        },
        blockAt() { return null; },
    });
    return bot;
}

test('moveAway returns true only when the requested separation is reached', async () => {
    const bot = fakeBot({ destination: new Vec3(6, 64, 0) });
    assert.equal(await moveAway(bot, 5), true);
});

test('moveAway returns false when navigation completes without moving', async () => {
    const bot = fakeBot();
    assert.equal(await moveAway(bot, 5), false);
});

test('moveAway rejects invalid distances', async () => {
    const bot = fakeBot();
    assert.equal(await moveAway(bot, 0), false);
    assert.equal(await moveAway(bot, -1), false);
    assert.equal(await moveAway(bot, Number.NaN), false);
});

test('moveAwayFromEntity verifies actual separation from the target', async () => {
    const target = { name: 'target', position: new Vec3(2, 64, 0) };
    const bot = fakeBot({ destination: new Vec3(10, 64, 0) });
    assert.equal(await moveAwayFromEntity(bot, target, 5), true);

    const stalledBot = fakeBot();
    assert.equal(await moveAwayFromEntity(stalledBot, target, 5), false);
});

test('moveAwayFromEntity rejects invalid or missing targets', async () => {
    const bot = fakeBot();
    assert.equal(await moveAwayFromEntity(bot, null, 5), false);
    assert.equal(await moveAwayFromEntity(bot, { position: new Vec3(2, 64, 0) }, 0), false);
});
