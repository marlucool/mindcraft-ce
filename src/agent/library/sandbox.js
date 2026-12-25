// What generated code is given to work with: the bot, the skills, and a few packages. All of it goes through one
// membrane (membrane.js), so none of it is a bare host object. The SES compartment (lockdown.js) keeps generated
// code away from process, fs and the network, and this keeps what it is handed from being a way round that.
//
// The bot is handed over nearly whole. newAction exists to do things we did not think of, so this is a DENY list:
// only properties with no benign use for generated code are blocked.
//
//   _client, socket, session, options - the raw protocol client: arbitrary packets,
//       the connection socket, and the account's session/access token
//   loadPlugin, loadPlugins            - loading host code as a "plugin"
//   end, quit, connect                 - connection control
//   emit, _events, _eventsCount, listeners, rawListeners, removeAllListeners, newListener
//                                      - faking lifecycle events like 'kicked' or 'idle' or reaching listeners
//                                        through the prototype confuses the agent. Registration for newListener and
//                                        removeListener is blocked; removing an ordinary listener still works.
//
// tests/sandbox.test.js tries the known ways out. Run it after adding a plugin or a package.

import { EventEmitter } from 'events';
import { createRequire } from 'module';
import { Vec3 } from 'vec3';
import { makeMembrane } from './membrane.js';
import { actionContext, onActionCleanup, withAction } from '../action_context.js';
import * as skills from './skills.js';
import * as world from './world.js';

const hostRequire = createRequire(import.meta.url);

export const BLOCKED = [
    '_client', 'socket', 'session', 'options',
    'loadPlugin', 'loadPlugins',
    'end', 'quit', 'connect',
    'emit', '_events', '_eventsCount',
    'listeners', 'rawListeners', 'removeAllListeners', 'newListener',
];

/**
 * The packages generated code can ask for with require(). Each is here because it only computes: it holds game
 * data or builds plain objects, and opens no file, socket or process. A package that can do more than that must
 * not be added, the membrane does not make it safe. Models know these from mineflayer code, and write
 * `require('minecraft-data')(bot.version)` without being asked to.
 * Each entry is given the membrane and the bot, and returns what require() answers with.
 */
const PACKAGES = {
    // game data: blocks, items, recipes, foods, entities... Shared with mineflayer, so it is read-only
    'minecraft-data': ({ readOnly }, bot) => (version) => readOnly(hostRequire('minecraft-data')(version ?? bot.version)),
    'vec3': () => hostRequire('vec3'),
    // the goals to give bot.pathfinder, and Movements to configure it. Not the plugin itself
    'mineflayer-pathfinder': () => {
        const { goals, Movements } = hostRequire('mineflayer-pathfinder');
        return { goals, Movements };
    },
    'prismarine-item': () => hostRequire('prismarine-item'),
    'prismarine-block': () => hostRequire('prismarine-block'),
    'prismarine-entity': () => hostRequire('prismarine-entity'),
    'prismarine-recipe': () => hostRequire('prismarine-recipe'),
};
export const PACKAGE_NAMES = Object.keys(PACKAGES);

/**
 * @param {import('mineflayer').Bot} bot the real mineflayer bot.
 * @returns {{ bot: object, endowments: object, unwrap: Function }} the `bot` to call generated code with, the
 *   globals for its compartment, and unwrap(value) to get the host's own object back from something it threw.
 */
// EventEmitter's static helpers can reach the bot's listeners or add a listener when given the bot as an
// argument; generated code already has on/once/removeListener on the bot itself where needed.
const BLOCKED_CALLS = Reflect.ownKeys(EventEmitter).flatMap(key => {
    const descriptor = Reflect.getOwnPropertyDescriptor(EventEmitter, key);
    return descriptor && typeof descriptor.value === 'function'
        ? [[descriptor.value, `EventEmitter.${String(key)}`]]
        : [];
});


