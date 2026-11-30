// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import minecraftData from 'minecraft-data';
import Vec3 from 'vec3';
import rootSettings from '../settings.js';
import { setSettings } from '../src/agent/settings.js';
import { craftRecipe } from '../src/agent/library/skills.js';

const VERSION = '1.21.11';
const registry = minecraftData(VERSION);

async function loadGameData() {
    setSettings({ ...rootSettings, host: '127.0.0.1', port: 1, auth: 'offline', minecraft_version: VERSION });
    const mc = await import('../src/utils/mcdata.js');
    const bot = mc.initBot('CraftTestGameData');
    bot.on('error', () => {});
    bot.emit('login');
    bot.end();
}

function createBot(logCount) {
    const oakLogId = registry.itemsByName.oak_log.id;
    const oakPlanksId = registry.itemsByName.oak_planks.id;
    const recipe = {
        ingredients: [{ id: oakLogId, count: 1 }],
        result: { id: oakPlanksId, count: 4 }
    };
    const slots = logCount > 0
        ? [{ name: 'oak_log', type: oakLogId, count: logCount }]
        : [];
    const bot = {
        registry,
        version: VERSION,
        entity: { position: new Vec3(0.5, 64, 0.5) },
        inventory: { slots },
        output: '',
        recipesFor() { return []; },
        recipesAll(itemId, _metadata, station) {
            assert.equal(itemId, oakPlanksId);
            assert.ok(station === null || station === true);
            return [recipe];
        },
        findBlocks() { return []; },
        async craft(selectedRecipe, count, station) {
            this.lastCraft = { recipe: selectedRecipe, count, station };
            const logs = this.inventory.slots.find(item => item.name === 'oak_log');
            if (logs) {
                logs.count -= count;
                if (logs.count === 0) this.inventory.slots = this.inventory.slots.filter(item => item !== logs);
            }
            const planks = this.inventory.slots.find(item => item.name === 'oak_planks');
            if (planks) planks.count += count * 4;
            else this.inventory.slots.push({ name: 'oak_planks', type: oakPlanksId, count: count * 4 });
        },
        armorManager: { equipAll() {} }
    };
    return bot;
}

test('craftRecipe falls back to recipesAll and handles signed shapeless ingredients', async () => {
    await loadGameData();
    const bot = createBot(58);
    const result = await craftRecipe(bot, 'oak_planks', 2);

    assert.equal(result, true);
    assert.equal(bot.lastCraft.count, 2);
    assert.equal(bot.lastCraft.station, null);
    assert.equal(bot.inventory.slots.find(item => item.name === 'oak_planks').count, 8);
    assert.match(bot.output, /Successfully crafted oak_planks/);
});

test('craftRecipe diagnoses missing ingredients instead of claiming no recipe exists', async () => {
    await loadGameData();
    const bot = createBot(0);
    const result = await craftRecipe(bot, 'oak_planks', 1);

    assert.equal(result, false);
    assert.equal(bot.lastCraft, undefined);
    assert.match(bot.output, /oak_log: need 1, have 0/);
});
