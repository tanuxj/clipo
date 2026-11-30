// Deterministic environment for unit tests. Never points at real services.
Object.assign(process.env, {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  DATABASE_URL: 'postgres://clipo:clipo@localhost:5432/clipo_test',
  REDIS_URL: 'redis://localhost:6379',
  RABBITMQ_URL: 'amqp://clipo:clipo@localhost:5672',
  APP_URL: 'http://localhost:3000',
  CORS_ORIGINS: 'http://localhost:3000',
});
