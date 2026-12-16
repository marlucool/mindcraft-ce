const STOPPED = 0
const ACTIVE = 1
const PAUSED = 2
import { AsyncLocalStorage } from 'node:async_hooks';
const selfPromptTurn = new AsyncLocalStorage();

export class SelfPrompter {
    constructor(agent) {
        this.agent = agent;
        this.state = STOPPED;
        this.loop_active = false;
        this.interrupt = false;
        this.prompt = '';
        this.idle_time = 0;
        this.cooldown = 2000;
        this.operationGeneration = 0;
        this.loopGeneration = 0;
        this.pendingStopGeneration = null;
        // A cancellable cooldown lets stop/pause/replacement wake the loop without
        // waiting for a potentially long idle delay to expire.
        this.cooldownWait = null;
    }

    start(prompt) {
        console.log('Self-prompting started.');
        if (!prompt) {
            if (!this.prompt)
                return 'No prompt specified. Ignoring request.';
            prompt = this.prompt;
        }
        this.operationGeneration++;
        this.cancelCooldown();
        this.pendingStopGeneration = null;
        this.idle_time = 0;
        this.interrupt = false;
        this.state = ACTIVE;
        this.prompt = prompt;
        this.startLoop();
    }

    isActive() {
        return this.state === ACTIVE;
    }

    isStopped() {
        return this.state === STOPPED;
    }

    isPaused() {
        return this.state === PAUSED;
    }

    async handleLoad(prompt, state) {
        if (state == undefined)
            state = STOPPED;
        this.state = state;
        this.prompt = prompt;
        if (state !== STOPPED && !prompt)
            throw new Error('No prompt loaded when self-prompting is active');
        if (state === ACTIVE) {
            await this.start(prompt);
        }
    }

    setPromptPaused(prompt) {
        this.prompt = prompt;
        this.idle_time = 0;
        this.state = PAUSED;
    }

    async startLoop() {
        if (this.loop_active) {
            console.warn('Self-prompt loop is already active. Ignoring request.');
            return;
        }
        console.log('starting self-prompt loop');
        this.loop_active = true;
        const loopGeneration = ++this.loopGeneration;
        const operationGeneration = this.operationGeneration;
        let no_command_count = 0;
        const MAX_NO_COMMAND = 3;
        try {
            while (!this.interrupt && this.operationGeneration === operationGeneration) {
                const msg = `You are self-prompting with the goal: '${this.prompt}'. Your next response MUST contain a command with this syntax: !commandName. Respond:`;
                const used_command = await selfPromptTurn.run(this, () =>
                    this.agent.handleMessage('system', msg, -1,
                        () => this.operationGeneration === operationGeneration && !this.interrupt));
                if (this.operationGeneration !== operationGeneration || this.interrupt) break;
                if (!used_command) {
                    no_command_count++;
                    if (no_command_count >= MAX_NO_COMMAND) {
                        const out = `Agent did not use command in the last ${MAX_NO_COMMAND} auto-prompts. Stopping auto-prompting.`;
                        await this.agent.openChat(out);
                        console.warn(out);
                        if (this.operationGeneration === operationGeneration && this.state === ACTIVE) this.state = STOPPED;
                        break;
                    }
                } else {
                    no_command_count = 0;
                    await this.waitForCooldown();
                }
            }
        } catch (error) {
            console.error('Self-prompt loop failed; stopping self-prompting:', error?.stack || error);
            if (this.operationGeneration === operationGeneration && this.state === ACTIVE) this.state = STOPPED;
        } finally {
            console.log('self prompt loop stopped');
            this.loop_active = false;
            this.interrupt = false;
            if (this.pendingStopGeneration === this.operationGeneration && this.state === STOPPED) {
                this.pendingStopGeneration = null;
            }
            // Restart only when a newer goal superseded this loop while it was
            // unwinding. A stop/pause on the same generation must not restart.
            if (this.state === ACTIVE && this.operationGeneration !== operationGeneration) {
                this.startLoop();
            }
        }
    }

