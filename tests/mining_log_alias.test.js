// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import minecraftData from 'minecraft-data';
import { blockTypes } from '../src/agent/library/mining.js';

const registry = minecraftData('1.21.11');

test('logs alias expands to every log block in the active Minecraft registry', () => {
    const expected = Object.keys(registry.blocksByName)
        .filter(name => name.endsWith('_log'))
        .sort();

    assert.ok(expected.includes('oak_log'));
    assert.ok(expected.includes('spruce_log'));
    assert.ok(expected.includes('birch_log'));
    assert.ok(expected.includes('dark_oak_log'));
    assert.ok(expected.includes('mangrove_log'));
    assert.ok(expected.includes('cherry_log'));
    assert.deepEqual([...blockTypes('logs', registry)].sort(), expected);
});

test('singular log alias has the same meaning as logs', () => {
    assert.deepEqual(
        [...blockTypes('log', registry)].sort(),
        [...blockTypes('logs', registry)].sort()
    );
});

test('specific block names and existing ore categories retain their existing expansions', () => {
    assert.deepEqual([...blockTypes('oak_log', registry)], ['oak_log']);
    assert.deepEqual(
        [...blockTypes('coal', registry)].sort(),
        ['coal', 'coal_ore', 'deepslate_coal_ore'].sort()
    );
});

test('log aliases require a registry and do not accidentally match the literal alias', () => {
    assert.deepEqual([...blockTypes('logs')], []);
});
