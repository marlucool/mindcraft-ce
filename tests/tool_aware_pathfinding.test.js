// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import { EventEmitter } from 'node:events';
import Vec3 from 'vec3';
import minecraftData from 'minecraft-data';
import assert from 'node:assert/strict';
import { protectUnharvestableBlocks, canContinuePathDig, goToGoal } from '../src/agent/library/skills.js';
import { withAction } from '../src/agent/action_context.js';
import { initializeMinecraftData } from '../src/utils/mcdata.js';

const VERSION = '1.21.11';
const registry = minecraftData(VERSION);
test.before(() => initializeMinecraftData(VERSION));

function navigationBot(statuses) {
    const bot = new EventEmitter();
    const searched = [];
    const selected = [];
    const previousMovements = {name: 'previous'};
    Object.assign(bot, {
        output: '',
        interrupt_code: false,
        version: VERSION,
        registry,
        game: {gameMode: 'survival', minY: -64},
        entity: {
            position: new Vec3(0.5, 64, 0.5),
            width: 0.6,
            height: 1.8,
            yaw: 0,
            effects: {},
        },
        inventory: {items: () => [], slots: []},
        entities: {},
        players: {},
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
            async goto() { selected.push(this.movements); },
            stop() {},
        },
    });
    return {bot, searched, selected, previousMovements};
}

async function runNavigation(state, options = {}) {
    const owner = {bot: state.bot, signal: new AbortController().signal, cleanups: new Set()};
    return withAction(owner, () => goToGoal(state.bot, {isEnd: () => false, heuristic: () => 1}, options));
}

test('preferred path excludes blocks without a matching harvest tool', () => {
    const bot = {
        game: { gameMode: 'survival' },
        registry: { blocksByName: {
            stone: { id: 1, harvestTools: { 101: true } },
            oak_log: { id: 2, harvestTools: { 102: true } },
            dirt: { id: 3, harvestTools: {} },
        }},
        inventory: { items: () => [] },
        heldItem: null,
    };
    const movements = { blocksCantBreak: new Set() };
    assert.equal(protectUnharvestableBlocks(bot, movements), movements);
    assert.deepEqual([...movements.blocksCantBreak].sort((a, b) => a - b), [1, 2]);
});

test('tool carried anywhere in inventory is sufficient for the preferred path', () => {
    const bot = {
        game: { gameMode: 'survival' },
        registry: { blocksByName: {
            stone: { id: 1, harvestTools: { 101: true } },
            oak_log: { id: 2, harvestTools: { 102: true } },
        }},
        inventory: { items: () => [{ type: 101 }] },
    };
    const movements = { blocksCantBreak: new Set() };
    protectUnharvestableBlocks(bot, movements);
    assert.deepEqual([...movements.blocksCantBreak], [2]);
});

test('held tool is considered even if inventory listing omits it', () => {
    const bot = {
        game: { gameMode: 'survival' },
        registry: { blocksByName: { stone: { id: 1, harvestTools: { 101: true } } } },
        inventory: { items: () => [] },
        heldItem: { type: 101 },
    };
    const movements = { blocksCantBreak: new Set() };
    protectUnharvestableBlocks(bot, movements);
    assert.equal(movements.blocksCantBreak.size, 0);
});

test('creative mode leaves harvest restrictions untouched', () => {
    const bot = {
        game: { gameMode: 'creative' },
        registry: { blocksByName: { stone: { id: 1, harvestTools: { 101: true } } } },
        inventory: { items: () => [] },
    };
    const movements = { blocksCantBreak: new Set() };
    protectUnharvestableBlocks(bot, movements);
    assert.equal(movements.blocksCantBreak.size, 0);
});

test('diggable blocks remain valid escape-route targets even without harvestable drops', () => {
    const bot = { digTime: block => block.digMs };
    assert.equal(canContinuePathDig(bot, { diggable: true, digMs: 5000 }), true);
    assert.equal(canContinuePathDig(bot, { diggable: true, digMs: 20000 }), false);
    assert.equal(canContinuePathDig(bot, { diggable: true, digMs: Infinity }), false);
    assert.equal(canContinuePathDig(bot, { diggable: false, digMs: 500 }), false);
    assert.equal(canContinuePathDig(bot, null), false);
});


test('goToGoal uses a truly non-destructive profile when a safe route exists', async () => {
    const state = navigationBot(['success']);
    await runNavigation(state);

    assert.equal(state.searched.length, 1, 'a safe route avoids a destructive search');
    const chosen = state.selected[0];
    assert.ok(chosen);
    assert.equal(chosen.canDig, false);
    assert.equal(chosen.allow1by1towers, false);
    assert.deepEqual(chosen.scafoldingBlocks, []);
});

test('a timed-out safe search never authorizes destructive fallback', async () => {
    const state = navigationBot(['timeout']);
    await runNavigation(state);

    assert.equal(state.searched.length, 1, 'an inconclusive search must not trigger fallback');
    assert.equal(state.selected.length, 1);
    assert.equal(state.selected[0].canDig, false);
    assert.equal(state.selected[0].allow1by1towers, false);
});

test('digging fallback is considered only after a definitive safe noPath result', async () => {
    const state = navigationBot(['noPath', 'success']);
    await runNavigation(state);

    assert.equal(state.searched.length, 2);
    assert.equal(state.searched[0].canDig, false);
    assert.equal(state.searched[0].allow1by1towers, false);
    assert.equal(state.selected[0].canDig, true);
    assert.equal(state.selected[0].allow1by1towers, false, 'scaffolding stays disabled unless explicitly allowed');
});

test('digging can be forbidden even when no safe route exists', async () => {
    const state = navigationBot(['noPath']);

    await assert.rejects(
        runNavigation(state, {allowDigging: false}),
        {name: 'NoPath'}
    );
    assert.equal(state.searched.length, 1);
    assert.equal(state.selected.length, 0, 'no movement starts with a destructive profile');
});

test('goToGoal does not start movement when neither safe nor fallback search finds a route', async () => {
    const state = navigationBot(['noPath', 'noPath']);

    await assert.rejects(runNavigation(state), {name: 'NoPath'});
    assert.equal(state.searched.length, 2);
    assert.equal(state.selected.length, 0);
});

test('scaffolding fallback requires explicit permission', async () => {
    const state = navigationBot(['noPath', 'success']);
    await runNavigation(state, {allowDigging: false, allowScaffolding: true});

    assert.equal(state.selected[0].canDig, false);
    assert.equal(state.selected[0].allow1by1towers, true);
    assert.ok(state.selected[0].scafoldingBlocks.length > 0);
});

test('a timed-out digging fallback keeps the live route non-destructive', async () => {
    const state = navigationBot(['noPath', 'timeout']);
    await runNavigation(state);

    assert.equal(state.searched.length, 2);
    assert.equal(state.selected.length, 1);
    assert.equal(state.selected[0].canDig, false);
    assert.equal(state.selected[0].allow1by1towers, false);
    assert.deepEqual(state.selected[0].scafoldingBlocks, []);
});