    waitForCooldown() {
        return new Promise(resolve => {
            const timer = setTimeout(() => {
                if (this.cooldownWait?.timer === timer) this.cooldownWait = null;
                resolve();
            }, this.cooldown);
            this.cooldownWait = { timer, resolve };
        });
    }

    cancelCooldown() {
        const pending = this.cooldownWait;
        if (!pending) return;
        this.cooldownWait = null;
        clearTimeout(pending.timer);
        pending.resolve();
    }

    update(delta) {
        // automatically restarts loop
        if (this.state === ACTIVE && !this.loop_active && !this.interrupt &&
            this.pendingStopGeneration !== this.operationGeneration) {
            if (this.agent.isIdle())
                this.idle_time += delta;
            else
                this.idle_time = 0;

            if (this.idle_time >= this.cooldown) {
                console.log('Restarting self-prompting...');
                this.startLoop();
                this.idle_time = 0;
            }
        }
        else {
            this.idle_time = 0;
        }
    }

    async stopLoop() {
        // A caller may already have raised the interrupt flag. Still wait for the
        // active turn to unwind before allowing the caller to change the state.
        if (!this.interrupt)
            console.log('stopping self-prompt loop');
        const generation = this.operationGeneration;
        const loopGeneration = this.loopGeneration;
        this.interrupt = true;
        this.cancelCooldown();
        // A command executed by the active self-prompt turn must request the stop,
        // not wait for the loop that is currently awaiting that same command.
        if (selfPromptTurn.getStore() === this) return;
        // AgentSystem can itself be awaiting an action which called stopLoop. Do not
        // wait on a self-prompt turn queued behind that same AgentSystem operation.
        // When no loop owns cleanup, however, clear the interrupt here.
        if (this.agent.agentSystem?.processing === true) {
            if (!this.loop_active && generation === this.operationGeneration) this.interrupt = false;
            return;
        }
        while (this.loop_active && this.loopGeneration === loopGeneration) {
            await new Promise(resolve => setTimeout(resolve, 25));
        }
        if (generation === this.operationGeneration) this.interrupt = false;
    }

    async stop(stop_action=true) {
        // Commit STOPPED before awaiting the current model turn. Otherwise update()
        // can restart the loop in the gap between loop teardown and this state write.
        const generation = ++this.operationGeneration;
        const deferredToAgentSystem = this.agent.agentSystem?.processing === true &&
            selfPromptTurn.getStore() !== this && this.loop_active;
        this.pendingStopGeneration = generation;
        this.state = STOPPED;
        this.interrupt = true;
        this.cancelCooldown();
        try {
            if (stop_action) await this.agent.actions.stop();
            // A newer explicit goal may start while actions.stop() is unwinding.
            // The older stop must not call stopLoop() against that replacement loop.
            if (generation === this.operationGeneration) await this.stopLoop();
        } finally {
            if (generation === this.operationGeneration) {
                this.state = STOPPED;
                if (!deferredToAgentSystem) {
                    this.interrupt = false;
                    this.pendingStopGeneration = null;
                }
            }
        }
    }

    async pause() {
        const generation = this.operationGeneration;
        const ownsSelfPromptTurn = selfPromptTurn.getStore() === this;
        const deferredToAgentSystem = this.agent.agentSystem?.processing === true && !ownsSelfPromptTurn && this.loop_active;
        // Publish PAUSED before waiting for the active turn. Conversation-end
        // handlers must see it even when they run while the pause is in flight.
        this.state = PAUSED;
        this.interrupt = true;
        this.cancelCooldown();
        await this.agent.actions.stop();
        await this.stopLoop();
        if (generation === this.operationGeneration && this.state === PAUSED &&
            !ownsSelfPromptTurn && !deferredToAgentSystem) {
            this.interrupt = false;
        }
    }

    shouldInterrupt(is_self_prompt) { // to be called from handleMessage
        return is_self_prompt && this.interrupt;
    }

    handleUserPromptedCmd(is_self_prompt, is_action) {
        // if a user messages and the bot responds with an action, stop the self-prompt loop
        if (!is_self_prompt && is_action) {
            this.stopLoop();
            // this stops it from responding from the handlemessage loop and the self-prompt loop at the same time
        }
    }
}