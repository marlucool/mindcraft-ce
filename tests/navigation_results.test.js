// SPDX-License-Identifier: CC0-1.0
// Navigation helpers must report whether the path was actually completed, not merely whether a target exists.
import test from 'node:test';
import assert from 'node:assert/strict';
import minecraftData from 'minecraft-data';
import { Vec3 } from 'vec3';
import rootSettings from '../settings.js';
import { setSettings } from '../src/agent/settings.js';
import * as skills from '../src/agent/library/skills.js';

const VERSION = '1.21.11';

test.before(async () => {
    setSettings({ ...rootSettings, minecraft_version: VERSION, host: '127.0.0.1', port: 1, auth: 'offline' });
    const mc = await import('../src/utils/mcdata.js');
    const loader = mc.initBot('NavigationResultsTest');
    loader.on('error', () => {});
    loader.emit('login');
    loader.end();
});

function makeBot({ navigation = 'resolve', target = new Vec3(0, 64, 0) } = {}) {
    const botEntity = { position: new Vec3(0, 64, 0), height: 1.8 };
    const targetEntity = { name: 'zombie', type: 'mob', position: target, isValid: true };
    const bot = {
        username: 'TestBot',
        version: VERSION,
        registry: minecraftData(VERSION),
        game: { gameMode: 'survival', minY: -64 },
        entity: botEntity,
        entities: { 2: targetEntity },
        players: { Alex: { entity: { name: 'Alex', type: 'player', position: target, isValid: true } } },
        output: '',
        inventory: { items: () => [], slots: [] },
        modes: { isOn: () => false, pause() {} },
        findBlocks: () => [target],
        nearestEntity: predicate => Object.values(bot.entities).find(predicate) ?? null,
        blockAt: position => ({ name: 'stone', position, boundingBox: 'block', diggable: true }),
        pathfinder: {
            getPathFromTo: function* () {
                yield { result: { status: 'success', path: [] } };
            },
            setMovements() {},
            goto() {
                if (navigation === 'reject') return Promise.reject(new Error('NoPath: test route blocked'));
                return Promise.resolve();
            },
        },
    };
    return bot;
}

test('goToNearestBlock returns false when its target exists but navigation fails', async () => {
    const bot = makeBot({ navigation: 'reject' });
    assert.equal(await skills.goToNearestBlock(bot, 'stone', 2, 16), false);
});

test('goToNearestEntity returns false when its target exists but navigation fails', async () => {
    const bot = makeBot({ navigation: 'reject' });
    assert.equal(await skills.goToNearestEntity(bot, 'zombie', 2, 16), false);
});

test('goToPlayer returns false when navigation fails instead of reporting success', async () => {
    const bot = makeBot({ navigation: 'reject' });
    assert.equal(await skills.goToPlayer(bot, 'Alex'), false);
    assert.match(bot.output, /Could not reach Alex/);
});

test('goToPlayer returns true after navigation succeeds', async () => {
    const bot = makeBot({ navigation: 'resolve' });
    assert.equal(await skills.goToPlayer(bot, 'Alex'), true);
    assert.match(bot.output, /You have reached Alex/);
});
