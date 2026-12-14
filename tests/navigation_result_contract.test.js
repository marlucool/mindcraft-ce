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
import { goToNearestBlock, goToNearestEntity, goToPlayer, followPlayer } from '../src/agent/library/skills.js';

const VERSION = '1.21.11';
const registry = minecraftData(VERSION);

test.before(() => {
    setSettings({ ...rootSettings, minecraft_version: VERSION });
    mc.initializeMinecraftData(VERSION);
});

function makeBot({ gotoReject = true, onGoto = () => {}, searchStatuses = ['success'] } = {}) {
    const bot = new EventEmitter();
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
        entities: {},
        players: { target: { entity: { position: new Vec3(10, 64, 0) } } },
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
