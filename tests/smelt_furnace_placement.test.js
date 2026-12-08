// SPDX-License-Identifier: CC0-1.0
// Furnace placement must fail safely when no free position exists or the placed block cannot be verified.
import test from 'node:test';
import assert from 'node:assert/strict';
import Vec3 from 'vec3';
import rootSettings from '../settings.js';
import { setSettings } from '../src/agent/settings.js';

let mcPromise;
async function loadGameData() {
    if (!mcPromise) {
        mcPromise = (async () => {
            setSettings({...rootSettings, host: '127.0.0.1', port: 1, auth: 'offline'});
            const mc = await import('../src/utils/mcdata.js');
            const gameDataBot = mc.initBot('GameData');
            gameDataBot.on('error', () => {});
            gameDataBot.emit('login');
            gameDataBot.end();
            return mc;
        })();
    }
    return mcPromise;
}

function furnaceSmith(mc, {freeSpot}) {
    const slots = [
        {name: 'raw_iron', count: 4, type: mc.getItemId('raw_iron')},
        {name: 'furnace', count: 1, type: mc.getItemId('furnace')},
    ];
    const commands = [];
    const air = position => ({name: 'air', position, drops: [], diggable: false});
    const ground = position => ({name: 'stone', position, drops: [1], diggable: true});
    const bot = {
        output: '',
        interrupt_code: false,
        entity: {position: new Vec3(0, 64, 0)},
        inventory: {slots, items: () => slots, findInventoryItem: () => null},
        modes: {isOn: () => true, pause: () => {}},
        game: {gameMode: 'survival'},
        chat: message => commands.push(message),
        findBlocks: ({matching}) => typeof matching === 'function' && freeSpot ? [freeSpot] : [],
        blockAt: position => freeSpot && position.y < freeSpot.y ? ground(position) : air(position),
    };
    return {bot, commands};
}

test('smeltItem reports no free furnace position without placing anything', async () => {
    const mc = await loadGameData();
    const {smeltItem} = await import('../src/agent/library/skills.js');
    const {bot, commands} = furnaceSmith(mc, {freeSpot: null});
    assert.equal(await smeltItem(bot, 'raw_iron', 1), false);
    assert.match(bot.output, /Could not find a free space to place a furnace for raw_iron\./);
    assert.deepEqual(commands, []);
});

test('smeltItem reports an unverified placed furnace rather than proceeding as if one existed', async () => {
    const mc = await loadGameData();
    const {smeltItem} = await import('../src/agent/library/skills.js');
    const {bot, commands} = furnaceSmith(mc, {freeSpot: new Vec3(2, 64, 0)});
    assert.equal(await smeltItem(bot, 'raw_iron', 1), false);
    assert.match(bot.output, /Could not find the furnace placed for raw_iron\./);
    assert.doesNotMatch(bot.output, /There is no furnace nearby/);
    assert.equal(commands.length, 1);
});
