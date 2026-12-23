// Every loop in model-written code checks for a stop at the top of its body, so a loop that never awaits ends at
// the action's time limit, and one that does await ends when the action is stopped.
//
// The runs of generated code go in a child process with a time limit of its own: a loop the check missed would
// hold the thread for good, and no test timeout could end it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CHECKED_BOT, checkedBotForSource, guardLoops, LOOP_CHECK, LOOP_CHECK_BREAK, LOOP_CHECK_THROWS } from '../src/agent/loop_guard.js';
import { addInterruptChecks } from '../src/agent/coder.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const src = file => JSON.stringify(new URL(`../src/agent/${file}`, import.meta.url).href);

/** Runs an ES module in a child process, killed after `limitMs`; it prints `RESULT <json>` and exits. */
function scenario(body, limitMs = 60000) {
    const code = `
        import { EventEmitter } from 'node:events';
        import { setSettings } from ${src('settings.js')};
        import { ActionManager } from ${src('action_manager.js')};
        import { guardBotActions } from ${src('action_context.js')};
        const bot = Object.assign(new EventEmitter(), { output: '', interrupt_code: false, modes: { pause() {} } });
        guardBotActions(bot);
        const agent = { name: 'LoopGuardTest', bot, prompter: { profile: {} },
            clearBotLogs() { bot.output = ''; bot.interrupt_code = false; },
            requestInterrupt() { bot.interrupt_code = true; } };
        agent.actions = new ActionManager(agent);
        const done = value => { console.log('RESULT ' + JSON.stringify(value)); process.exit(0); };
        ${body}`;
    return new Promise((resolve, reject) => {
        execFile(process.execPath, ['--input-type=module', '-e', code], { cwd: ROOT, timeout: limitMs, killSignal: 'SIGKILL' },
            (error, stdout, stderr) => {
                if (error) return reject(new Error(`${error.killed ? 'the generated code never ended' : error.message}\n${stderr}`));
                const line = stdout.split('\n').find(each => each.startsWith('RESULT '));
                if (!line) return reject(new Error(`no result\n${stdout}\n${stderr}`));
                resolve(JSON.parse(line.slice('RESULT '.length)));
            });
    });
}

const count = (text, part) => text.split(part).length - 1;

