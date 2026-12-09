import test from 'node:test';
import assert from 'node:assert/strict';
import { isHostile } from '../src/utils/mcdata.js';

test('does not classify neutral endermen and zombified piglins as hostile', () => {
    for (const type of ['mob', 'hostile']) {
        assert.equal(isHostile({type, name: 'enderman'}), false);
        assert.equal(isHostile({type, name: 'zombified_piglin'}), false);
    }
});

test('retains hostile classification for ordinary hostile mobs', () => {
    for (const name of ['zombie', 'creeper', 'skeleton', 'spider']) {
        assert.equal(isHostile({type: 'mob', name}), true);
    }
});

test('keeps golems and invalid entities non-hostile', () => {
    assert.equal(isHostile({type: 'mob', name: 'iron_golem'}), false);
    assert.equal(isHostile({type: 'mob', name: 'snow_golem'}), false);
    assert.equal(isHostile(null), false);
    assert.equal(isHostile({}), false);
});
