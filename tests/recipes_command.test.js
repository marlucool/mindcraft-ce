// !recipes lists every crafting recipe for an item, with its ingredients and how many it makes, so the
// agent can see all the ways an item can be made (stick from oak_planks or bamboo or charcoal, torch from
// coal or charcoal) rather than only the one !getCraftingPlan picks. This checks the listing, the
// no-recipe case, and that the command is exposed to the model like any other query.
import test from 'node:test';
import assert from 'node:assert/strict';
import rootSettings from '../settings.js';
import { setSettings } from '../src/agent/settings.js';
import { initBot } from '../src/utils/mcdata.js';
import { executeCommand, getCommand, getCommandDocs } from '../src/agent/commands/index.js';
import { getToolDefinitions } from '../src/agent/commands/tool_registry.js';

async function loadGameData() {
    setSettings({ ...rootSettings, host: '127.0.0.1', port: 1, auth: 'offline' });
    const bot = initBot('GameData');
    bot.on('error', () => {});
    bot.emit('login');
    bot.end();
    return bot;
}

const agentFor = bot => ({
    name: 'Bot', bot, blocked_actions: [], worldMemory: {},
    actions: { currentActionLabel: '' }, isIdle: () => true,
    prompter: { profile: {} },
});

test('!recipes lists every recipe for an item with ingredients and output', async () => {
    const bot = await loadGameData();
    const agent = agentFor(bot);
    const res = await executeCommand(agent, '!recipes("stick")');
    assert.match(res, /RECIPES for stick/);
    // The planks recipes and the bamboo recipe are both there.
    assert.match(res, /2 oak_planks -> 4 stick/);
    assert.match(res, /2 bamboo -> 1 stick/);
    // A multi-ingredient recipe joins with " + ".
    const torch = await executeCommand(agent, '!recipes("torch")');
    assert.match(torch, /1 coal \+ 1 stick -> 4 torch/);
    assert.match(torch, /1 charcoal \+ 1 stick -> 4 torch/);
});

test('!recipes says when an item has no crafting recipe', async () => {
    const bot = await loadGameData();
    const agent = agentFor(bot);
    // oak_log is a real item but has no crafting recipe (it is gathered, not crafted). The ItemName
    // check has already rejected any name that is not an item, so a name that reaches here is a real
    // item with no recipe - there is nothing to suggest, and the plain answer is the whole answer.
    const res = await executeCommand(agent, '!recipes("oak_log")');
    assert.match(res, /oak_log has no crafting recipe/);
    assert.doesNotMatch(res, /Closest/);
});

test('!recipes is registered, documented, and takes one required item', async () => {
    const bot = await loadGameData();
    const agent = agentFor(bot);
    assert.ok(getCommand('!recipes'));
    assert.ok(getToolDefinitions(agent).map(t => t.function.name).includes('recipes'));
    assert.match(getCommandDocs(agent), /!recipes/);
    const spec = getToolDefinitions(agent).find(t => t.function.name === 'recipes');
    assert.deepEqual(spec.function.parameters.required, ['item']);
    assert.equal(spec.function.parameters.properties.item.type, 'string');
});
