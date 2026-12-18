// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import {EventEmitter} from 'node:events';
import Vec3 from 'vec3';
import assert from 'node:assert/strict';
import minecraftData from 'minecraft-data';
import { createMiningMovements, gotoMiningGoal } from '../src/agent/library/mining.js';
import { withAction } from '../src/agent/action_context.js';

const registry = minecraftData('1.21.11');

function botWith(items) {
    return { registry, inventory: { items: () => items } };
}

test('mining approaches enable safe scaffold climbing with available dirt/cobblestone', () => {
    const movements = createMiningMovements(botWith([
        { name: 'dirt', type: registry.itemsByName.dirt.id, count: 4 },
        { name: 'cobblestone', type: registry.itemsByName.cobblestone.id, count: 3 },
    ]));
    assert.equal(movements.allow1by1towers, true);
    assert.equal(movements.dontCreateFlow, true);
    assert.equal(movements.countScaffoldingItems(), 7);
    assert.deepEqual(movements.scafoldingBlocks, [
        registry.itemsByName.dirt.id,
        registry.itemsByName.cobblestone.id,
    ]);
});

test('mining movement can use common wood blocks carried as scaffolding', () => {
    const movements = createMiningMovements(botWith([
        { name: 'jungle_log', type: registry.itemsByName.jungle_log.id, count: 2 },
        { name: 'oak_planks', type: registry.itemsByName.oak_planks.id, count: 5 },
    ]));
    assert.equal(movements.allow1by1towers, true);
    assert.equal(movements.countScaffoldingItems(), 7);
    assert.ok(movements.scafoldingBlocks.includes(registry.itemsByName.jungle_log.id));
    assert.ok(movements.scafoldingBlocks.includes(registry.itemsByName.oak_planks.id));
});

test('mining movement does not invent scaffold blocks when none are carried', () => {
    const movements = createMiningMovements(botWith([]));
    assert.equal(movements.allow1by1towers, true);
    assert.equal(movements.countScaffoldingItems(), 0);
});


test('mining can build a strictly non-destructive approach profile', () => {
    const movements = createMiningMovements(botWith([
        {name: 'dirt', type: registry.itemsByName.dirt.id, count: 4},
    ]), {allowDigging: false, allowScaffolding: false});

    assert.equal(movements.canDig, false);
    assert.equal(movements.allow1by1towers, false);
    assert.deepEqual(movements.scafoldingBlocks, []);
});

test('mining enables digging and carried safe scaffolds only when fallback is requested', () => {
    const movements = createMiningMovements(botWith([
        {name: 'dirt', type: registry.itemsByName.dirt.id, count: 4},
        {name: 'oak_planks', type: registry.itemsByName.oak_planks.id, count: 2},
        {name: 'oak_slab', type: registry.itemsByName.oak_slab.id, count: 8},
    ]), {allowDigging: true, allowScaffolding: true});

    assert.equal(movements.canDig, true);
    assert.equal(movements.allow1by1towers, true);
    assert.ok(movements.scafoldingBlocks.includes(registry.itemsByName.dirt.id));
    assert.ok(movements.scafoldingBlocks.includes(registry.itemsByName.oak_planks.id));
    assert.ok(!movements.scafoldingBlocks.includes(registry.itemsByName.oak_slab.id));
});


function miningNavigationBot(statuses, items = [], previousMovements = {
    name: 'previous',
    canDig: true,
    allowParkour: true,
    allow1by1towers: true,
    scafoldingBlocks: [registry.itemsByName.dirt.id],
}) {
    const bot = new EventEmitter();
    const searched = [];
    const usedMovements = [];
    Object.assign(bot, {
        registry,
        version: '1.21.11',
        game: {minY: -64, gameMode: 'survival'},
        entity: {position: new Vec3(0.5, 64, 0.5)},
        inventory: {items: () => items, slots: []},
        entities: {},
        pathfinder: {
            movements: previousMovements,
            getPathFromTo(movements) {
                searched.push(movements);
                const status = statuses.shift();
                return (function* () {
                    yield {result: {status, path: []}};
                })();
            },
            setMovements(movements) { this.movements = movements; },
            async goto() { usedMovements.push(this.movements); },
            setGoal() {},
        },
    });
    return {bot, searched, usedMovements, previousMovements};
}

async function runMiningNavigation(state) {
    const owner = {bot: state.bot, signal: new AbortController().signal, cleanups: new Set()};
    return withAction(owner, () => gotoMiningGoal(
        state.bot,
        {isEnd: () => false, heuristic: () => 1},
        5000,
        () => {},
        'test ore'
    ));
}

