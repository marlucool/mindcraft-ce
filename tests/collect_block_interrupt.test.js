// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import minecraftData from 'minecraft-data';
import { collectBlocks } from '../src/agent/library/mining.js';
import { withAction, guardBotActions } from '../src/agent/action_context.js';

const TEST_VERSION = '1.21.11';
const registry = minecraftData(TEST_VERSION);

function fixture({ goto } = {}) {
    let worldState = 'dirt';
    let collected = 0;
    const target = {
        name: 'dirt', type: registry.blocksByName.dirt.id, stateId: registry.blocksByName.dirt.minStateId,
        position: new Vec3(1, 64, 0), boundingBox: 'block',
        canHarvest: () => true
    };
    const bot = Object.assign(new EventEmitter(), {
        registry, version: TEST_VERSION, world: {}, entities: {},
        inventory: { items: () => collected ? [{ name: 'dirt', count: collected }] : [] },
        entity: { position: new Vec3(0, 64, 0), width: 0.6, height: 1.8, yaw: 0, pitch: 0, onGround: true, effects: {}, velocity: new Vec3(0, 0, 0), isInWater: false, isInLava: false },
        world: {},
        game: { gameMode: 'survival' },
        heldItem: { type: 1 },
        interrupt_code: false,
        pathfinder: {
            movements: null,
            goal: undefined,
            setMovements(value) { this.movements = value; },
            setGoal(value) { this.goal = value; },
            goto: async (...args) => goto ? goto(...args) : undefined
        },
        tool: { equipForBlock: async () => {} },
        digTime: () => 50,
        dig: async block => { worldState = 'air'; bot.emit('blockUpdate', block, { type: 0, name: 'air', position: block.position }); },
        stopDigging() {},
        blockAt: () => worldState === 'air'
            ? { name: 'air', type: 0, position: target.position }
            : target
    });
    guardBotActions(bot);
    const run = options => collectBlocks(bot, 'dirt', 1, {
        find: predicate => {
            const block = bot.blockAt(target.position);
            return block && predicate(block) ? [block] : [];
        },
        pickup: async () => { collected++; },
        ...options
    });
    const withOwner = signal => withAction({ bot, signal, cleanups: new Set() }, () => run());
    return { bot, target, run, withOwner, get collected() { return collected; } };
}

test('collectBlocks completes a confirmed single-block collection', async () => {
    const state = fixture();
    const result = await state.run();
    assert.equal(result.status, 'ok', result.text);
    assert.equal(result.data?.broken ?? result.broken, 1);
    assert.equal(state.collected, 1);
});

for (const errorName of ['PathStopped', 'GoalChanged']) {
    test(`collectBlocks treats ${errorName} as interrupted and never retries the target`, async () => {
        let calls = 0;
        const state = fixture({ goto: async () => {
            calls++;
            const error = new Error('Navigation ownership changed');
            error.name = errorName;
            throw error;
        }});
        const result = await state.run();
        assert.equal(calls, 1);
        assert.equal(result.status, 'cancelled');
        assert.equal(result.code, 'interrupted');
        assert.match(result.text, /Collection of dirt interrupted/);
    });
}

test('collectBlocks settles promptly when its active navigation is cancelled', async () => {
    let entered;
    const started = new Promise(resolve => { entered = resolve; });
    const state = fixture({ goto: () => {
        entered();
        return new Promise(() => {});
    }});
    const controller = new AbortController();
    const running = state.withOwner(controller.signal);
    await started;
    controller.abort(new Error('New action took ownership'));
    const result = await running;
    assert.equal(result.status, 'cancelled');
    assert.equal(result.code, 'interrupted');
    assert.equal(state.bot.pathfinder.goal, null);
    assert.equal(state.bot.listenerCount('blockUpdate'), 0);
    assert.equal(state.bot.listenerCount('action_dig_target'), 0);
    assert.equal(state.collected, 0);
});

test('collectBlocks stops before searching when an interrupt is already set', async () => {
    const state = fixture();
    state.bot.interrupt_code = true;
    const result = await state.run({ find: () => { throw new Error('must not search after stop'); }});
    assert.equal(result.status, 'cancelled');
    assert.equal(result.code, 'interrupted');
    assert.equal(state.collected, 0);
});
