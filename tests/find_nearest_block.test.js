// !findNearestBlock reports where the nearest block of a type is, without moving there, so the agent can
// plan a walk before !searchForBlock commits to one. This checks it finds and reports a block, says none
// is in range, calls out a name that is not quite right with the matching names, and handles several
// types at once.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import rootSettings from '../settings.js';
import { setSettings } from '../src/agent/settings.js';
import { initBot, getBlockId } from '../src/utils/mcdata.js';
import { executeCommand } from '../src/agent/commands/index.js';

// Load the game data so mc.getBlockId works; the command's local catalogue search supplies invalid-name hints, and return a bot the command can
// search. Each block carries its real type id, so findBlocks can honour the type filter the search
// passes (mineflayer's findBlocks matches block.type against the requested ids). entity.position is
// where the bot stands, so distance is measured from there.
async function loadGameData(blocksByPosition = {}) {
    setSettings({ ...rootSettings, host: '127.0.0.1', port: 1, auth: 'offline' });
    const gameBot = initBot('GameData');
    gameBot.on('error', () => {});
    gameBot.emit('login');
    gameBot.end();
    const entries = Object.entries(blocksByPosition).map(([p, block]) => {
        const [x, y, z] = p.split(' ').map(Number);
        return { position: new Vec3(x, y, z), block: { ...block, type: getBlockId(block.name) } };
    });
    return {
        entity: { position: new Vec3(10, 64, 10) },
        // Honour the type filter: return only the positions whose block type is among the requested ids.
        findBlocks: ({ matching }) => entries
            .filter(e => !Array.isArray(matching) || matching.includes(e.block.type))
            .map(e => e.position),
        blockAt: (position) => {
            const key = `${position.x} ${position.y} ${position.z}`;
            const entry = entries.find(e => e.position.equals(position));
            return entry ? entry.block : null;
        },
    };
}

const agentFor = bot => ({
    name: 'Bot', bot, blocked_actions: [], worldMemory: {},
    actions: { currentActionLabel: '' }, isIdle: () => true,
    prompter: { profile: {} },
});

test('!findNearestBlock reports a block it finds, with its position and distance', async () => {
    // A crafting table three blocks east of the bot (which stands at 10, 64, 10).
    const bot = await loadGameData({ '13 64 10': { name: 'crafting_table', position: new Vec3(13, 64, 10) } });
    const agent = agentFor(bot);
    const res = await executeCommand(agent, '!findNearestBlock("crafting_table", 16)');
    assert.match(res, /NEAREST BLOCK within 16 blocks/);
    assert.match(res, /crafting_table at \(13, 64, 10\), 3 away/);
});

test('!findNearestBlock says when nothing of the type is in range', async () => {
    const bot = await loadGameData(); // no blocks at all
    const agent = agentFor(bot);
    const res = await executeCommand(agent, '!findNearestBlock("oak_log", 16)');
    assert.match(res, /oak_log: none within 16 blocks/);
    assert.match(res, /No matching block was found in the bot’s available world data/);
});

test('!findNearestBlock calls out a name that is not quite right with matching block names', async t => {
    const bot = await loadGameData();
    const agent = agentFor(bot);
    const res = await executeCommand(agent, '!findNearestBlock("stair", 16)');
    assert.match(res, /stair: not a known block/);
    assert.match(res, /Matching blocks containing \"stair\"/);
    assert.match(res, /acacia_stairs/); // the ranked hint names a real block
});

test('!findNearestBlock handles several types at once', async () => {
    // An oak log two blocks east; no birch log anywhere.
    const bot = await loadGameData({ '12 64 10': { name: 'oak_log', position: new Vec3(12, 64, 10) } });
    const agent = agentFor(bot);
    const res = await executeCommand(agent, '!findNearestBlock("oak_log,birch_log", 16)');
    assert.match(res, /NEAREST BLOCKS within 16 blocks/);
    assert.match(res, /oak_log at \(12, 64, 10\), 2 away/);
    assert.match(res, /birch_log: none within 16 blocks/);
});

test('!findNearestBlock is registered, documented, and its range is optional', async t => {
    const bot = await loadGameData();
    const agent = agentFor(bot);
    const { getCommand, getCommandDocs } = await import('../src/agent/commands/index.js');
    const { getToolDefinitions } = await import('../src/agent/commands/tool_registry.js');
    assert.ok(getCommand('!findNearestBlock'));
    assert.ok(getToolDefinitions(agent).map(t => t.function.name).includes('findNearestBlock'));
    assert.match(getCommandDocs(agent), /!findNearestBlock/);
    const spec = getToolDefinitions(agent).find(t => t.function.name === 'findNearestBlock');
    assert.deepEqual(spec.function.parameters.required, ['block_types']);
    assert.equal(spec.function.parameters.properties.range.type, 'integer');
});
