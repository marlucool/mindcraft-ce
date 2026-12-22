// A name that is not an item or block is often a fragment or a misspelling of one ("planks" for
// oak_planks, "oak_plank" for oak_planks). The crafting commands and the command dispatcher point at the
// closest real names instead of just saying the name is invalid, so the agent can ask for one exactly.
import test from 'node:test';
import assert from 'node:assert/strict';
import Vec3 from 'vec3';
import rootSettings from '../settings.js';
import { setSettings } from '../src/agent/settings.js';
import { initBot, getDetailedCraftingPlan, matchItemNames, matchBlockNames } from '../src/utils/mcdata.js';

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

test('matchItemNames finds the planks behind the fragment "planks"', async () => {
    const bot = await loadGameData();
    const planks = matchItemNames('planks', 8);
    assert.ok(planks.includes('oak_planks'), planks.join(', '));
    assert.ok(planks.includes('spruce_planks'), planks.join(', '));
    // A singular typo still finds the plural real names.
    assert.ok(matchItemNames('oak_plank', 5).includes('oak_planks'));
    // A name nothing contains matches nothing, so no hint is added.
    assert.deepEqual(matchItemNames('not_an_item', 5), []);
});

test('getDetailedCraftingPlan suggests close names for a fragment', async () => {
    await loadGameData();
    const plan = getDetailedCraftingPlan('planks', 4, {});
    assert.match(plan, /Invalid input/);
    assert.match(plan, /oak_planks/); // the suggestion names a real item
    assert.match(plan, /Did you mean/);
    // A valid item name gets a plan, not a suggestion.
    const valid = getDetailedCraftingPlan('oak_planks', 4, {});
    assert.doesNotMatch(valid, /Did you mean/);
    // A name with no close match gets the plain message, no empty suggestion list.
    const none = getDetailedCraftingPlan('zzzqqq', 1, {});
    assert.match(none, /Invalid input/);
    assert.doesNotMatch(none, /Did you mean/);
});

test('craftRecipe suggests close names when the name is not an item', async () => {
    const bot = await loadGameData();
    const { craftRecipe } = await import('../src/agent/library/skills.js');
    const craftBot = { output: '', entity: { position: new Vec3(0, 64, 0) }, inventory: { slots: [], items: () => [] }, recipesFor: () => [] };
    assert.equal(await craftRecipe(craftBot, 'planks', 1), false);
    // The original message is kept, and the closest real names are appended.
    assert.match(craftBot.output, /planks is either not an item, or it does not have a crafting recipe!/);
    assert.match(craftBot.output, /oak_planks/);
    assert.match(craftBot.output, /Closest items/);
    // A name with no close match keeps the message unchanged, with no empty hint.
    const plain = { output: '', entity: { position: new Vec3(0, 64, 0) }, inventory: { slots: [], items: () => [] }, recipesFor: () => [] };
    assert.equal(await craftRecipe(plain, 'not_an_item', 1), false);
    assert.match(plain.output, /not_an_item is either not an item, or it does not have a crafting recipe!/);
    assert.doesNotMatch(plain.output, /Closest items/);
});

test('the command dispatcher suggests close names for an invalid ItemName or BlockName', async () => {
    await loadGameData();
    const { parseCommandMessage } = await import('../src/agent/commands/index.js');
    // !craftRecipe's recipe_name is an ItemName. A fragment is rejected with item suggestions.
    const craft = parseCommandMessage('!craftRecipe("planks", 1)');
    assert.match(craft, /Invalid item type: planks/);
    assert.match(craft, /oak_planks/);
    assert.match(craft, /Closest items/);
    // !collectBlocks's type is a BlockName. A fragment gets block suggestions.
    const block = parseCommandMessage('!collectBlocks("stair", 1)');
    assert.match(block, /Invalid block type: stair/);
    assert.match(block, /oak_stairs/);
    assert.match(block, /Closest blocks/);
    // A name with no close match gets no suggestion list.
    const none = parseCommandMessage('!craftRecipe("zzzqqq", 1)');
    assert.match(none, /Invalid item type: zzzqqq/);
    assert.doesNotMatch(none, /Closest items/);
});

test('an item-or-block suggestion names each name once', async () => {
    await loadGameData();
    const { parseCommandMessage } = await import('../src/agent/commands/index.js');
    // !placeHere's type is a BlockOrItemName, and most blocks are items too, so the merged suggestion
    // must not list the same name twice.
    const reply = parseCommandMessage('!placeHere("oak_stair")');
    const names = reply.match(/Closest items or blocks: (.*)\./)[1].split(', ');
    assert.ok(names.length > 0, reply);
    assert.deepEqual(names, [...new Set(names)], reply);
});
