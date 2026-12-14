import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryBank } from '../src/agent/memory_bank.js';

test('route landmarks are marked visited and survive serialization', () => {
    const bank = new MemoryBank();
    const original = bank.rememberHere('bridge near (20,40)', 20, 65, 40);
    assert.equal(original.visited, true);
    assert.equal(original.visitCount, 1);
    assert.ok(Number.isFinite(original.lastVisitTs));
    bank.logExperience('crossed the bridge');

    const restored = new MemoryBank();
    restored.loadRouteData(bank.getRouteData());
    const places = restored.placesNear(20, 40, 5);
    assert.equal(places.length, 1);
    assert.equal(places[0].visited, true);
    assert.equal(places[0].name, 'bridge near (20,40)');
    assert.deepEqual(restored.experiences, ['crossed the bridge']);
});

test('route-memory loading ignores malformed landmarks and bounds experience history', () => {
    const bank = new MemoryBank();
    bank.loadRouteData({
        places: [
            { name: 'valid', x: 1, y: 2, z: 3, visitCount: 2 },
            { name: '', x: 1, y: 2, z: 3 },
            { name: 'invalid', x: '1', y: 2, z: 3 }
        ],
        experiences: Array.from({length: 120}, (_, i) => 'experience ' + i)
    });
    assert.equal(bank.placesNear(1, 3, 1).length, 1);
    assert.equal(bank.placesNear(1, 3, 1)[0].visited, true);
    assert.equal(bank.experiences.length, 100);
    assert.equal(bank.experiences[0], 'experience 20');
});
