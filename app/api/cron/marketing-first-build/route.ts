// @ts-nocheck
/**
 * GET /api/cron/marketing-first-build
 *
 * Every 15 minutes: carries on the first build of any monitored job that has
 * no profile yet (see app/api/lib/marketing/first-build.ts), so a job added on
 * the Hub is filled in within the hour even if the page was closed. Does
 * nothing when every monitored job is built. No email goes to Mike.
 *
 * Auth: Bearer CRON_SECRET only.
 *
 * Style note: no em or en dashes in this file.
 */
import { NextRequest, NextResponse } from 'next/server';
import { isConfigured } from '@/app/api/lib/ftp';
import { jobsNeedingFirstBuild, runFirstBuildTick } from '@/app/api/lib/marketing/first-build';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!isConfigured()) return NextResponse.json({ error: 'FTP is not configured' });
  const started = Date.now();
  const results = [];
  try {
    const ids = await jobsNeedingFirstBuild();
    for (const id of ids) {
      const left = 250000 - (Date.now() - started);
      if (left < 90000) break;
      const r = await runFirstBuildTick(id, { deadlineMs: left, by: 'cron' });
      results.push({ jobId: id, stage: r.stage, finished: r.finished, counts: r.counts || null, error: r.error || null });
      if (!r.finished && r.stage !== 'busy') break; // out of time on this job; next call continues it
    }
    return NextResponse.json({ checked: ids.length, results });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || 'First build failed', results });
  }
}
