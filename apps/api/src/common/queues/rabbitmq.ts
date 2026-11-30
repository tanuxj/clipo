import amqp, { type AmqpConnectionManager, type ChannelWrapper } from 'amqp-connection-manager';
import type { QueueStage } from '@clipo/shared-types';
import { getEnv } from '../../config/env';
import { getLogger } from '../logger/logger';
import { assertTopology, JOBS_EXCHANGE, type ChannelLike } from './topology';

let connection: AmqpConnectionManager | undefined;
let publisher: ChannelWrapper | undefined;

export interface PublishOptions {
  /** Stable id used by consumers for duplicate detection. */
  messageId: string;
  headers?: Record<string, string | number | boolean>;
}

/**
 * Opens the connection (auto-reconnecting) and a confirm channel used for
 * publishing. Topology is re-asserted on every reconnect. Resolves once the
 * first channel is ready, or rejects after `timeoutMs`.
 */
export async function connectRabbit(timeoutMs = 10_000): Promise<void> {
  if (connection) return;
  const logger = getLogger().child({ component: 'rabbitmq' });
  const conn = amqp.connect([getEnv().RABBITMQ_URL], { heartbeatIntervalInSeconds: 30 });
  conn.on('connect', () => logger.info('rabbitmq connected'));
  conn.on('disconnect', ({ err }) => logger.warn({ err: err?.message }, 'rabbitmq disconnected'));
  connection = conn;

  publisher = conn.createChannel({
    json: false,
    setup: (channel: ChannelLike) => assertTopology(channel),
  });

  await Promise.race([
    publisher.waitForConnect(),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`RabbitMQ not reachable within ${timeoutMs}ms`)), timeoutMs).unref(),
    ),
  ]).catch(async (err) => {
    await closeRabbit();
    throw err;
  });
}

export function isRabbitConnected(): boolean {
  return Boolean(connection?.isConnected());
}

/**
 * Publishes a persistent message to a stage queue and waits for the broker
 * confirm. Throws if the broker did not accept it.
 */
export async function publishToStage(
  stage: QueueStage,
  payload: unknown,
  options: PublishOptions,
): Promise<void> {
  if (!publisher) throw new Error('RabbitMQ is not connected');
  await publisher.publish(JOBS_EXCHANGE, stage, Buffer.from(JSON.stringify(payload)), {
    persistent: true,
    contentType: 'application/json',
    messageId: options.messageId,
    timestamp: Date.now(),
    headers: options.headers,
  });
}

export async function closeRabbit(): Promise<void> {
  const ch = publisher;
  const conn = connection;
  publisher = undefined;
  connection = undefined;
  try {
    await ch?.close();
  } finally {
    await conn?.close();
  }
}
