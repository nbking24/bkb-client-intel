// @ts-nocheck
/**
 * First build for a job just added to "Jobs being monitored".
 *
 * Before this, adding a job only flagged it, and nothing happened until the
 * next Friday run. A job added on a Monday sat for days showing "Profile not
 * built yet" and no photos or videos. Now the first build starts right away:
 *
 *   1. Copy step, live: every labeled photo, video, rendering and plan on the
 *      job in JobTread goes to the job's folder on Mike's FTP.
 *   2. Profile writer, publish: the full Marketing Project Profile is written
 *      and put in the folder.
 *   3. The job's flag is cleared and its baseline moves to when the build
 *      started, exactly as the Friday run does, so the next Friday run only
 *      picks up what is newer.
 *
 * A build with many files takes several calls. Each call does what fits in its
 * time limit and saves its place (files already sent are in the ledger, so
 * they are never sent twice). The Hub page calls again right after "Add a
 * job", and the first-build cron carries on every 15 minutes, so a build
 * always finishes even if the page is closed.
 *
 * Only in live mode. No email goes to Mike from a first build; the files and
 * the profile simply appear in the job's folder.
 *
 * Style note: no em or en dashes in this file.
 */
import { getSupabase } from '@/app/api/lib/supabase';
import { runCopyStep } from '@/app/api/lib/marketing/copy-step';
import { runProfile } from '@/app/api/lib/marketing/profile/run';
import { isLive, getRun, getManualRun } from '@/app/api/lib/marketing/weekly';

const stateKey = (jobId: string) => 'marketing-first-build:' + jobId;
/** A call holds the job for this long, so the page and the cron never work it at the same time. */
const LEASE_MS = 6 * 60 * 1000;

async function cacheGet(key: string) {
  const { data } = await getSupabase().from('agent_cache').select('data').eq('key', key).maybeSingle();
  return data?.data || null;
}
async function cacheSet(key: string, data: any) {
  await getSupabase().from('agent_cache').upsert({ key, data, updated_at: new Date().toISOString() }, { onConflict: 'key' });
}

/** The saved state of a job's first build, for the Hub card. */
export async function getFirstBuild(jobId: string) {
  return cacheGet(stateKey(jobId));
}

/**
 * Monitored jobs that have never been built: no stored profile yet. These are
 * the jobs the first-build cron works on, oldest first.
 */
export async function jobsNeedingFirstBuild(): Promise<string[]> {
  const supabase = getSupabase();
  const { data: sel } = await supabase
    .from('marketing_photo_selected_jobs')
    .select('job_id, updated_at')
    .eq('included', true)
    .order('updated_at', { ascending: true });
  const ids = (sel || []).map((s: any) => s.job_id);
  if (!ids.length) return [];
  const { data: built } = await supabase.from('marketing_photo_doc_state').select('job_id').in('job_id', ids);
  const done = new Set((built || []).map((b: any) => b.job_id));
  const out = [];
  for (const id of ids) {
    if (done.has(id)) continue;
    const st = await cacheGet(stateKey(id));
    if (st?.finished && !st?.error) continue; // built, profile row may simply have been skipped
    if (st?.failures >= 3) continue; // give up after three failed calls; the card shows the error
    out.push(id);
  }
  return out;
}

/** True while a live Friday run or Run now is working, so a build waits for it. */
async function weeklyBusy(): Promise<boolean> {
  const friday = await getRun();
  if (friday && friday.mode === 'live' && !friday.emailed) return true;
  const manual = await getManualRun();
  if (manual && manual.mode === 'live' && !manual.emailed) return true;
  return false;
}

/**
 * Do one call's worth of a job's first build. Safe to call again and again
 * until it returns finished: true.
 */
