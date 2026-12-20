// The item and block catalogues are keyed by exact name, so getItemId('log') and getBlockId('stairs')
// return null and a command asked for "log" is rejected before it runs. !findItem and !findBlock let the
// agent discover the full names behind a fragment first: !findItem("log") lists oak_log, spruce_log and
// the rest, so it can then ask for one exactly. This checks the fragment search, its limit, and that the
// commands are exposed to the model like any other query.
import test from 'node:test';
import assert from 'node:assert/strict';
import rootSettings from '../settings.js';
import { setSettings } from '../src/agent/settings.js';
import { initBot } from '../src/utils/mcdata.js';
import * as mc from '../src/utils/mcdata.js';
import { getCommand, executeCommand, getCommandDocs } from '../src/agent/commands/index.js';
import { getToolDefinitions } from '../src/agent/commands/tool_registry.js';

// craftRecipe reads recipes from mcdata.js, which loads its game data when a bot logs in. A bot pointed at
// a closed port never connects; telling it that it logged in loads the data all the same.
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

test('matchItemNames finds every log, is case-insensitive, and respects the limit', async () => {
    const bot = await loadGameData();
    const agent = agentFor(bot);

    const logs = mc.matchItemNames('log');
    // The game ships oak, spruce, birch, jungle, acacia, dark_oak and mangrove logs, plus their stripped forms.
    assert.ok(logs.includes('oak_log'), logs.join(', '));
    assert.ok(logs.includes('spruce_log'), logs.join(', '));
    assert.ok(logs.every(name => name.includes('log')), 'every match contains the fragment');

    // Uppercase and mixed case find the same names.
    assert.deepEqual(mc.matchItemNames('LOG', 3), mc.matchItemNames('log', 3));

    // The limit caps the result, and the results are sorted so they are stable.
    const capped = mc.matchItemNames('log', 3);
    assert.equal(capped.length, 3);
    const sorted = [...logs].sort();
    assert.deepEqual(logs, sorted, 'results come back sorted');

    // A fragment with no letters or digits, an empty query, or a non-string matches nothing.
    assert.deepEqual(mc.matchItemNames('', 10), []);
    assert.deepEqual(mc.matchItemNames('   ', 10), []);
    assert.deepEqual(mc.matchItemNames(':::', 10), []);
    assert.deepEqual(mc.matchItemNames(null, 10), []);
    assert.deepEqual(mc.matchItemNames(42, 10), []);

    // A fragment nothing contains matches nothing.
    assert.deepEqual(mc.matchItemNames('zzzqqq', 10), []);
});

test('matchBlockNames finds stairs and doors, and caps at the limit', async () => {
    const bot = await loadGameData();

    const stairs = mc.matchBlockNames('stairs');
    assert.ok(stairs.includes('oak_stairs'), stairs.join(', '));
    assert.ok(stairs.every(name => name.includes('stairs')));

    const doors = mc.matchBlockNames('door', 5);
    assert.ok(doors.length <= 5);
    assert.ok(doors.includes('oak_door') || doors.includes('iron_door'), doors.join(', '));

    assert.deepEqual(mc.matchBlockNames('', 10), []);
    assert.deepEqual(mc.matchBlockNames(null, 10), []);
});

test('!findItem and !findBlock report matches, a cap note, and an empty catalogue hint', async () => {
    const bot = await loadGameData();
    const agent = agentFor(bot);

    const found = await executeCommand(agent, '!findItem("log")');
    assert.match(found, /ITEMS matching "log"/);
    assert.match(found, /oak_log/);
    assert.match(found, /spruce_log/);

    const capped = await executeCommand(agent, '!findBlock("stairs", 3)');
    assert.match(capped, /BLOCKS matching "stairs"/);
    assert.match(capped, /and more/);
    // Only three names are listed before the note.
    const listed = capped.split('\n').filter(line => line.startsWith('- '));
    assert.equal(listed.length, 3);

    const missing = await executeCommand(agent, '!findItem("zzzqqq")');
    assert.match(missing, /none/);
    assert.match(missing, /findBlock/); // points at the sibling command

    const missingBlock = await executeCommand(agent, '!findBlock("zzzqqq")');
    assert.match(missingBlock, /none/);
    assert.match(missingBlock, /findItem/);
});

test('the commands are exposed to the model and documented like any other query', async () => {
    const bot = await loadGameData();
    const agent = agentFor(bot);

    const findItem = getCommand('!findItem');
    const findBlock = getCommand('!findBlock');
    assert.ok(findItem, '!findItem is registered');
    assert.ok(findBlock, '!findBlock is registered');

    const names = getToolDefinitions(agent).map(tool => tool.function.name);
    assert.ok(names.includes('findItem'), 'findItem is in the tool registry');
    assert.ok(names.includes('findBlock'), 'findBlock is in the tool registry');

    const docs = getCommandDocs(agent);
    assert.match(docs, /!findItem/);
    assert.match(docs, /!findBlock/);
    // The query param is required; the limit is optional with a default.
    const spec = getToolDefinitions(agent).find(tool => tool.function.name === 'findItem');
    assert.deepEqual(spec.function.parameters.required, ['query']);
    assert.equal(spec.function.parameters.properties.limit.type, 'integer');
});
