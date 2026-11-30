import { QUEUE_STAGES, canTransition } from '@clipo/shared-types';
import { assertTopology, deadQueueName, queueName, retryQueueName } from '../topology';

describe('rabbitmq topology', () => {
  it('declares a durable main, retry and dead-letter queue for every stage', async () => {
    const queues: Record<string, Record<string, unknown>> = {};
    const bindings: string[] = [];
    await assertTopology({
      assertExchange: async () => undefined,
      assertQueue: async (name, options) => {
        queues[name] = options ?? {};
      },
      bindQueue: async (queue, exchange, key) => {
        bindings.push(`${exchange}:${key}->${queue}`);
      },
    });

    for (const stage of QUEUE_STAGES) {
      expect(queues[queueName(stage)]).toMatchObject({ durable: true });
      expect(queues[retryQueueName(stage)]).toMatchObject({ durable: true });
      expect(queues[deadQueueName(stage)]).toMatchObject({ durable: true });
      const main = queues[queueName(stage)]!['arguments'] as Record<string, string>;
      expect(main['x-dead-letter-exchange']).toBe('clipo.dlx');
      expect(bindings).toContain(`clipo.jobs:${stage}->${queueName(stage)}`);
    }
  });
});

describe('job state machine', () => {
  it('allows the spec transitions', () => {
    expect(canTransition('PENDING', 'QUEUED')).toBe(true);
    expect(canTransition('PROCESSING', 'RETRYING')).toBe(true);
    expect(canTransition('RETRYING', 'QUEUED')).toBe(true);
    expect(canTransition('QUEUED', 'CANCELLED')).toBe(true);
  });

  it('rejects illegal and terminal transitions', () => {
    expect(canTransition('COMPLETED', 'PROCESSING')).toBe(false);
    expect(canTransition('PENDING', 'COMPLETED')).toBe(false);
    expect(canTransition('FAILED', 'QUEUED')).toBe(false);
  });
});
