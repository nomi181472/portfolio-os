/**
 * app/api/analytics/heartbeat/route.ts
 *
 * Lightweight presence ping (§28). Keeps online visitor counts and active
 * sections accurate. Never throws; returns 204 No Content.
 */
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { normalizeEvent } from '@/lib/analytics/events';
import { getAnalyticsManager } from '@/lib/analytics/singleton';
import { deploymentId } from '@/lib/analytics/deployment';
import { UUID_RE } from '@/lib/analytics/shared';

const HeartbeatSchema = z.object({
  v: z.string().regex(UUID_RE),
  s: z.string().regex(UUID_RE),
  sec: z.string().max(80).optional(),
  p: z.string().max(240).optional(),
  d: z.string().max(64).optional(),
});

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  try {
    const raw = await request.json().catch(() => null);
    const parsed = HeartbeatSchema.safeParse(raw);
    if (parsed.success) {
      const data = parsed.data;
      const manager = getAnalyticsManager();
      const currentDep = deploymentId();
      manager.track(
        normalizeEvent(
          {
            v: data.v,
            s: data.s,
            d: currentDep,
            t: 'heartbeat',
            ts: Date.now(),
            p: data.p ?? '/',
            sec: data.sec,
          },
          {
            deploymentId: currentDep,
            country: 'XX',
            browser: 'other',
            os: 'other',
            device: 'desktop',
          }
        )
      );
    }
  } catch {
    /* non-blocking */
  }
  return new NextResponse(null, { status: 204 });
}