export async function runFirstBuildTick(jobId: string, opts: { deadlineMs?: number; by?: string } = {}) {
  const started = Date.now();
  const deadline = opts.deadlineMs || 240000;
  const timeLeft = () => deadline - (Date.now() - started);
  const supabase = getSupabase();
  const key = stateKey(jobId);

  if (!(await isLive())) {
    return { jobId, finished: false, stage: 'not-live', message: 'Live mode is off, so nothing can be sent to the FTP yet.' };
  }
  if (await weeklyBusy()) {
    return { jobId, finished: false, stage: 'waiting', message: 'A Friday run or Run now is working right now; the build starts once it finishes.' };
  }

  const { data: sel } = await supabase
    .from('marketing_photo_selected_jobs')
    .select('job_id, job_name, included')
    .eq('job_id', jobId)
    .maybeSingle();
  if (!sel?.included) return { jobId, finished: false, stage: 'not-monitored', message: 'That job is not being monitored.' };

  let st = (await cacheGet(key)) || null;
  if (st?.finished) return { jobId, ...st };
  if (st?.leaseUntil && Date.parse(st.leaseUntil) > Date.now()) {
    return { jobId, ...st, stage: 'busy', message: 'The build is already running; it carries on by itself.' };
  }
  if (!st) {
    st = {
      jobId,
      name: sel.job_name,
      startedAt: new Date().toISOString(),
      by: opts.by || null,
      copy: 'pending',
      profile: 'pending',
      counts: { photos: 0, videos: 0, renderings: 0, plans: 0 },
      calls: 0,
      failures: 0,
      finished: false,
    };
  }
  st.calls = (st.calls || 0) + 1;
  st.leaseUntil = new Date(Date.now() + LEASE_MS).toISOString();
  st.error = null;
  await cacheSet(key, st);

  try {
    // 1. Copy step, live.
    if (st.copy !== 'done') {
      const r = await runCopyStep({ jobId, dryRun: false, deadlineMs: Math.max(30000, timeLeft() - 60000) });
      if (r.skipped) {
        st.copy = 'done';
        st.profile = 'done';
        st.skipped = r.skipped;
        st.finished = true;
      } else {
        for (const s of r.sent || []) {
          if (s.kind === 'video' || s.kind === 'design-video') st.counts.videos++;
          else if (s.kind === 'rendering') st.counts.renderings++;
          else if (s.kind === 'plan') st.counts.plans++;
          else st.counts.photos++;
        }
        st.waiting = (r.wait || []).length;
        st.earliestWaiting = r.earliestWaiting || st.earliestWaiting || null;
        st.folder = r.folderName || r.folder?.target || r.folder?.current || st.folder || null;
        st.failedFiles = (st.failedFiles || 0) + (r.failed || []).length;
        if (r.done) st.copy = 'done';
      }
      await cacheSet(key, st);
    }

    // 2. Profile, published to the FTP. Needs most of a call ahead of it.
    if (st.copy === 'done' && st.profile !== 'done' && timeLeft() > 120000) {
      const p = await runProfile({ jobId, mode: 'publish', emailPreview: false });
      st.profile = 'done';
      st.profilePublished = p?.published === true;
      st.profileNote = p?.reason || (p?.notes || [])[0] || null;
      await cacheSet(key, st);
    }

    // 3. Clear the flag and move the baseline, as the Friday run does.
    if (st.copy === 'done' && st.profile === 'done' && !st.finished) {
      const floor = st.earliestWaiting && st.earliestWaiting < st.startedAt
        ? new Date(Date.parse(st.earliestWaiting) - 1000).toISOString()
        : st.startedAt;
      await supabase
        .from('marketing_photo_selected_jobs')
        .update({ needs_processing: false, scan_mode: 'delta', last_processed_at: floor, updated_at: new Date().toISOString() })
        .eq('job_id', jobId);
      await supabase.from('marketing_photo_runs').insert({
        job_id: jobId,
        job_name: st.name,
        folder_name: st.folder,
        trigger: 'first-build',
        status: 'complete',
        photos_added: st.counts.photos,
        videos_added: st.counts.videos,
        profile_updated: !!st.profilePublished,
        change_summary: 'First build after the job was added to monitoring.',
        email_status: 'skipped',
        completed_at: new Date().toISOString(),
      });
      st.finished = true;
      st.finishedAt = new Date().toISOString();
    }
  } catch (err: any) {
    st.failures = (st.failures || 0) + 1;
    st.error = String(err?.message || err).slice(0, 500);
    console.error('[first-build]', jobId, st.error);
  }

  st.leaseUntil = null;
  await cacheSet(key, st);
  return { jobId, ...st, stage: st.finished ? 'done' : st.copy !== 'done' ? 'copying' : 'profile' };
}

/** Forget a finished or failed build so it can run again (used when a job is added back). */
export async function resetFirstBuild(jobId: string) {
  await getSupabase().from('agent_cache').delete().eq('key', stateKey(jobId));
}
