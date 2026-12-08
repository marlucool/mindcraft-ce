// SPDX-License-Identifier: CC0-1.0
import test, { before } from 'node:test';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import minecraftData from 'minecraft-data';
import { Vec3 } from 'vec3';
import rootSettings from '../settings.js';
import { setSettings } from '../src/agent/settings.js';
import { initBot } from '../src/utils/mcdata.js';
import { moveAway, moveAwayFromEntity, avoidEnemies, stay, wait } from '../src/agent/library/skills.js';

const VERSION = '1.21.11';
const registry = minecraftData(VERSION);

before(() => {
    setSettings({ ...rootSettings, minecraft_version: VERSION, host: '127.0.0.1', port: 1, auth: 'offline' });
    const loader = initBot('RetreatValidationTest');
    loader.on('error', () => {});
    loader.emit('login');
    loader.end();
});

function fakeBot({ destination = null, cheat = false } = {}) {
    const bot = Object.assign(new EventEmitter(), {
        registry, version: VERSION, game: { minY: -64 },
        entity: { position: new Vec3(0, 64, 0), effects: {} },
        output: '', interrupt_code: false,
        inventory: { items: () => [], slots: [] }, entities: {},
        modes: { isOn: mode => mode === 'cheat' && cheat, pause() {} },
        chat() {}, blockAt() { return null; },
        pathfinder: {
            bestHarvestTool: () => null,
            setMovements() {}, setGoal() {}, stop() {},
            *getPathFromTo() { yield { result: { status: 'success', path: [] } }; },
            async getPathTo() { return { status: 'success', path: [{ x: 8, y: 64, z: 0 }] }; },
            async goto() { if (destination) bot.entity.position = destination.clone(); },
        },
    });
    return bot;
}

test('moveAway reports success only after reaching the requested separation', async () => {
    const bot = fakeBot({ destination: new Vec3(6, 64, 0) });
    assert.equal(await moveAway(bot, 5), true);
});

test('moveAway reports failure if pathfinder resolves without moving', async () => {
    assert.equal(await moveAway(fakeBot(), 5), false);
});

test('moveAway rejects invalid distances and pre-interrupted actions', async () => {
    const bot = fakeBot();
    assert.equal(await moveAway(bot, 0), false);
    assert.equal(await moveAway(bot, Number.NaN), false);
    bot.interrupt_code = true;
    assert.equal(await moveAway(bot, 5), false);
});

test('moveAwayFromEntity verifies actual separation', async () => {
    const target = { name: 'zombie', position: new Vec3(2, 64, 0) };
    const bot = fakeBot({ destination: new Vec3(10, 64, 0) });
    assert.equal(await moveAwayFromEntity(bot, target, 5), true);
    assert.equal(await moveAwayFromEntity(fakeBot(), target, 5), false);
});

test('avoidEnemies returns false when interrupted while a hostile remains nearby', async () => {
    const bot = fakeBot();
    const enemy = { name: 'zombie', type: 'mob', position: new Vec3(2, 64, 0) };
    bot.nearestEntity = predicate => predicate(enemy) ? enemy : null;
    const pending = avoidEnemies(bot, 5);
    setTimeout(() => { bot.interrupt_code = true; }, 10);
    assert.equal(await pending, false);
});

test('avoidEnemies rejects invalid distances without pausing modes', async () => {
    let pauses = 0;
    const bot = fakeBot();
    bot.modes.pause = () => { pauses++; };
    assert.equal(await avoidEnemies(bot, 0), false);
    assert.equal(await avoidEnemies(bot, Number.NaN), false);
    assert.equal(pauses, 0);
});

test('stay returns false when interrupted before its requested duration', async () => {
    const bot = { output: '', interrupt_code: false, modes: { pause() {} } };
    const pending = stay(bot, 5);
    setTimeout(() => { bot.interrupt_code = true; }, 10);
    assert.equal(await pending, false);
});

test('stay and wait reject invalid durations', async () => {
    const bot = { output: '', interrupt_code: false, modes: { pause() {} } };
    assert.equal(await stay(bot, -2), false);
    assert.equal(await stay(bot, Number.NaN), false);
    assert.equal(await wait(bot, -1), false);
    assert.equal(await wait(bot, Number.NaN), false);
    assert.equal(await wait(bot, Number.POSITIVE_INFINITY), false);
    assert.equal(await wait(bot, 0), true);
});
