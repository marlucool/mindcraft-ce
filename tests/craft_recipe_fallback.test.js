// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import rootSettings from '../settings.js';
import { setSettings } from '../src/agent/settings.js';
import { withAction } from '../src/agent/action_context.js';
import { craftRecipe } from '../src/agent/library/skills.js';

const VERSION = '1.21.11';
let mc;

test.before(async () => {
    setSettings({ ...rootSettings, minecraft_version: VERSION, host: '127.0.0.1', port: 1, auth: 'offline' });
    mc = await import('../src/utils/mcdata.js');
    const loader = mc.initBot('CraftRecipeTest');
    loader.on('error', () => {});
    loader.emit('login');
    loader.end();
});

function createBot(logCount = 58) {
    const bot = new EventEmitter();
    const slots = [{ name: 'oak_log', type: mc.getItemId('oak_log'), count: logCount }];
    const recipe = {
        ingredients: [{ id: mc.getItemId('oak_log'), count: -1 }],
        result: { id: mc.getItemId('oak_planks'), count: 4 }
    };
    Object.assign(bot, {
        output: '',
        entity: { position: new Vec3(0.5, 64, 0.5) },
        game: { gameMode: 'survival' },
        inventory: {
            slots,
            items: () => slots.filter(Boolean),
        },
        modes: { isOn: () => false },
        recipesFor: () => [],
        recipesAll: (itemId, metadata, station) =>
            itemId === mc.getItemId('oak_planks') && station !== true ? [recipe] : [],
        findBlocks: () => [],
        blockAt: () => null,
        armorManager: { equipAll() {} },
        async craft(selectedRecipe, count, station) {
            this.lastCraft = { selectedRecipe, count, station };
            const logs = slots.find(item => item?.name === 'oak_log');
            logs.count -= count;
            slots.push({ name: 'oak_planks', type: mc.getItemId('oak_planks'), count: count * 4 });
        }
    });
    return bot;
}

async function runCraft(bot) {
    const owner = { bot, signal: new AbortController().signal, cleanups: new Set() };
    return await withAction(owner, () => craftRecipe(bot, 'oak_planks', 1));
}

test('craftRecipe falls back to recipesAll when recipesFor returns no inventory match', async () => {
    const bot = createBot(58);
    const result = await runCraft(bot);
    assert.equal(result, true);
    assert.equal(bot.lastCraft.count, 1);
    assert.equal(bot.lastCraft.station, null);
    assert.equal(bot.inventory.slots.find(item => item.name === 'oak_planks').count, 4);
    assert.match(bot.output, /Successfully crafted oak_planks/);
});

test('craftRecipe reports the missing logs instead of claiming the recipe does not exist', async () => {
    const bot = createBot(0);
    const result = await runCraft(bot);
    assert.equal(result, false);
    assert.equal(bot.lastCraft, undefined);
    assert.match(bot.output, /oak_log: need 1, have 0/);
});

test('craftRecipe does not travel to or use a nearby table for an inventory-grid recipe', async () => {
    const bot = createBot(58);
    const tablePosition = new Vec3(10, 64, 0);
    const tableId = mc.getBlockId('crafting_table');
    bot.findBlocks = ({ matching }) => matching.includes(tableId) ? [tablePosition] : [];
    bot.blockAt = position => position.x === tablePosition.x
        ? { name: 'crafting_table', type: tableId, position }
        : null;

    const result = await runCraft(bot);

    assert.equal(result, true);
    assert.equal(bot.lastCraft.station, null);
});
