/**
 * app/api/analytics/admin/timeseries/route.ts
 *
 * Authenticated timeseries endpoint for dashboard graphs (§29, §33).
 */
import { NextRequest, NextResponse } from 'next/server';
import { adminCookieName, verifySessionToken } from '@/lib/analytics/auth';
import { getAnalyticsManager } from '@/lib/analytics/singleton';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const token = request.cookies.get(adminCookieName)?.value;
  const authed = verifySessionToken(token);
  if (!authed) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const searchParams = request.nextUrl.searchParams;
  const deploymentId = searchParams.get('deploymentId') || undefined;
  const rawGranularity = searchParams.get('granularity');
  const granularity: 'hour' | 'day' = rawGranularity === 'hour' ? 'hour' : 'day';
  const rawFrom = searchParams.get('from');
  const rawTo = searchParams.get('to');
  const parsedFrom = rawFrom !== null ? Number(rawFrom) : undefined;
  const parsedTo = rawTo !== null ? Number(rawTo) : undefined;
  const from = parsedFrom !== undefined && Number.isFinite(parsedFrom) ? parsedFrom : undefined;
  const to = parsedTo !== undefined && Number.isFinite(parsedTo) ? parsedTo : undefined;

  const manager = getAnalyticsManager();
  const timeseries = manager.getTimeseries({
    deploymentId,
    granularity,
    from,
    to,
  });

  return NextResponse.json({ timeseries });
}
