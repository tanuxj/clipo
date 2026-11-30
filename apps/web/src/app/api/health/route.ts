// Liveness probe for the web container (used by Docker/Nginx health checks).
export const dynamic = 'force-dynamic';

export function GET() {
  return Response.json({ status: 'ok' });
}
