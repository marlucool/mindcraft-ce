// SPDX-License-Identifier: CC0-1.0
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import minecraftData from 'minecraft-data';
import { Vec3 } from 'vec3';
import rootSettings from '../settings.js';
import { setSettings } from '../src/agent/settings.js';
import { initBot } from '../src/utils/mcdata.js';
import { discard, goToSurface, putInChest } from '../src/agent/library/skills.js';

const VERSION = '1.21.11';
const registry = minecraftData(VERSION);

before(() => {
    setSettings({ ...rootSettings, minecraft_version: VERSION, host: '127.0.0.1', port: 1, auth: 'offline' });
    const loader = initBot('SkillResultValidationTest');
    loader.on('error', () => {});
    loader.emit('login');
    loader.end();
});

function fakeBot() {
    const bot = Object.assign(new EventEmitter(), {
        registry,
        version: VERSION,
        game: { minY: -64 },
        entity: { position: new Vec3(0, 64, 0), effects: {} },
        output: '',
        interrupt_code: false,
        inventory: {
            items: () => [],
            findInventoryItem: () => ({ name: 'oak_log', type: registry.itemsByName.oak_log.id, count: 4 }),
        },
        entities: {},
        modes: { isOn: () => false },
        pathfinder: {
            bestHarvestTool: () => null,
            setMovements() {},
            *getPathFromTo() {
                yield { result: { status: 'noPath', path: [] } };
            },
            async goto() {
                throw new Error('NoPath: test route blocked');
            },
        },
        blockAt() { return null; },
    });
    bot.transfer = async ({ itemType, metadata, count }) => bot.toss(itemType, metadata, count);
    return bot;
}

test('putInChest does not open an unreachable chest', async () => {
    const bot = fakeBot();
    const chest = {
        name: 'chest',
        type: registry.blocksByName.chest.id,
        position: new Vec3(10, 64, 0),
    };
    bot.findBlocks = ({ matching }) => matching.includes(chest.type) ? [chest.position] : [];
    bot.blockAt = () => chest;
    let opened = false;
    bot.openContainer = async () => {
        opened = true;
        return { deposit: async () => {}, close: async () => {} };
    };

    assert.equal(await putInChest(bot, 'oak_log'), false);
    assert.equal(opened, false);
    assert.match(bot.output, /Could not reach the chest/);
});

test('goToSurface reports failure when the surface cannot be reached', async () => {
    const bot = fakeBot();
    const surface = { name: 'stone', position: new Vec3(0, 360, 0) };
    bot.blockAt = position => position.y === 360 ? surface : { name: 'air', position };
    assert.equal(await goToSurface(bot), false);
    assert.match(bot.output, /Could not reach the surface/);
    assert.doesNotMatch(bot.output, /Going to the surface/);
});

test('discard rejects invalid item names and quantities without tossing', async () => {
    const bot = fakeBot();
    let tossCalls = 0;
    bot.toss = async () => { tossCalls++; };

    for (const [name, amount] of [
        ['oak_log', 0],
        ['oak_log', -2],
        ['oak_log', 1.5],
        ['oak_log', Number.NaN],
        ['oak_log', Number.POSITIVE_INFINITY],
        ['', 1],
        ['   ', 1],
        [null, 1],
    ]) {
        assert.equal(await discard(bot, name, amount), false, `expected rejection for ${String(name)} / ${String(amount)}`);
    }

    assert.equal(tossCalls, 0);
});

test('discard still accepts a positive whole-number quantity', async () => {
    const bot = fakeBot();
    let tossed = 0;
    bot.toss = async (_type, _metadata, count) => { tossed += count; };
    assert.equal(await discard(bot, 'oak_log', 2), true);
    assert.equal(tossed, 2);
    assert.match(bot.output, /Discarded 2 oak_log/);
});

