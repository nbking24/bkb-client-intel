// @ts-nocheck
/**
 * GET /api/marketing/photo-engine/jobs
 *
 * Returns ALL active JobTread jobs, each merged with:
 *   - folderName (the per-job folder used on the designer's FTP server),
 *   - included (whether the user has manually selected the job for the engine,
 *     read from marketing_photo_selected_jobs; a job with no row or included
 *     false is false),
 *   - lastRun fields from the newest marketing_photo_runs row for that job,
 *   - totals: everything sent to Mike's FTP for the job so far (photos,
 *     renderings, plans, videos), counted from the asset ledger,
 *   - profile: whether the Marketing Project Profile exists and when it was
 *     last updated,
 *   - firstBuild: progress of the first build after a job is added.
 * Also returns the current live/draft mode read from the single settings row.
 *
 * Shape: { jobs: [...], liveMode: boolean }
 *
 * Included jobs sort first, then by job name.
 *
 * Owner/admin only.
 *
 * Style note: no em dashes in this file.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getSupabase } from '@/app/api/lib/supabase';
import { validateAuth } from '@/app/api/lib/auth';
import { getAllJobs, folderNameForJob } from '@/app/api/lib/jobtread';
import { getFirstBuild } from '@/app/api/lib/marketing/first-build';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const auth = validateAuth(req.headers.get('authorization'));
  if (!auth.valid) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!['owner', 'admin'].includes(auth.role || '')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const supabase = getSupabase();

  // All active jobs from JobTread. Never let a JobTread hiccup crash the route
  // with an empty body, or the client cannot parse the response.
  let jobs: any[] = [];
  try {
    jobs = await getAllJobs();
  } catch (err: any) {
    return NextResponse.json(
      { jobs: [], liveMode: false, error: 'Could not load jobs from JobTread: ' + (err?.message || 'unknown error') },
      { status: 200 }
    );
  }

  // Live mode from the single settings row.
  const { data: settings } = await supabase
    .from('marketing_photo_settings')
    .select('live_mode')
    .eq('id', 1)
    .maybeSingle();
  const liveMode = settings?.live_mode === true;

  // Which jobs the user has manually included.
  const includedByJob: Record<string, boolean> = {};
  const { data: selections } = await supabase
    .from('marketing_photo_selected_jobs')
    .select('job_id, included');
  for (const sel of selections || []) {
    includedByJob[sel.job_id] = sel.included === true;
  }

  // Latest run per job. Pull recent runs and keep the newest per job_id.
  const jobIds = jobs.map((j: any) => j.id).filter(Boolean);
  const latestByJob: Record<string, any> = {};
  if (jobIds.length > 0) {
    const { data: runs } = await supabase
      .from('marketing_photo_runs')
      .select('job_id, status, photos_added, videos_added, profile_updated, email_status, change_summary, completed_at, created_at')
      .in('job_id', jobIds)
      .not('trigger', 'in', '(ftp-reorg,profile-preview,profile-publish)') // one time FTP reorg log rows are not photo runs
      .order('created_at', { ascending: false });
    for (const run of runs || []) {
      if (!latestByJob[run.job_id]) latestByJob[run.job_id] = run;
    }
  }

  // Totals and profile for the monitored jobs. The card used to show only the
  // newest run's adds, so a quiet week read as "0 photos, profile not built".
  const monitoredIds = Object.keys(includedByJob).filter((id) => includedByJob[id]);
  const totalsByJob: Record<string, any> = {};
  const profileByJob: Record<string, any> = {};
  const buildByJob: Record<string, any> = {};
  if (monitoredIds.length > 0) {
    for (let from = 0; ; from += 1000) {
      const { data: assets } = await supabase
        .from('marketing_photo_assets')
        .select('job_id, kind')
        .in('job_id', monitoredIds)
        .eq('excluded', false)
        .order('id', { ascending: true })
        .range(from, from + 999);
      for (const a of assets || []) {
        const t = (totalsByJob[a.job_id] ||= { photos: 0, renderings: 0, plans: 0, videos: 0 });
        if (a.kind === 'video' || a.kind === 'design-video') t.videos++;
        else if (a.kind === 'rendering') t.renderings++;
        else if (a.kind === 'plan') t.plans++;
        else if (['before', 'progress', 'finished', 'professional'].includes(a.kind)) t.photos++;
      }
      if (!assets || assets.length < 1000) break;
    }
    const { data: docs } = await supabase
      .from('marketing_photo_doc_state')
      .select('job_id, updated_at, doc_version')
      .in('job_id', monitoredIds);
    for (const d of docs || []) profileByJob[d.job_id] = { built: true, updatedAt: d.updated_at, version: d.doc_version };
    await Promise.all(
      monitoredIds
        .filter((id) => !profileByJob[id])
        .map(async (id) => { buildByJob[id] = await getFirstBuild(id); })
    );
  }

  const merged = jobs.map((j: any) => {
    const last = latestByJob[j.id] || null;
    const fb = buildByJob[j.id];
    return {
      id: j.id,
      name: j.name,
      number: j.number,
      folderName: folderNameForJob(j.name || ''),
      active: !j.closedOn,
      included: includedByJob[j.id] === true,
      totals: totalsByJob[j.id] || { photos: 0, renderings: 0, plans: 0, videos: 0 },
      profile: profileByJob[j.id] || { built: false, updatedAt: null, version: null },
      firstBuild: fb
        ? { finished: !!fb.finished, copy: fb.copy, profile: fb.profile, counts: fb.counts, error: fb.error || null, failures: fb.failures || 0, skipped: fb.skipped || null, startedAt: fb.startedAt }
        : null,
      lastRun: last
        ? {
            status: last.status,
            photosAdded: last.photos_added,
            videosAdded: last.videos_added,
            profileUpdated: last.profile_updated,
            emailStatus: last.email_status,
            changeSummary: last.change_summary,
            completedAt: last.completed_at,
            createdAt: last.created_at,
          }
        : null,
    };
  });

  // Included jobs first, then by job name (case-insensitive).
  // Included first, then active jobs before completed jobs, then alphabetical.
  merged.sort((a: any, b: any) => {
    if (a.included !== b.included) return a.included ? -1 : 1;
    if (a.active !== b.active) return a.active ? -1 : 1;
    return (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' });
  });

  return NextResponse.json({ jobs: merged, liveMode });
}