test('mining chooses a safe route first and keeps digging and scaffolding disabled', async () => {
    const state = miningNavigationBot(['success']);
    await runMiningNavigation(state);

    assert.equal(state.searched.length, 1);
    assert.equal(state.searched[0].canDig, false);
    assert.equal(state.searched[0].allow1by1towers, false);
    assert.deepEqual(state.searched[0].scafoldingBlocks, []);
    assert.equal(state.usedMovements[0].canDig, false);
    assert.equal(state.usedMovements[0].allow1by1towers, false);
    assert.equal(state.bot.pathfinder.movements, state.previousMovements);
});

test('mining does not enable digging after an inconclusive safe-path timeout', async () => {
    const state = miningNavigationBot(['timeout']);
    await runMiningNavigation(state);

    assert.equal(state.searched.length, 1);
    assert.equal(state.usedMovements[0].canDig, false);
    assert.equal(state.usedMovements[0].allow1by1towers, false);
});

test('mining permits a restricted dig/scaffold fallback only after safe noPath', async () => {
    const items = [
        {name: 'dirt', type: registry.itemsByName.dirt.id, count: 4},
        {name: 'oak_planks', type: registry.itemsByName.oak_planks.id, count: 2},
    ];
    const state = miningNavigationBot(['noPath', 'success'], items);
    await runMiningNavigation(state);

    assert.equal(state.searched.length, 2);
    assert.equal(state.searched[0].canDig, false);
    assert.equal(state.searched[1].canDig, true);
    assert.equal(state.usedMovements[0].canDig, true);
    assert.equal(state.usedMovements[0].allow1by1towers, true);
    assert.ok(state.usedMovements[0].scafoldingBlocks.includes(registry.itemsByName.dirt.id));
    assert.equal(state.bot.pathfinder.movements, state.previousMovements);
});

test('mining does not start a destructive route when both searches return noPath', async () => {
    const state = miningNavigationBot(['noPath', 'noPath']);
    await assert.rejects(runMiningNavigation(state), {name: 'NoPath'});
    assert.equal(state.searched.length, 2);
    assert.equal(state.usedMovements.length, 0);
    assert.equal(state.bot.pathfinder.movements, state.previousMovements);
});



test('mining live goto receives the remaining overall timeout after safe preflight', async () => {
    const state = miningNavigationBot(['success']);
    state.bot.pathfinder.goto = () => new Promise(() => {});
    const controller = new AbortController();
    const owner = {bot: state.bot, signal: controller.signal, cleanups: new Set()};
    const originalSetTimeout = globalThis.setTimeout;
    let liveTimeout = null;
    globalThis.setTimeout = (callback, delay, ...args) => {
        if (delay > 3000) liveTimeout = delay;
        return originalSetTimeout(callback, delay, ...args);
    };
    try {
        const running = withAction(owner, () => gotoMiningGoal(
            state.bot, {isEnd: () => false, heuristic: () => 1}, 20000, () => {}, 'test ore'
        ));
        await new Promise(resolve => setImmediate(resolve));
        assert.ok(liveTimeout > 10000, `expected live navigation to receive the remaining deadline, got ${liveTimeout}`);
        controller.abort(new Error('test cancellation'));
        await assert.rejects(running, /test cancellation/);
    } finally {
        globalThis.setTimeout = originalSetTimeout;
    }
});

test('plant collection restrictions survive a failed safe route', async () => {
    const plantMovements = {
        name: 'plant-only',
        canDig: false,
        allowParkour: false,
        allow1by1towers: false,
        scafoldingBlocks: [],
    };
    const state = miningNavigationBot(['noPath'], [], plantMovements);

    await assert.rejects(runMiningNavigation(state), {name: 'NoPath'});
    assert.equal(state.searched.length, 1, 'no destructive fallback search is permitted');
    assert.equal(state.usedMovements.length, 0);
    assert.equal(state.bot.pathfinder.movements, plantMovements);
});

test('a timed-out mining fallback keeps the live route non-destructive', async () => {
    const state = miningNavigationBot(['noPath', 'timeout']);
    await runMiningNavigation(state);

    assert.equal(state.searched.length, 2);
    assert.equal(state.usedMovements.length, 1);
    assert.equal(state.usedMovements[0].canDig, false);
    assert.equal(state.usedMovements[0].allow1by1towers, false);
    assert.deepEqual(state.usedMovements[0].scafoldingBlocks, []);
});
