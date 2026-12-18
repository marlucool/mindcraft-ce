// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import minecraftData from 'minecraft-data';
import rootSettings from '../settings.js';
import { setSettings } from '../src/agent/settings.js';
import { withAction } from '../src/agent/action_context.js';
import * as mc from '../src/utils/mcdata.js';
import { goToNearestBlock, goToNearestEntity, goToPlayer, followPlayer, protectUnharvestableBlocks } from '../src/agent/library/skills.js';

const VERSION = '1.21.11';
const registry = minecraftData(VERSION);

test.before(() => {
    setSettings({ ...rootSettings, minecraft_version: VERSION });
    mc.initializeMinecraftData(VERSION);
});

function makeBot({ gotoReject = true, onGoto = () => {}, searchStatuses = ['success'] } = {}) {
    const bot = new EventEmitter();
    const targetPlayer = {
        id: 2, type: 'player', username: 'target',
        position: new Vec3(10, 64, 0), height: 1.8, eyeHeight: 1.62,
    };
    Object.assign(bot, {
        username: 'bot',
        output: '',
        version: VERSION,
        registry,
        game: { minY: -64, height: 384, gameMode: 'survival' },
        entity: {
            position: new Vec3(0.5, 64, 0.5),
            effects: {},
            yaw: 0,
            pitch: 0,
            velocity: new Vec3(0, 0, 0),
            onGround: true,
            isInWater: false,
            isInLava: false,
        },
        inventory: { items: () => [], slots: [] },
        entities: { [targetPlayer.id]: targetPlayer },
        players: { target: { username: 'target', entity: targetPlayer } },
        modes: { isOn: () => false, pause() {}, unpause() {} },
        findBlocks: () => [new Vec3(10, 64, 0)],
        blockAt: position => ({
            name: 'oak_log',
            type: registry.blocksByName.oak_log.id,
            position: position.clone(),
            metadata: 0,
            boundingBox: 'block',
        }),
        nearestEntity: predicate => {
            const entity = { name: 'zombie', position: new Vec3(10, 64, 0) };
            return predicate(entity) ? entity : null;
        },
        clearControlStates() {},
        setControlState() {},
        stopDigging() {},
        pathfinder: {
            bestHarvestTool: () => null,
            movements: { name: 'original-movements' },
            setMovements(movements) { this.movements = movements; },
            getPathFromTo() {
                const status = searchStatuses.shift() ?? 'noPath';
                return [{ result: { status, path: [] } }][Symbol.iterator]();
            },
            async goto() {
                onGoto();
                if (gotoReject) throw new Error('NoPath: test route blocked');
            },
            setGoal() {},
            stop() {},
        },
    });
    return bot;
}

test('nearest-block navigation returns false when live goto rejects', async () => {
    let gotoCalls = 0;
    const bot = makeBot({ searchStatuses: ['success'], onGoto: () => { gotoCalls++; } });
    assert.equal(await goToNearestBlock(bot, 'oak_log'), false);
    assert.equal(gotoCalls, 1);
});

test('nearest-entity navigation returns false when live goto rejects', async () => {
    let gotoCalls = 0;
    const bot = makeBot({ searchStatuses: ['success'], onGoto: () => { gotoCalls++; } });
    assert.equal(await goToNearestEntity(bot, 'zombie'), false);
    assert.equal(gotoCalls, 1);
});

test('player navigation returns false when live goto rejects', async () => {
    let gotoCalls = 0;
    const bot = makeBot({ searchStatuses: ['success'], onGoto: () => { gotoCalls++; } });
    assert.equal(await goToPlayer(bot, 'target'), false);
    assert.equal(gotoCalls, 1);
    assert.match(bot.output, /Could not reach target/);
});

test('nearest-block navigation does not attempt live goto after a definitive preflight NoPath', async () => {
    let gotoCalls = 0;
    const bot = makeBot({ searchStatuses: ['noPath', 'noPath'], onGoto: () => { gotoCalls++; } });
    assert.equal(await goToNearestBlock(bot, 'oak_log'), false);
    assert.equal(gotoCalls, 0);
});

test('player navigation returns true after a successful goto', async () => {
    const bot = makeBot({ gotoReject: false, searchStatuses: ['success'] });
    assert.equal(await goToPlayer(bot, 'target'), true);
    assert.match(bot.output, /You have reached target/);
});

test('player navigation does not swallow action cancellation', async () => {
    const controller = new AbortController();
    const bot = makeBot({
        searchStatuses: ['success'],
        onGoto: () => controller.abort(new Error('Action cancelled by newer command')),
    });
    const owner = { bot, signal: controller.signal, cleanups: new Set() };
    await assert.rejects(
        withAction(owner, () => goToPlayer(bot, 'target')),
        /Action cancelled by newer command/
    );
});



test('bounded hand-digging is opt-in and excludes blocks that exceed the time limit', () => {
    class TestBlock {
        constructor(name) { this.name = name; this.diggable = true; }
        digTime() { return this.name === 'stone' ? 3000 : 30000; }
        static fromStateId(stateId) {
            return new TestBlock(stateId === 101 ? 'stone' : 'obsidian');
        }
    }
    const blocksByName = {
        stone: { id: 1, name: 'stone', diggable: true, harvestTools: { 257: true }, defaultState: 101 },
        obsidian: { id: 2, name: 'obsidian', diggable: true, harvestTools: { 257: true }, defaultState: 102 },
    };
    const sample = new TestBlock('air');
    sample.biome = {id: 0};
    const bot = {
        game: { gameMode: 'survival' },
        entity: { position: new Vec3(0, 64, 0) },
        registry: { blocksByName },
        inventory: { items: () => [] },
        blockAt: () => sample,
        digTime: block => {
            assert.equal(typeof block.digTime, 'function', 'bot.digTime requires a real Block instance');
            return block.digTime();
        },
    };
    const standard = { blocksCantBreak: new Set() };
    protectUnharvestableBlocks(bot, standard);
    assert.deepEqual([...standard.blocksCantBreak].sort(), [1, 2]);

    const recovery = { blocksCantBreak: new Set() };
    protectUnharvestableBlocks(bot, recovery, { allowBoundedHandDigging: true });
    assert.deepEqual([...recovery.blocksCantBreak], [2],
        'only the short hand-diggable block may be traversed in a recovery route');
});

test('continuous player follow disables digging and scaffolding and restores its prior profile', async () => {
    const bot = makeBot({searchStatuses: ['success']});
    const previousMovements = bot.pathfinder.movements;
    let profileUsedForFollow = null;
    const originalSetGoal = bot.pathfinder.setGoal.bind(bot.pathfinder);
    bot.pathfinder.setGoal = (goal, dynamic) => {
        if (goal) profileUsedForFollow = bot.pathfinder.movements;
        return originalSetGoal(goal, dynamic);
    };
    setTimeout(() => { bot.interrupt_code = true; }, 10);

    const result = await followPlayer(bot, 'target', 4);

    assert.equal(result, null);
    assert.ok(profileUsedForFollow);
    assert.equal(profileUsedForFollow.canDig, false);
    assert.equal(profileUsedForFollow.allow1by1towers, false);
    assert.deepEqual(profileUsedForFollow.scafoldingBlocks, []);
    assert.equal(bot.pathfinder.movements, previousMovements);
});
