// Command-level tests for catalogue discovery, the bounded nearest-block query, and all recipe variants.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import rootSettings from '../settings.js';
import { setSettings } from '../src/agent/settings.js';
import { initBot, getAllItems, getAllBlocks } from '../src/utils/mcdata.js';
import { matchNames } from '../src/utils/mcdata.js';
import { executeCommand, getCommand, getCommands, getCommandDocs, parseCommandMessage } from '../src/agent/commands/index.js';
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

test('!findNames searches items, blocks, and both catalogues with prefix-first limits', async () => {
    const bot = await loadGameData();
    const agent = agentFor(bot);

    const items = await executeCommand(agent, '!findNames("log", "items", 10)');
    assert.match(items, /ITEMS containing "log"/);
    assert.match(items, /oak_log/);
    assert.match(items, /spruce_log/);

    const blocks = await executeCommand(agent, '!findNames("stairs", "blocks", 3)');
    assert.match(blocks, /BLOCKS containing "stairs"/);
    assert.match(blocks, /and more/);
    assert.equal(blocks.split('\n').filter(line => line.startsWith('- ')).length, 3);

    const both = await executeCommand(agent, '!findNames("planks")');
    assert.match(both, /ITEMS AND BLOCKS containing "planks"/);
    assert.match(both, /oak_planks/);

    const invalid = await executeCommand(agent, '!findNames("stairs", "entities")');
    assert.match(invalid, /Search kind must be/);
});

test('!findNames merges and ranks the full item/block catalogue before limiting', async () => {
    await loadGameData();
    const needle = 'stairs';
    const names = matchNames(needle, 'both', 20);
    assert.equal(names.length, 20);
    assert.equal(new Set(names).size, names.length);
    assert.ok(names.every(name => name.includes(needle)));
    const firstNonPrefix = names.findIndex(name => !name.startsWith(needle));
    const lastPrefix = names.reduce((last, name, index) => name.startsWith(needle) ? index : last, -1);
    assert.ok(firstNonPrefix === -1 || lastPrefix < firstNonPrefix, names.join(', '));
});

test('findNames is registered with optional kind and bounded limit in native tools', async () => {
    const bot = await loadGameData();
    const agent = agentFor(bot);
    assert.ok(getCommand('!findNames'));
    const tool = getToolDefinitions(agent).find(entry => entry.function.name === 'findNames');
    assert.ok(tool);
    assert.deepEqual(tool.function.parameters.required, ['query']);
    assert.equal(tool.function.parameters.properties.kind.type, 'string');
    assert.equal(tool.function.parameters.properties.limit.type, 'integer');
    assert.match(getCommandDocs(agent), /!findNames/);
});

test('every command example written as !name(...) in descriptions parses', async () => {
    await loadGameData();
    const invalid = [];
    for (const command of getCommands()) {
        for (const call of command.description.match(/![A-Za-z_]+\([^)]*\)/g) ?? []) {
            const parsed = parseCommandMessage(call);
            if (typeof parsed === 'string') invalid.push(`${command.name}: ${call} -> ${parsed}`);
        }
    }
    assert.deepEqual(invalid, []);
});

test('!findNearestBlock finds and reports the nearest currently readable block', async () => {
    const gameBot = await loadGameData();
    const blockPos = new Vec3(13, 64, 10);
    const bot = {
        entity: { position: new Vec3(10, 64, 10) },
        findBlocks: () => [blockPos],
        blockAt: position => position.equals(blockPos)
            ? { name: 'crafting_table', position: blockPos }
            : null,
    };
    const agent = agentFor(bot);
    const result = await executeCommand(agent, '!findNearestBlock("crafting_table", 16)');
    assert.match(result, /crafting_table at \(13, 64, 10\), 3 away/);
});

test('!findNearestBlock separates no-result and invalid-name answers', async () => {
    await loadGameData();
    const bot = {
        entity: { position: new Vec3(10, 64, 10) },
        findBlocks: () => [],
        blockAt: () => null,
    };
    const agent = agentFor(bot);
    const missing = await executeCommand(agent, '!findNearestBlock("oak_log", 16)');
    assert.match(missing, /oak_log: none within 16 blocks/);

    const invalid = await executeCommand(agent, '!findNearestBlock("stair", 16)');
    assert.match(invalid, /stair: not a known block/);
    assert.match(invalid, /Matching blocks containing "stair"/);
    assert.match(invalid, /acacia_stairs/);
});

test('nearest-block command caps multi-type input and validates exact block names', async () => {
    await loadGameData();
    const agent = agentFor({
        entity: { position: new Vec3(0, 64, 0) },
        findBlocks: () => [],
        blockAt: () => null,
    });
    const many = await executeCommand(agent, '!findNearestBlock("oak_log,birch_log,spruce_log,stone,dirt,grass_block,oak_stairs,oak_door,oak_planks", 16)');
    assert.match(many, /Search up to 8 block types at a time/);
});

test('discovery tools enforce search bounds even when native tool arguments bypass command parsing', async () => {
    await loadGameData();
    const agent = agentFor({
        entity: { position: new Vec3(0, 64, 0) },
        findBlocks: () => [],
        blockAt: () => null,
    });
    assert.match(getCommand('!findNames').perform(agent, 'log', 'both', 201), /Limit must be an integer from 1 to 200/);
    assert.match(getCommand('!findNearestBlock').perform(agent, 'oak_log', 129), /Range must be an integer from 1 to 128/);
    assert.match(getCommand('!findNearestBlock').perform(agent, 'oak_log', 0), /Range must be an integer from 1 to 128/);
});

test('!findNearestBlock reports when the bot has not spawned', async () => {
    await loadGameData();
    const agent = agentFor({ entity: null });
    assert.match(getCommand('!findNearestBlock').perform(agent, 'oak_log'), /Bot has not spawned yet/);
});

test('new discovery commands appear in model docs and tool definitions', async () => {
    const bot = await loadGameData();
    const agent = agentFor(bot);
    for (const name of ['findNames', 'findNearestBlock', 'recipes']) {
        assert.ok(getCommand(`!${name}`), `${name} is a command`);
        assert.ok(getToolDefinitions(agent).some(tool => tool.function.name === name), `${name} is a native tool`);
        assert.match(getCommandDocs(agent), new RegExp(`!${name}`));
    }
});


test('!stats tolerates a spawned bot whose game and time metadata are not ready yet', async () => {
    const bot = await loadGameData();
    bot.entity = { position: new Vec3(1, 64, 1) };
    bot.world = undefined;
    bot.entities = {};
    bot.modes = { getMiniDocs: () => '' };
    const result = await executeCommand(agentFor(bot), '!stats');
    assert.match(result, /Gamemode: Unknown/);
    assert.match(result, /Health: Unknown/);
    assert.match(result, /Hunger: Unknown/);
    assert.match(result, /Time: Unknown/);
    assert.match(result, /Biome: unknown/);
});
