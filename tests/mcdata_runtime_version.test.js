// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import rootSettings from '../settings.js';
import { setSettings } from '../src/agent/settings.js';
import { resolveMinecraftVersion } from '../src/utils/mcdata.js';

test('game data follows Mineflayer negotiated version instead of a stale configured default', () => {
    setSettings({ ...rootSettings, minecraft_version: '1.21.6' });

    assert.equal(resolveMinecraftVersion('1.21.11'), '1.21.11');
    assert.equal(resolveMinecraftVersion(null), '1.21.6');
});

test('auto version mode waits for Mineflayer to negotiate a concrete version', () => {
    setSettings({ ...rootSettings, minecraft_version: 'auto' });

    assert.equal(resolveMinecraftVersion(null), null);
    assert.equal(resolveMinecraftVersion('1.21.11'), '1.21.11');
});
