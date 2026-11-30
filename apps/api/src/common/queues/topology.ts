import { QUEUE_STAGES, type QueueStage } from '@clipo/shared-types';

/**
 * RabbitMQ topology (spec §15): durable queues, bounded retry with backoff via a
 * TTL "retry" queue, and a dead-letter queue per stage.
 *
 *   clipo.jobs (direct)  --stage-->  clipo.<stage>
 *        ^                                |  nack(requeue=false)
 *        |                                v
 *   clipo.<stage>.retry  <--stage.retry--  clipo.retry (direct)   (TTL then back to clipo.jobs)
 *
 *   clipo.dlx (direct) --stage.dead--> clipo.<stage>.dead         (parked for inspection/replay)
 *
 * Workers decide per message whether to publish to the retry or dead route; the
 * broker never silently drops a message.
 */
export const JOBS_EXCHANGE = 'clipo.jobs';
export const RETRY_EXCHANGE = 'clipo.retry';
export const DEAD_LETTER_EXCHANGE = 'clipo.dlx';

export const RETRY_DELAY_MS = 30_000;

export const queueName = (stage: QueueStage) => `clipo.${stage}`;
export const retryQueueName = (stage: QueueStage) => `clipo.${stage}.retry`;
export const deadQueueName = (stage: QueueStage) => `clipo.${stage}.dead`;

export const retryRoutingKey = (stage: QueueStage) => `${stage}.retry`;
export const deadRoutingKey = (stage: QueueStage) => `${stage}.dead`;

export interface ChannelLike {
  assertExchange(name: string, type: string, options?: Record<string, unknown>): Promise<unknown>;
  assertQueue(name: string, options?: Record<string, unknown>): Promise<unknown>;
  bindQueue(queue: string, exchange: string, routingKey: string): Promise<unknown>;
}

export async function assertTopology(channel: ChannelLike): Promise<void> {
  await channel.assertExchange(JOBS_EXCHANGE, 'direct', { durable: true });
  await channel.assertExchange(RETRY_EXCHANGE, 'direct', { durable: true });
  await channel.assertExchange(DEAD_LETTER_EXCHANGE, 'direct', { durable: true });

  for (const stage of QUEUE_STAGES) {
    await channel.assertQueue(queueName(stage), {
      durable: true,
      arguments: {
        'x-queue-type': 'classic',
        'x-dead-letter-exchange': DEAD_LETTER_EXCHANGE,
        'x-dead-letter-routing-key': deadRoutingKey(stage),
      },
    });
    await channel.bindQueue(queueName(stage), JOBS_EXCHANGE, stage);

    await channel.assertQueue(retryQueueName(stage), {
      durable: true,
      arguments: {
        'x-message-ttl': RETRY_DELAY_MS,
        'x-dead-letter-exchange': JOBS_EXCHANGE,
        'x-dead-letter-routing-key': stage,
      },
    });
    await channel.bindQueue(retryQueueName(stage), RETRY_EXCHANGE, retryRoutingKey(stage));

    await channel.assertQueue(deadQueueName(stage), { durable: true });
    await channel.bindQueue(deadQueueName(stage), DEAD_LETTER_EXCHANGE, deadRoutingKey(stage));
  }
}
