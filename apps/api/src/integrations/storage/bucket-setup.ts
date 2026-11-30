import {
  CreateBucketCommand,
  HeadBucketCommand,
  PutBucketCorsCommand,
  PutBucketLifecycleConfigurationCommand,
  type S3Client,
} from '@aws-sdk/client-s3';

/** Creates the bucket if it does not exist. Safe to call repeatedly. */
export async function ensureBucket(client: S3Client, bucket: string): Promise<'created' | 'exists'> {
  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }));
    return 'exists';
  } catch {
    // fall through: missing (or inaccessible, in which case Create will report why)
  }
  try {
    await client.send(new CreateBucketCommand({ Bucket: bucket }));
    return 'created';
  } catch (err) {
    const name = (err as { name?: string }).name;
    if (name === 'BucketAlreadyOwnedByYou' || name === 'BucketAlreadyExists') return 'exists';
    throw err;
  }
}

/**
 * Browser uploads go straight to the bucket, so it must allow cross-origin PUTs from
 * the web app, and abandoned multipart uploads should not accumulate storage costs.
 * Buckets stay private; this only grants CORS to listed origins, never public reads.
 */
export async function configureBucket(
  client: S3Client,
  bucket: string,
  allowedOrigins: string[],
): Promise<{ cors: boolean; lifecycle: boolean }> {
  const result = { cors: false, lifecycle: false };
  try {
    await client.send(
      new PutBucketCorsCommand({
        Bucket: bucket,
        CORSConfiguration: {
          CORSRules: [
            {
              AllowedOrigins: allowedOrigins,
              AllowedMethods: ['GET', 'HEAD', 'PUT'],
              AllowedHeaders: ['*'],
              ExposeHeaders: ['ETag'],
              MaxAgeSeconds: 3600,
            },
          ],
        },
      }),
    );
    result.cors = true;
  } catch {
    // Some S3-compatible dev stores don't implement CORS; reported to the caller.
  }
  try {
    await client.send(
      new PutBucketLifecycleConfigurationCommand({
        Bucket: bucket,
        LifecycleConfiguration: {
          Rules: [
            {
              ID: 'abort-incomplete-multipart-uploads',
              Status: 'Enabled',
              Filter: { Prefix: '' },
              AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
            },
          ],
        },
      }),
    );
    result.lifecycle = true;
  } catch {
    // As above.
  }
  return result;
}
