// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import Vec3 from 'vec3';
import minecraftData from 'minecraft-data';
import { findPlayerName, goToPlayer, followPlayer } from '../src/agent/library/skills.js';

const registry = minecraftData('1.21.11');

test('player lookup matches usernames without case sensitivity', () => {
    const bot = { players: { Marlu: {}, Steve: {} } };
    assert.equal(findPlayerName(bot, 'marlu'), 'Marlu');
    assert.equal(findPlayerName(bot, 'STEVE'), 'Steve');
    assert.equal(findPlayerName(bot, 'unknown'), null);
});

test('player lookup handles missing names and an empty player list', () => {
    assert.equal(findPlayerName({ players: {} }, ''), null);
    assert.equal(findPlayerName({}, 'Steve'), null);
    assert.equal(findPlayerName({ players: { Marlu: {} } }, null), null);
});

test('goToPlayer uses the canonical player name for cheat teleport', async () => {
    const chats = [];
    const bot = {
        username: 'CornBot',
        output: '',
        players: { MixedCasePlayer: { entity: null } },
        modes: { isOn: mode => mode === 'cheat', pause() {} },
        chat: message => chats.push(message),
    };

    assert.equal(await goToPlayer(bot, 'mixedcaseplayer'), true);
    assert.deepEqual(chats, ['/tp @s MixedCasePlayer']);
    assert.match(bot.output, /Teleported to MixedCasePlayer/);
});

test('goToPlayer recognises its own name case-insensitively', async () => {
    const chats = [];
    const bot = {
        username: 'CornBot',
        output: '',
        players: {},
        modes: { isOn: () => true, pause() {} },
        chat: message => chats.push(message),
    };

    assert.equal(await goToPlayer(bot, 'cornbot'), true);
    assert.deepEqual(chats, []);
    assert.match(bot.output, /already at cornbot/i);
});

test('followPlayer resolves the player entity using a case-insensitive name', async () => {
    const player = { position: new Vec3(0, 64, 0) };
    const respawnedPlayer = { position: new Vec3(1, 64, 0) };
    let bot;
    bot = {
        username: 'CornBot',
        output: '',
        interrupt_code: false,
        registry,
        version: '1.21.11',
        game: { gameMode: 'survival' },
        inventory: { items: () => [], slots: [] },
        entities: {},
        players: { MixedCasePlayer: { entity: player } },
        entity: { position: new Vec3(0, 64, 0), height: 1.8, eyeHeight: 1.62, width: 0.6 },
        modes: { pause() { bot.interrupt_code = true; }, unpause() {}, isOn: () => false },
        pathfinder: {
            goals: [],
            setMovements() {},
            setGoal(goal) { this.goals.push(goal); },
            stop() {},
        },
    };

    const originalTimeout = globalThis.setTimeout;
    const originalInterval = globalThis.setInterval;
    const originalClearInterval = globalThis.clearInterval;
    let timerCount = 0;
    globalThis.setTimeout = callback => {
        timerCount++;
        if (timerCount === 1) bot.players.MixedCasePlayer.entity = null;
        if (timerCount === 2) bot.players.MixedCasePlayer.entity = respawnedPlayer;
        callback();
        return 0;
    };
    globalThis.setInterval = () => 1;
    globalThis.clearInterval = () => {};
    try {
        assert.equal(await followPlayer(bot, 'mixedcaseplayer'), null, 'a temporary interruption must remain resumable');
        assert.equal(bot.pathfinder.goals.length, 2, 'follow goal is refreshed after the player entity unloads and returns');
        assert.equal(timerCount, 2, 'follow waits through an unloaded entity without ending the action');
        assert.match(bot.output, /actively following player mixedcaseplayer/i);
    } finally {
        globalThis.setTimeout = originalTimeout;
        globalThis.setInterval = originalInterval;
        globalThis.clearInterval = originalClearInterval;
    }
});

 
test('followPlayer returns false when the target disappears', async () => {
    const player = { position: new Vec3(0, 64, 0) };
    const bot = {
        username: 'CornBot',
        output: '',
        interrupt_code: false,
        registry,
        version: '1.21.11',
        game: { gameMode: 'survival' },
        inventory: { items: () => [], slots: [] },
        entities: {},
        players: { MixedCasePlayer: { entity: player } },
        entity: { position: new Vec3(0, 64, 0), height: 1.8, eyeHeight: 1.62, width: 0.6 },
        modes: { pause() {}, unpause() {}, isOn: () => false },
        pathfinder: {
            setMovements() {},
            setGoal() {},
            stop() {},
        },
    };

    const originalTimeout = globalThis.setTimeout;
    const originalInterval = globalThis.setInterval;
    const originalClearInterval = globalThis.clearInterval;
    globalThis.setTimeout = callback => {
        // Simulate a real disconnect: an online player with an unloaded
        // entity should be followed, but a removed player entry should end it.
        delete bot.players.MixedCasePlayer;
        callback();
        return 0;
    };
    globalThis.setInterval = () => 1;
    globalThis.clearInterval = () => {};
    try {
        assert.equal(await followPlayer(bot, 'mixedcaseplayer'), false);
        assert.match(bot.output, /player is no longer available/i);
    } finally {
        globalThis.setTimeout = originalTimeout;
        globalThis.setInterval = originalInterval;
        globalThis.clearInterval = originalClearInterval;
    }
});
