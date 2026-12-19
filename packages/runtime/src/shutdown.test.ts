import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createLogger } from './logger.ts';
import { SHUTDOWN_MESSAGE, bindProcessSignals, createShutdown } from './shutdown.ts';

const logger = createLogger({ service: 'test', level: 'silent', version: 'x' });

describe('createShutdown', () => {
  it('runs hooks in reverse order and exits 0', async () => {
    const order: string[] = [];
    const exit = vi.fn();
    const shutdown = createShutdown({ logger, timeoutMs: 1_000, exit });
    shutdown.register('database', () => {
      order.push('database');
    });
    shutdown.register('http', async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      order.push('http');
    });
    await shutdown.run('test');
    expect(order).toEqual(['http', 'database']);
    expect(exit).toHaveBeenCalledWith(0);
    expect(shutdown.signal.aborted).toBe(true);
  });

  it('keeps running later hooks when one fails and exits 1', async () => {
    const order: string[] = [];
    const exit = vi.fn();
    const shutdown = createShutdown({ logger, timeoutMs: 1_000, exit });
    shutdown.register('first', () => {
      order.push('first');
    });
    shutdown.register('broken', () => {
      throw new Error('boom');
    });
    await shutdown.run('test');
    expect(order).toEqual(['first']);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('exits 1 when hooks exceed the timeout', async () => {
    const exit = vi.fn();
    const shutdown = createShutdown({ logger, timeoutMs: 20, exit });
    shutdown.register('stuck', () => new Promise<void>(() => undefined));
    await shutdown.run('test');
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('runs hooks only once when triggered repeatedly', async () => {
    const hook = vi.fn();
    const exit = vi.fn();
    const shutdown = createShutdown({ logger, timeoutMs: 1_000, exit });
    shutdown.register('once', hook);
    await Promise.all([shutdown.run('a'), shutdown.run('b')]);
    expect(hook).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('propagates a non-zero requested exit code', async () => {
    const exit = vi.fn();
    const shutdown = createShutdown({ logger, timeoutMs: 1_000, exit });
    await shutdown.run('fatal', 1);
    expect(exit).toHaveBeenCalledWith(1);
  });
});

describe('bindProcessSignals', () => {
  function setup() {
    const proc = new EventEmitter();
    const run = vi.fn(() => Promise.resolve());
    const forceExit = vi.fn();
    const shutdown = { register: vi.fn(), run, signal: new AbortController().signal };
    bindProcessSignals(shutdown, logger, proc, forceExit);
    return { proc, run, forceExit };
  }

  it.each(['SIGINT', 'SIGTERM'])('starts shutdown on %s', (signal) => {
    const { proc, run } = setup();
    proc.emit(signal);
    expect(run).toHaveBeenCalledWith(signal, 0);
  });

  it('starts shutdown on the IPC shutdown message and ignores other messages', () => {
    const { proc, run } = setup();
    proc.emit('message', { type: 'something-else' });
    proc.emit('message', 'text');
    expect(run).not.toHaveBeenCalled();
    proc.emit('message', { type: SHUTDOWN_MESSAGE });
    expect(run).toHaveBeenCalledWith('ipc', 0);
  });

  it('forces exit on a second request', () => {
    const { proc, run, forceExit } = setup();
    proc.emit('SIGTERM');
    proc.emit('SIGINT');
    expect(run).toHaveBeenCalledTimes(1);
    expect(forceExit).toHaveBeenCalledWith(1);
  });

  it('shuts down with exit code 1 on uncaught errors', () => {
    const { proc, run } = setup();
    proc.emit('uncaughtException', new Error('boom'));
    expect(run).toHaveBeenCalledWith('uncaughtException', 1);
  });
});
