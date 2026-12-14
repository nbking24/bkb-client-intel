// @ts-nocheck
/**
 * POST /api/marketing/photo-engine/build  { jobId }
 *
 * Runs one call's worth of a monitored job's first build (copy every labeled
 * photo, video, rendering and plan to Mike's FTP, then write the full profile).
 * The Hub page calls this right after "Add a job" and again until it returns
 * finished: true. The first-build cron finishes it if the page is closed.
 * No email goes to Mike.
 *
 * Owner/admin only.
 *
 * Style note: no em or en dashes in this file.
 */
import { NextRequest, NextResponse } from 'next/server';
import { validateAgentOrUser } from '@/app/api/lib/auth';
import { isConfigured } from '@/app/api/lib/ftp';
import { runFirstBuildTick, resetFirstBuild, getFirstBuild } from '@/app/api/lib/marketing/first-build';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

export async function POST(req: NextRequest) {
  const auth = validateAgentOrUser(req);
  if (!auth.valid) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!['owner', 'admin'].includes(auth.role || '')) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  if (!isConfigured()) return NextResponse.json({ error: 'FTP is not configured' }, { status: 500 });

  let body: any = {};
  try { body = await req.json(); } catch {}
  const jobId = typeof body?.jobId === 'string' ? body.jobId.trim() : '';
  if (!jobId) return NextResponse.json({ error: 'jobId required' }, { status: 400 });

  // A build that failed three times can be started again from the page.
  if (body?.retry === true) {
    const st = await getFirstBuild(jobId);
    if (st && !st.finished) await resetFirstBuild(jobId);
  }

  try {
    const r = await runFirstBuildTick(jobId, { deadlineMs: 240000, by: auth.userId || auth.role || null });
    return NextResponse.json(r);
  } catch (err: any) {
    return NextResponse.json({ jobId, finished: false, error: err?.message || 'Build failed' }, { status: 500 });
  }
}
