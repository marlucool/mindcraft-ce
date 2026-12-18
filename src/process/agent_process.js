import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { logoutAgent, startAgentWatchdog } from '../mindcraft/mindserver.js';

const init_agent_path = fileURLToPath(new URL('./init_agent.js', import.meta.url));

export const MAX_AGENT_RESTART_ATTEMPTS = 5;
const STABLE_AGENT_RUNTIME_MS = 60_000;
const MAX_AGENT_RESTART_DELAY_MS = 10_000;

export function shouldRestartAgent(code, signal) {
    if (signal === 'SIGINT') return false;
    if (signal) return true;
    return code === 1;
}

// Preserve the current process's memory choice after watchdog termination. Other
// unexpected exits retain the existing recovery policy of loading saved memory.
export function getAgentRestartLoadMemory(watchdogRestartRequested, currentLoadMemory) {
    return watchdogRestartRequested ? Boolean(currentLoadMemory) : true;
}

export function getAgentRestartDelay(attempt) {
    if (!Number.isInteger(attempt) || attempt < 1) {
        throw new RangeError('Restart attempt must be a positive integer.');
    }
    return Math.min(1000 * (2 ** (attempt - 1)), MAX_AGENT_RESTART_DELAY_MS);
}

export class AgentProcess {
    constructor(name, port, process_token) {
        this.name = name;
        this.port = port;
        this.process_token = process_token;
        this.restartAttempts = 0;
        this.restartTimer = null;
        this.stopTimer = null;
        this.stop_grace_ms = 5000;
        this.stopping = false;
        this.pendingRestart = false;
        this.currentLoadMemory = false;
        this.watchdogRestartRequested = false;
    }

    start(load_memory=false, init_message=null, count_id=0) {
        this.currentLoadMemory = Boolean(load_memory);
        this.watchdogRestartRequested = false;
        if (this.restartTimer) {
            clearTimeout(this.restartTimer);
            this.restartTimer = null;
        }

        if (this.stopTimer) {
            clearTimeout(this.stopTimer);
            this.stopTimer = null;
        }
        this.stopping = false;
        this.pendingRestart = false;
        this.count_id = count_id;
        this.running = true;
        const startedAt = Date.now();

        let args = [init_agent_path, this.name];
        args.push('-n', this.name);
        args.push('-c', count_id);
        if (load_memory)
            args.push('-l', load_memory);
        if (init_message)
            args.push('-m', init_message);
        args.push('-p', this.port);

        const agentEnv = { ...process.env, MINDCRAFT_AGENT_TOKEN: this.process_token };
        delete agentEnv.MINDCRAFT_CONTROL_TOKEN;
        const agentProcess = spawn(process.execPath, args, {
            stdio: 'inherit',
            stderr: 'inherit',
            env: agentEnv,
        });

        agentProcess.on('exit', (code, signal) => {
            console.log(`Agent process exited with code ${code} and signal ${signal}`);
            if (this.stopTimer) {
                clearTimeout(this.stopTimer);
                this.stopTimer = null;
            }
            this.running = false;
            if (this.process === agentProcess) this.process = null;
            logoutAgent(this.name);

            // An explicit restart waits for the old child to exit, then starts exactly once.
            if (this.pendingRestart) {
                this.pendingRestart = false;
                this.watchdogRestartRequested = false;
                this.start(true, 'Agent process restarted.', count_id);
                return;
            }

            // Exit codes >1 retain their existing meaning unless an operator intentionally stopped it.
            if (code > 1 && !this.stopping) {
                console.log('Ending task');
                process.exit(code);
                return;
            }

            if (!this.restartsAfter(code, signal)) return;

            // A process that was stable for a minute starts a fresh retry budget.
            if (Date.now() - startedAt >= STABLE_AGENT_RUNTIME_MS) {
                this.restartAttempts = 0;
            }

            this.restartAttempts += 1;
            if (this.restartAttempts > MAX_AGENT_RESTART_ATTEMPTS) {
                console.error(
                    `Agent ${this.name} exceeded ${MAX_AGENT_RESTART_ATTEMPTS} consecutive restart attempts; `
                    + 'leaving it stopped for operator inspection.'
                );
                return;
            }

            const restartLoadMemory = getAgentRestartLoadMemory(
                this.watchdogRestartRequested,
                this.currentLoadMemory
            );
            this.watchdogRestartRequested = false;
            const delay = getAgentRestartDelay(this.restartAttempts);
            console.warn(
                `Agent ${this.name} exited unexpectedly; restart ${this.restartAttempts}/`
                + `${MAX_AGENT_RESTART_ATTEMPTS} in ${delay}ms.`
            );
            this.restartTimer = setTimeout(() => {
                this.restartTimer = null;
                this.start(restartLoadMemory, 'Agent process restarted.', count_id);
            }, delay);
        });

        agentProcess.on('error', (err) => {
            console.error('Agent process error:', err);
        });

        this.process = agentProcess;
        startAgentWatchdog(this.name);
    }

    restartsAfter(code, signal) {
        return !this.stopping && shouldRestartAgent(code, signal);
    }

    stop(preservePendingRestart = false) {
        if (this.restartTimer) {
            clearTimeout(this.restartTimer);
            this.restartTimer = null;
        }
        if (!preservePendingRestart) {
            this.stopping = true;
            this.pendingRestart = false;
        }
        if (!this.running || !this.process) return;

        const child = this.process;
        child.kill('SIGINT');
        if (this.stopTimer) clearTimeout(this.stopTimer);
        const configuredGrace = Number(this.stop_grace_ms);
        const graceMs = Number.isFinite(configuredGrace) && configuredGrace >= 0 ? configuredGrace : 5000;
        this.stopTimer = setTimeout(() => {
            if (this.process !== child || child.exitCode != null || child.signalCode != null) return;
            console.warn(`Agent ${this.name} did not stop within ${graceMs}ms; sending SIGKILL.`);
            child.kill('SIGKILL');
        }, graceMs);
    }

    forceRestart() {
        if (this.restartTimer) {
            clearTimeout(this.restartTimer);
            this.restartTimer = null;
        }
        this.restartAttempts = 0;
        if (this.pendingRestart) return;

        const child = this.process;
        if (this.running && child && child.exitCode == null && child.signalCode == null) {
            console.log(`Agent process for ${this.name} is still running. Waiting for it to stop before restarting.`);
            this.pendingRestart = true;
            this.stopping = true;
            this.stop(true);
        } else {
            this.start(true, 'Agent process restarted.', this.count_id);
        }
    }
}
