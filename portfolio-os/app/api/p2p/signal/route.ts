/**
 * app/api/p2p/signal/route.ts
 *
 * Ephemeral signaling relay for WebRTC SDP offer/answer and ICE candidate exchange.
 *
 * Invariants:
 * 1. Zero chat content passes through or is retained in database: chat messages
 *    travel 100% directly between browsers via RTCDataChannel.
 * 2. Signaling payloads are ephemeral state with a sliding 60-second TTL.
 * 3. Dual-mode peer discovery:
 *    - Mode A (Stateless Serverless / Vercel): Uses Upstash Redis REST for cross-container
 *      shared signaling state.
 *    - Mode B (Persistent Server / Docker / VPS): Uses zero-dependency in-memory Map bus.
 * 4. Heartbeats track host presence (online / away / offline).
 * 5. Optional wakeup notification: can ping a webhook (Telegram/ntfy/Discord) if configured.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import type { SignalEnvelope, ChannelPresence } from '@/lib/p2p/types';
import { getSignalingStore } from '@/lib/p2p/signalingStore';
import { checkRateLimit, getClientKey } from '@/lib/rateLimit';

// Sliding window presence TTL
const HOST_ONLINE_TTL_MS = 75_000; // 75 seconds (accommodates mobile background timer jitter)
const HOST_AWAY_TTL_MS = 240_000; // 4 minutes

const CHANNEL_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const ENDPOINT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const ALLOWED_SIGNAL_TYPES = new Set([
  'offer',
  'answer',
  'ice-candidate',
  'chat-message',
  'visitor-intro',
  'receipt',
  'ping-host',
  'leave',
]);
const MAX_SIGNAL_PAYLOAD_BYTES = 32_768;

function safeEqualStrings(a: string, b: string): boolean {
  const hashA = createHash('sha256').update(a).digest();
  const hashB = createHash('sha256').update(b).digest();
  return timingSafeEqual(hashA, hashB);
}

function isAuthorizedHost(secretKey: unknown): { ok: boolean; status?: number; error?: string } {
  const configuredSecret = process.env.P2P_HOST_SECRET?.trim();
  if (!configuredSecret) {
    if (process.env.NODE_ENV === 'production') {
      return { ok: false, status: 403, error: 'Host secret is not configured.' };
    }
    return { ok: true };
  }
  if (typeof secretKey !== 'string' || !secretKey.trim()) {
    return { ok: false, status: 401, error: 'Unauthorized host request.' };
  }
  if (!safeEqualStrings(secretKey.trim(), configuredSecret)) {
    return { ok: false, status: 401, error: 'Unauthorized host request.' };
  }
  return { ok: true };
}

function tooManyRequests(retryAfterSec: number) {
  return NextResponse.json(
    { error: 'Too many requests. Please try again later.' },
    { status: 429, headers: { 'Retry-After': String(retryAfterSec) } }
  );
}

export async function POST(req: Request) {
  try {
    const clientIp = getClientKey(req.headers);
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const { action, channelId } = body as Record<string, unknown>;

    if (typeof channelId !== 'string' || !CHANNEL_ID_RE.test(channelId)) {
      return NextResponse.json({ error: 'Missing or invalid channelId' }, { status: 400 });
    }

    const store = getSignalingStore();

    // 0. Verify host credentials against P2P_HOST_SECRET and P2P_HOST_EMAIL
    if (action === 'verify-host') {
      const rl = checkRateLimit(`p2p:verify:${clientIp}`, 10, 15 * 60_000);
      if (!rl.ok) return tooManyRequests(rl.retryAfterSec);

      const configuredSecret = process.env.P2P_HOST_SECRET?.trim();
      const configuredEmail = process.env.P2P_HOST_EMAIL?.trim();
      const { email, secretKey } = body as Record<string, unknown>;

      // 1. Verify email against P2P_HOST_EMAIL if set
      if (configuredEmail) {
        if (
          typeof email !== 'string' ||
          !safeEqualStrings(email.trim().toLowerCase(), configuredEmail.toLowerCase())
        ) {
          return NextResponse.json({ error: 'Invalid email address.' }, { status: 401 });
        }
      }

      // 2. Verify secret key against P2P_HOST_SECRET if set
      if (configuredSecret) {
        if (
          typeof secretKey !== 'string' ||
          !safeEqualStrings(secretKey.trim(), configuredSecret)
        ) {
          return NextResponse.json({ error: 'Invalid secret key or passphrase.' }, { status: 401 });
        }
      } else if (process.env.NODE_ENV === 'production') {
        return NextResponse.json({ error: 'Host secret is not configured.' }, { status: 403 });
      }

      return NextResponse.json({ ok: true, protected: !!configuredSecret });
    }

    // 1. Presence check or heartbeat
    if (action === 'host-heartbeat') {
      const rl = checkRateLimit(`p2p:heartbeat:${clientIp}`, 30, 60_000);
      if (!rl.ok) return tooManyRequests(rl.retryAfterSec);

      const auth = isAuthorizedHost((body as Record<string, unknown>).secretKey);
      if (!auth.ok) {
        return NextResponse.json({ error: auth.error }, { status: auth.status ?? 401 });
      }

      await store.recordHostHeartbeat(channelId, Date.now());
      return NextResponse.json({ ok: true, status: 'online', backend: store.backend });
    }

    if (action === 'get-presence') {
      const lastSeen = await store.getHostLastSeen(channelId);
      const now = Date.now();
      const diff = now - lastSeen;

      let status: 'online' | 'away' | 'offline' = 'offline';
      if (lastSeen > 0 && diff < HOST_ONLINE_TTL_MS) {
        status = 'online';
      } else if (lastSeen > 0 && diff < HOST_AWAY_TTL_MS) {
        status = 'away';
      }

      const presence: ChannelPresence = {
        channelId,
        hostOnline: status === 'online',
        lastSeenHost: lastSeen,
        activeVisitors: 0,
      };

      return NextResponse.json({ presence, status, backend: store.backend });
    }

    // 2. Dispatch a signal (offer, answer, ice-candidate, leave)
    if (action === 'send-signal') {
      const rl = checkRateLimit(`p2p:send:${clientIp}`, 120, 60_000);
      if (!rl.ok) return tooManyRequests(rl.retryAfterSec);

      const { from, to, type, payload } = body as Record<string, unknown>;
      if (typeof from !== 'string' || !ENDPOINT_ID_RE.test(from)) {
        return NextResponse.json({ error: 'Invalid signal sender.' }, { status: 400 });
      }
      if (typeof to !== 'string' || !ENDPOINT_ID_RE.test(to)) {
        return NextResponse.json({ error: 'Invalid signal recipient.' }, { status: 400 });
      }
      if (typeof type !== 'string' || !ALLOWED_SIGNAL_TYPES.has(type)) {
        return NextResponse.json({ error: 'Invalid signal type.' }, { status: 400 });
      }
      let serializedPayload = '';
      try {
        serializedPayload = JSON.stringify(payload ?? null);
      } catch {
        return NextResponse.json({ error: 'Invalid signal payload.' }, { status: 400 });
      }
      if (Buffer.byteLength(serializedPayload, 'utf8') > MAX_SIGNAL_PAYLOAD_BYTES) {
        return NextResponse.json({ error: 'Signal payload too large.' }, { status: 413 });
      }

      const normalizedPayload = typeof payload === 'string' ? payload : serializedPayload;
      const signal: SignalEnvelope = {
        id: Math.random().toString(36).slice(2) + Date.now().toString(36),
        channelId,
        from,
        to,
        type: type as SignalEnvelope['type'],
        payload: normalizedPayload,
        timestamp: Date.now(),
      };

      await store.pushSignal(channelId, signal);
      return NextResponse.json({ ok: true, signalId: signal.id, backend: store.backend });
    }

    // 3. Poll for signals addressed to recipient
    if (action === 'poll-signals') {
      const { role, clientId, since, secretKey } = body as Record<string, unknown>;
      if (typeof role !== 'string' || !ENDPOINT_ID_RE.test(role)) {
        return NextResponse.json({ error: 'Invalid role.' }, { status: 400 });
      }
      if (clientId !== undefined && (typeof clientId !== 'string' || !ENDPOINT_ID_RE.test(clientId))) {
        return NextResponse.json({ error: 'Invalid clientId.' }, { status: 400 });
      }

      // Host polling exposes visitor SDP offers/ICE candidates: require host authentication.
      if (role === 'host') {
        const auth = isAuthorizedHost(secretKey);
        if (!auth.ok) {
          return NextResponse.json({ error: auth.error }, { status: auth.status ?? 401 });
        }
      }

      const sinceTs = typeof since === 'number' && Number.isFinite(since) ? since : 0;
      const matched = await store.pollSignals(channelId, role, clientId as string | undefined, sinceTs);
      return NextResponse.json({ signals: matched, serverTime: Date.now(), backend: store.backend });
    }

    // 4. Ping host's phone (Wakeup via webhook if configured)
    if (action === 'ping-host') {
      const rl = checkRateLimit(`p2p:ping:${clientIp}`, 3, 5 * 60_000);
      if (!rl.ok) return tooManyRequests(rl.retryAfterSec);

      const webhookUrl = process.env.P2P_ALERT_WEBHOOK_URL;
      if (webhookUrl) {
        try {
          await fetch(webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(5_000),
            body: JSON.stringify({
              text: `🔔 Portfolio OS: A visitor is waiting for direct P2P chat on your portfolio!`,
              channelId,
              timestamp: new Date().toISOString(),
            }),
          });
          return NextResponse.json({ ok: true, alerted: true });
        } catch (err) {
          console.error('Failed to trigger P2P alert webhook', err);
        }
      }
      return NextResponse.json({ ok: true, alerted: false, note: 'No webhook configured or dispatched' });
    }

    return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
  } catch (err) {
    console.error('[P2P/signal] Internal error:', err);
    return NextResponse.json({ error: 'Internal signaling error' }, { status: 500 });
  }
}
