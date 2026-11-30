/* CLI: `pnpm storage:setup` - creates the bucket (if missing) and applies CORS + multipart cleanup rules. */
import { getEnv } from '../../config/env';
import { configureBucket, ensureBucket } from './bucket-setup';
import { createS3Client } from './s3.storage';

async function main(): Promise<void> {
  const env = getEnv();
  const client = createS3Client(env);
  const state = await ensureBucket(client, env.R2_BUCKET);
  console.log(`Bucket "${env.R2_BUCKET}": ${state}`);

  const applied = await configureBucket(client, env.R2_BUCKET, env.CORS_ORIGINS);
  console.log(`CORS for [${env.CORS_ORIGINS.join(', ')}]: ${applied.cors ? 'applied' : 'NOT applied (set it in the provider dashboard)'}`);
  console.log(`Abort incomplete multipart after 1 day: ${applied.lifecycle ? 'applied' : 'NOT applied (set it in the provider dashboard)'}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
