// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import minecraftData from 'minecraft-data';
import rootSettings from '../settings.js';
import { setSettings } from '../src/agent/settings.js';
import { initializeMinecraftData } from '../src/utils/mcdata.js';
import { withAction } from '../src/agent/action_context.js';
import { goToNearestBlock, goToNearestEntity, goToPlayer } from '../src/agent/library/skills.js';

const VERSION = '1.21.11';
const registry = minecraftData(VERSION);

test.beforeEach(() => {
    setSettings({ ...rootSettings, minecraft_version: VERSION });
    initializeMinecraftData(VERSION);
});

function makeBot({ gotoReject = true, onGoto = () => {} } = {}) {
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
        modes: { isOn: () => false, pause() {} },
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
            setMovements() {},
            getPathFromTo() {
                return [{ result: { status: 'success', path: [] } }][Symbol.iterator]();
            },
            async goto() {
                onGoto();
                if (gotoReject) throw new Error('NoPath: test route blocked');
            },
            stop() {},
        },
    });
    return bot;
}

test('nearest-block navigation returns false when its route cannot be completed', async () => {
    const bot = makeBot();
    assert.equal(await goToNearestBlock(bot, 'oak_log'), false);
});

test('nearest-entity navigation returns false when its route cannot be completed', async () => {
    const bot = makeBot();
    assert.equal(await goToNearestEntity(bot, 'zombie'), false);
});

test('player navigation returns false on an ordinary route failure', async () => {
    const bot = makeBot();
    assert.equal(await goToPlayer(bot, 'target'), false);
    assert.match(bot.output, /Could not reach target/);
});

test('player navigation returns true after a successful goto', async () => {
    const bot = makeBot({ gotoReject: false });
    assert.equal(await goToPlayer(bot, 'target'), true);
    assert.match(bot.output, /You have reached target/);
});

test('player navigation does not swallow action cancellation', async () => {
    const controller = new AbortController();
    const bot = makeBot({
        onGoto: () => controller.abort(new Error('Action cancelled by newer command')),
    });
    const owner = { bot, signal: controller.signal, cleanups: new Set() };
    await assert.rejects(
        withAction(owner, () => goToPlayer(bot, 'target')),
        /Action cancelled by newer command/
    );
});