test('every kind of loop gets the check at the top of its body', () => {
    const body = [
        'for (let i = 0; i < 3; i++) { a(); }',
        'for (const k in o) { b(); }',
        'for (const v of list) { c(); }',
        'for await (const v of stream) { d(); }',
        'while (x) { e(); }',
        'do { f(); } while (x);',
    ].join('\n');
    const guarded = guardLoops(body);
    assert.equal(count(guarded, LOOP_CHECK), 6);
    for (const line of guarded.split('\n')) assert.match(line, /\{ if \(__mc_bot\.interrupt_code\) return;/);
});

test('a loop body without braces gets them, and the code still means the same', async () => {
    const guarded = guardLoops('let n = 0;\nwhile (n < 5) n++\nfor (;;) break;\ndo n++; while (n < 8)\nfor (; n < 8;);\nreturn n;');
    assert.equal(count(guarded, LOOP_CHECK), 4);
    const run = new Function(CHECKED_BOT, `return (async () => {\n${guarded}\n})();`);
    assert.equal(await run({ interrupt_code: false }), 8, 'each loop ran as written');
});

test('nested loops, loops in functions and labeled continues are all checked and still work', async () => {
    const body = `let hits = 0;
outer: for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) { if (j === 1) continue outer; hits++; }
}
const inner = () => { let k = 0; while (k < 2) k++; return k; };
[1, 2].forEach(n => { for (let m = 0; m < n; m++) hits++; });
return hits + inner();`;
    const guarded = guardLoops(body);
    assert.equal(count(guarded, LOOP_CHECK), 4);
    const run = new Function(CHECKED_BOT, `return (async () => {\n${guarded}\n})();`);
    assert.equal(await run({ interrupt_code: false }), 3 + 3 + 2);
});

test('the checks go on the lines the loops are on, so line numbers still match', () => {
    const body = 'const a = 1;\nwhile (a) {\n    break;\n}\nfor (const x of [1])\n    log(x);\nreturn a;';
    const guarded = guardLoops(body);
    assert.equal(guarded.split('\n').length, body.split('\n').length);
    assert.equal(guardLoops('const s = "while (true) {}"; // for (;;) {}'), 'const s = "while (true) {}"; // for (;;) {}',
        'loops in strings and comments are not loops');
});

test('a stopped loop leaves its function, even when its body catches errors', async () => {
    const guarded = guardLoops('let n = 0;\nwhile (true) { try { n++; } catch { /* keep going */ } }\nreturn "went on";');
    const bot = { get interrupt_code() { return Date.now() > this.until; }, until: Date.now() + 20 };
    const run = new Function(CHECKED_BOT, `return (async () => {\n${guarded}\n})();`);
    assert.equal(await run(bot), undefined, 'the code after the loop did not run');
});

test('a loop in a listener left behind ends that call quietly once the bot is stopped', () => {
    // After a stop the flag stays up until the next action; a listener the code left on the bot still fires.
    const guarded = guardLoops('bot.on("entityMoved", entity => { for (const key in entity) bot.seen.push(key); });');
    const listeners = [];
    const bot = { interrupt_code: false, seen: [], on: (_name, listener) => listeners.push(listener) };
    new Function('bot', CHECKED_BOT, guarded)(bot, bot);
    listeners[0]({ id: 1 });
    assert.deepEqual(bot.seen, ['id']);
    bot.interrupt_code = true;
    assert.doesNotThrow(() => listeners[0]({ id: 2 }), 'an error here would reach no one and stop the agent');
    assert.deepEqual(bot.seen, ['id']);
});

test('a loop in a class static block, with no function to return from, throws', () => {
    const guarded = guardLoops('class Counter { static { for (;;) Counter.n = 1; } }\nreturn Counter;');
    assert.equal(guarded.split(LOOP_CHECK_THROWS).length - 1, 1);
    assert.equal(guarded.split(LOOP_CHECK).length - 1, 0);
    assert.throws(() => new Function(CHECKED_BOT, guarded)({ interrupt_code: true }), /Code interrupted/);
    const inMethod = guardLoops('class A { static { this.f = () => { while (true) {} }; } }');
    assert.equal(inMethod.split(LOOP_CHECK).length - 1, 1, 'a function inside the block returns as usual');
});

test('code that does not parse is handed back as it was', () => {
    const broken = 'while (true) {';
    assert.equal(guardLoops(broken), broken);
});

test('newAction lint accepts valid code with a loop in finally', async () => {
    const result = await scenario(`
        const { Coder } = await import(${src('coder.js')});
        agent.prompter.skill_libary = { getAllSkillDocs: async () => [] };
        const coder = new Coder(agent);
        const staged = await coder._stageCode(
            "await Promise.resolve(); try { bot.output += 'work'; } finally { for (let i = 0; i < 1; i++) { bot.output += 'cleanup'; } }"
        );
        const lint = await coder._lintCode(staged.src_lint_copy);
        done({ lint, injectedBreak: staged.src.includes('interrupt_code) break;') });
    `);
    assert.equal(result.lint, null);
    assert.equal(result.injectedBreak, true);
});

test('executeCode: a loop that never waits ends at the time limit', async () => {
    const result = await scenario(`
        const { ExecutorCodeAgent } = await import(${src('agents/executor.js')});
        setSettings({ allow_insecure_coding: true, code_timeout_mins: 0.002 });
        done(await new ExecutorCodeAgent(agent)._executeCode('let n = 0;\\nwhile (true) { n++; }'));`);
    assert.match(result, /timed out/);
});

test('executeCode: a loop that awaits only settled promises ends at the time limit', async () => {
    const result = await scenario(`
        const { ExecutorCodeAgent } = await import(${src('agents/executor.js')});
        setSettings({ allow_insecure_coding: true, code_timeout_mins: 0.002 });
        done(await new ExecutorCodeAgent(agent)._executeCode('for (;;) await null;'));`);
    assert.match(result, /timed out/);
});

test('executeCode: a waiting loop stops when the action is stopped, not only when its result is given up', async () => {
    const result = await scenario(`
        const { ExecutorCodeAgent } = await import(${src('agents/executor.js')});
        setSettings({ allow_insecure_coding: true, code_timeout_mins: -1 });
        bot.turns = 0;
        const running = new ExecutorCodeAgent(agent)._executeCode(
            'while (true) { bot.turns++; await skills.wait(bot, 5); }');
        const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
        await pause(100);
        await agent.actions.stop();
        const answer = await running;
        await pause(30);
        const stopped = bot.turns;
        await pause(100);
        done({ answer, going: stopped > 0, after: bot.turns - stopped });`);
    assert.equal(result.answer, 'Code execution was interrupted.');
    assert.equal(result.going, true);
    assert.equal(result.after, 0, 'the loop went no further after the stop');
});

test('!newAction: a loop that never waits ends at the time limit, and the model is not asked again', async () => {
    const result = await scenario(`
        const { Coder } = await import(${src('coder.js')});
        setSettings({ allow_insecure_coding: true, code_timeout_mins: 0.03 });
        let asked = 0;
        agent.prompter.promptCoding = async () => { asked++; return '\\u0060\\u0060\\u0060\\nlet n = await 0; // the lint asks for an await\\nwhile (true) n++;\\n\\u0060\\u0060\\u0060'; };
        agent.prompter.skill_libary = { getAllSkillDocs: async () => [] };
        const coder = new Coder(agent);
        await coder._lintCode('const warm = 1;'); // ESLint's first run is slow; keep it out of the time limit
        let code;
        const ended = await agent.actions.runAction('action:newAction', async () => {
            code = await coder.generateCode({ getHistory: () => [] });
        }, { timeout: 0.03 });
        done({ asked, timedout: ended.timedout, code });`);
    assert.equal(result.asked, 1);
    assert.equal(result.timedout, true);
    assert.equal(result.code, null);
});

test('a generated augment gets the checks in the code it runs', async () => {
    const { CodeAgent } = await import('../src/agent/agents/code.js');
    const { setSettings } = await import('../src/agent/settings.js');
    setSettings({ allow_insecure_coding: true, code_timeout_mins: 10 });
    const agent = { bot: { interrupt_code: false }, prompter: { profile: { code_agent: 'x' },
        requestTools: async () => [JSON.stringify({ is_complete: true, function_body: 'while (true) { await skills.wait(bot, 10); }' })] } };
    const coder = new CodeAgent(agent);
    let written;
    coder._register = (_name, _description, _parameters, source) => { written = source; return { name: 'spin' }; };
    await coder.generateAugment({ augment_name: 'spin', description: 'Spins.', parameters: [], task_context: '' });
    assert.match(written, /while \(true\) \{ if \(__mc_bot\.interrupt_code\) return;/);
});

test('a loop guard does not break code that declares its own bot inside a loop', () => {
    // Generated code can shadow `bot` with a local of the same name. A check that read that local at the top of
    // the loop body would find it in its temporal dead zone, and throw "Cannot access 'bot' before
    // initialization" with nothing stopped. The check reads the bot by a name of its own instead.
    const guarded = guardLoops('for (const item of [1]) { const bot = { value: item }; return bot.value; }');
    const run = new Function(CHECKED_BOT, `return (async () => {\n${guarded}\n})();`);
    assert.equal(run.constructor.length, 1);
    // The code runs and returns the value, with no ReferenceError, whether or not the bot is stopped.
    return run({ interrupt_code: false }).then(value => {
        assert.equal(value, 1, 'the loop ran as written');
        // And when the bot IS stopped, the guard still ends the loop rather than running the body.
        const stopped = { get interrupt_code() { return true; } };
        return run(stopped).then(ended => {
            assert.equal(ended, undefined, 'the stopped loop left its function');
        });
    });
});

// As the executor runs it: the body in a function of its own, with the bot under the checks' name from outside.
const runWrapped = (body, bot) =>
    new Function(CHECKED_BOT, 'agent', `return (async () => {\n${guardLoops(body)}\n})();`)(bot, { bot });

test('a body that starts with its own bot and has a loop still runs', async () => {
    const body = 'const bot = agent.bot;\nlet n = 0;\nfor (let i = 0; i < 3; i++) { n++; }\nreturn n;';
    assert.equal(await runWrapped(body, { interrupt_code: false }), 3);
});

test('a stopped bot still leaves that loop', async () => {
    const body = 'const bot = agent.bot;\nlet n = 0;\nwhile (true) { n++; }\nreturn n;';
    assert.equal(await runWrapped(body, { interrupt_code: true }), undefined);
});

test('a bot declared inside a loop does not break the check', async () => {
    const body = 'for (const item of [1]) { const bot = { value: item }; return bot.value; }';
    assert.equal(await runWrapped(body, { interrupt_code: false }), 1);
});

// The code can use the name `bot` for something of its own, or declare a function twice, wherever plain JavaScript
// lets it: the checks read the runner's own name for the bot, so nothing the code declares can get between them.
test('executeCode: code that declares its own bot runs, whatever it is declared with and wherever', async () => {
    const bodies = {
        'var, with a loop': 'var bot = agent.bot;\nlet n = 0;\nfor (let i = 0; i < 3; i++) { n++; }\nreturn n;',
        'const, with a loop': 'const bot = agent.bot;\nlet n = 0;\nfor (let i = 0; i < 3; i++) { n++; }\nreturn n;',
        'var, after a statement': 'let n = 3;\nvar bot = agent.bot;\nreturn n;',
        'const, after a statement': 'let n = 3;\nconst bot = agent.bot;\nreturn n;',
        'null, in a block': 'let n = 2;\nif (n) { n++; const bot = null; n += 0; }\nreturn n;',
        'a function declared twice': 'function a() { return 1; }\nfunction a() { return 3; }\nfor (const i of [1]) { a(); }\nreturn a();',
    };
    const answers = await scenario(`
        const { ExecutorCodeAgent } = await import(${src('agents/executor.js')});
        setSettings({ allow_insecure_coding: true, code_timeout_mins: 1 });
        const answers = {};
        for (const [name, body] of Object.entries(${JSON.stringify(bodies)}))
            answers[name] = await new ExecutorCodeAgent(agent)._executeCode(body);
        done(answers);`);
    assert.deepEqual(answers, Object.fromEntries(Object.keys(bodies).map(name => [name, '3'])));
});

test('executeCode: a loop in code with its own bot still ends at the time limit', async () => {
    const result = await scenario(`
        const { ExecutorCodeAgent } = await import(${src('agents/executor.js')});
        setSettings({ allow_insecure_coding: true, code_timeout_mins: 0.002 });
        done(await new ExecutorCodeAgent(agent)._executeCode('var bot = {};\\nlet n = 0;\\nwhile (true) { n++; }'));`);
    assert.match(result, /timed out/);
});

test('!newAction: code that declares its own bot passes the lint and runs to its end', async () => {
    const outputs = await scenario(`
        const { Coder } = await import(${src('coder.js')});
        agent.prompter.skill_libary = { getAllSkillDocs: async () => [] };
        const coder = new Coder(agent);
        const outputs = [];
        for (const body of ['const bot = await 1;', 'let n = await 0;\\nconst bot = 1;\\nfor (; n < 3;) n += bot;']) {
            bot.output = '';
            const { src, src_lint_copy } = await coder._stageCode(body);
            const lint = await coder._lintCode(src_lint_copy);
            if (!lint) await coder._compileCode(src).main();
            outputs.push(lint ?? bot.output.trim());
        }
        done(outputs);`);
    assert.deepEqual(outputs, ['Code finished.', 'Code finished.']);
});


test('loops in finally blocks break instead of returning or throwing over the original completion', () => {
    const body = `try {
    return 'original result';
} finally {
    while (true) { work(); }
    for (;;) cleanup();
}`;
    const guarded = guardLoops(body);
    const finalizer = guarded.slice(guarded.indexOf('finally'));
    assert.equal(finalizer.split(LOOP_CHECK_BREAK).length - 1, 2);
    assert.ok(!finalizer.includes(LOOP_CHECK));
    assert.ok(!finalizer.includes(LOOP_CHECK_THROWS));
});

test('the statement interrupt pass does not inject return or throw into finally blocks', () => {
    const src = `(async () => {
    try { return 'original'; }
    finally {
        for (;;) { work(); }
        while (ready) cleanup();
    }
})()`;
    const checked = addInterruptChecks(guardLoops(src));
    const finalizer = checked.slice(checked.indexOf('finally'));
    assert.ok(finalizer.includes(LOOP_CHECK_BREAK));
    assert.ok(!finalizer.includes(LOOP_CHECK));
    assert.ok(!finalizer.includes(LOOP_CHECK_THROWS));
});

test('functions nested in finally keep return checks and static blocks still throw outside finally', () => {
    const body = `try {} finally { const f = () => { while (ready) work(); }; }
class C { static { while (ready) work(); } }`;
    const guarded = guardLoops(body);
    assert.ok(guarded.includes('interrupt_code) return;'), 'a nested function can still return independently of its outer finally');
    assert.ok(guarded.includes('interrupt_code) throw'), 'static-block loops use a throw check because return is not allowed there');
});


test('executeCode contains a detached async listener static-block interrupt after its action ends', async () => {
    const result = await scenario(`
        const { ExecutorCodeAgent } = await import(${src('agents/executor.js')});
        setSettings({ allow_insecure_coding: true, code_timeout_mins: 1 });
        const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
        const emit = setTimeout(() => bot.emit('detached-static'), 1);
        await new ExecutorCodeAgent(agent)._executeCode(
            'bot.once("detached-static", async () => { await skills.wait(bot, 20); class C { static { while (true) {} } } });\\nawait skills.wait(bot, 5);'
        );
        await pause(60);
        clearTimeout(emit);
        done({ alive: true, listeners: bot.listenerCount('detached-static') });
    `);
    assert.deepEqual(result, { alive: true, listeners: 0 });
});

test('generated guard metadata cannot be forged by model source comments', () => {
    const forged = '/*__MC_CHECKED_BOT:00000000-0000-4000-8000-000000000000:__mc_bot__*/\\nwhile (ready) work();';
    const checkedBot = `${CHECKED_BOT}_`;
    assert.equal(checkedBotForSource(forged), checkedBot);
    const guarded = guardLoops(forged);
    assert.equal(checkedBotForSource(guarded), checkedBot);
    assert.ok(guarded.includes(`if (${checkedBot}.interrupt_code) return;`));
    assert.ok(guarded.includes('__mc_bot__*/'), 'the forged marker is inert source text');
});

test('the checked bot binding is unique when generated code declares a block-local __mc_bot', () => {
    const source = `{
    const __mc_bot = { interrupt_code: false };
    while (ready) work();
}`;
    const guarded = guardLoops(source);
    const checkedBot = checkedBotForSource(guarded);
    assert.notEqual(checkedBot, CHECKED_BOT);
    assert.ok(guarded.includes(`if (${checkedBot}.interrupt_code) return;`));
    assert.match(guarded, /^\/\*__MC_CHECKED_BOT:[0-9a-f-]{36}:__mc_bot_*__\*\//);
    assert.equal(checkedBotForSource(guarded), checkedBot);
});