// Event callbacks registered by generated code belong to the action that registered them. This carries its
// AsyncLocalStorage context into Mineflayer's packet callbacks and removes listeners when that action ends.
function makeActionListenerBinding(bot) {
    const records = new WeakMap();

    const stackFor = (emitter, event, listener, create = false) => {
        let byListener = records.get(emitter);
        if (!byListener && create) records.set(emitter, byListener = new WeakMap());
        if (!byListener) return null;
        let byEvent = byListener.get(listener);
        if (!byEvent && create) byListener.set(listener, byEvent = new Map());
        if (!byEvent) return null;
        let stack = byEvent.get(event);
        if (!stack && create) byEvent.set(event, stack = []);
        return stack || null;
    };

    const forget = (emitter, event, listener, entry) => {
        const stack = stackFor(emitter, event, listener);
        if (!stack) return;
        const index = stack.indexOf(entry);
        if (index >= 0) stack.splice(index, 1);
    };

    const fail = (owner, error) => {
        // Cancellation of a detached callback is expected; it must stop quietly and never affect a later action.
        if (owner.signal.aborted || owner.completed) return;
        // The thrown value belongs to generated code and may be a proxy with hostile getters or coercion hooks.
        // Never let error reporting itself escape the callback boundary.
        let message = 'unknown error';
        try {
            if (typeof error?.message === 'string') message = error.message;
            else if (typeof error === 'string') message = error;
        } catch {}
        try { console.error('Generated event listener failed:', message); } catch {}
        if (!owner.signal.aborted && !owner.completed && owner.controller) {
            const reason = new Error(`Generated event listener failed: ${message}`);
            reason.code = 'callback_error';
            owner.controller.abort(reason);
        }
    };

    return {
        register(emitter, event, listener, method) {
            const owner = actionContext(bot);
            if (!owner) return listener;
            if (owner.completed || owner.signal.aborted) throw new Error('Cannot register an event listener after its action has ended.');

            const once = method === EventEmitter.prototype.once || method === EventEmitter.prototype.prependOnceListener;
            const entry = { done: false, wrapped: null, unregister: null };
            entry.cleanup = () => {
                if (entry.done) return;
                entry.done = true;
                try {
                    if (emitter instanceof EventEmitter) Reflect.apply(EventEmitter.prototype.removeListener, emitter, [event, entry.wrapped]);
                    else if (typeof emitter.removeListener === 'function') Reflect.apply(emitter.removeListener, emitter, [event, entry.wrapped]);
                } catch {}
                entry.unregister?.();
                forget(emitter, event, listener, entry);
            };
            entry.wrapped = function (...args) {
                if (once) entry.cleanup();
                if (owner.completed || owner.signal.aborted) return;
                let result;
                try {
                    result = withAction(owner, () => Reflect.apply(listener, this, args));
                    // Promise.resolve safely assimilates thenables. Reading result.then directly here could invoke
                    // a generated getter outside the listener's error boundary and throw through the host emitter.
                    Promise.resolve(result).catch(error => fail(owner, error));
                } catch (error) {
                    fail(owner, error);
                    return;
                }
                return result;
            };
            entry.unregister = onActionCleanup(bot, entry.cleanup);
            stackFor(emitter, event, listener, true).push(entry);
            return entry.wrapped;
        },
        remove(emitter, event, listener) {
            const stack = stackFor(emitter, event, listener);
            const entry = stack?.[stack.length - 1];
            if (!entry) return listener;
            entry.cleanup();
            return entry.wrapped;
        },
    };
}

export function makeSandbox(bot) {
    const membrane = makeMembrane({ guarded: bot, blocked: BLOCKED, blockedCalls: BLOCKED_CALLS, listenerBinding: makeActionListenerBinding(bot) });
    const loaded = new Map();
    const load = (name) => {
        if (!Object.hasOwn(PACKAGES, name))
            throw new Error(`Can not require '${name}'. Available in generated code: ${PACKAGE_NAMES.join(', ')}.`);
        if (!loaded.has(name)) loaded.set(name, PACKAGES[name](membrane, bot));
        return loaded.get(name);
    };
    if (bot.registry) membrane.readOnly(bot.registry);

    const endowments = {
        skills: membrane.wrap(skills),
        world: membrane.wrap(world),
        log: membrane.wrap(skills.log),
        Vec3: membrane.wrap(Vec3),
        require: membrane.wrap((name) => load(String(name))),
    };
    // the two things nearly all mineflayer code starts by requiring, ready to use
    endowments.goals = membrane.wrap(load('mineflayer-pathfinder').goals);
    if (bot.version) endowments.mcData = membrane.wrap(load('minecraft-data')());

    // Error reporting only needs the original host error. A thrown function must never be
    // handed back as a callable or cause a second exception while describing the first.
    const unwrap = thrown => typeof thrown === 'function' ? 'a thrown function' : membrane.unwrap(thrown);
    return { bot: membrane.wrap(bot), endowments, unwrap };
}

/** Just the wrapped bot, for tests. */
export function makeBotFacade(bot) {
    return makeSandbox(bot).bot;
}
