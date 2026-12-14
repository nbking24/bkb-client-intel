// @ts-nocheck
/**
 * Marketing pipeline, Step 5: the Friday run, and Run now.
 *
 * For every job that is included and flagged (marketing_photo_selected_jobs
 * included = true, needs_processing = true): run the copy step, then the
 * profile writer, then send ONE short email to Mike: each updated job with
 * bullets of what was added and the count.
 * Every run first checks the monitored jobs for new items (detect.ts), so
 * files added earlier the same day are picked up.
 *
 * Modes
 *   live:  both settings.live_mode and env MARKETING_PHOTO_ENGINE_LIVE ===
 *          'true'. Files are copied to Mike's FTP, profiles are published,
 *          the job's flag is cleared and its baseline moves to the run's start,
 *          and the email goes to Mike (BCC Nathan). The next run, Friday or
 *          Run now, only picks up what is newer than that.
 *   draft: nothing on the FTP changes and nothing is recorded as sent: the
 *          copy step runs as a dry run and the profile as a preview. The email
 *          goes to Nathan only, showing exactly what Mike would get.
 *
 * Runs
 *   Friday (cron): one per Eastern date, kept in agent_cache
 *          marketing-weekly-run:<date>. Does nothing until switched on
 *          (agent_cache marketing-weekly-config { enabled: true }).
 *   Run now and drafts (manual): a new run each time the last one finished,
 *          kept in marketing-weekly-run:<date>:manual-<ms>, with the current
 *          one named in marketing-weekly-manual-current.
 *   A live Run now and the Friday run never overlap: each waits for the
 *   other to finish.
 *
 * Send time: the Friday run does its copying and writeups early in the
 * morning, then holds Mike's email until 6:30 AM Eastern (SEND_AT_ET), so
 * it never lands in the middle of the night. Run now sends right away.
 *
 * Each call does as much as fits in the time limit and saves its place; the
 * cron calls again every 10 minutes, and the Hub button is clicked again,
 * until the run is finished.
 *
 * Style note: no em or en dashes in this file.
 */
import { getSupabase } from '@/app/api/lib/supabase';
import { sendEmail } from '@/app/api/lib/email';
import { runCopyStep } from '@/app/api/lib/marketing/copy-step';
import { runProfile, todayET } from '@/app/api/lib/marketing/profile/run';
import { longDate } from '@/app/api/lib/marketing/profile/render-docx';
import { detectNewMarketingItems } from '@/app/api/lib/marketing/detect';

const NATHAN = 'nathan@brettkingbuilder.com';
/** Friday's email to Mike goes out at or after this Eastern time (24h HH:MM). */
export const SEND_AT_ET = '06:30';

/** Current Eastern time as "HH:MM", correct through daylight saving. */
function nowET(): string {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date());
  const hh = (parts.find((p) => p.type === 'hour')?.value || '00').replace('24', '00');
  const mm = parts.find((p) => p.type === 'minute')?.value || '00';
  return hh + ':' + mm;
}
export const CONFIG_KEY = 'marketing-weekly-config';
const MANUAL_POINTER = 'marketing-weekly-manual-current';
const runKey = (date: string) => 'marketing-weekly-run:' + date;

async function cacheGet(key: string) {
  const { data } = await getSupabase().from('agent_cache').select('data').eq('key', key).maybeSingle();
  return data?.data || null;
}
async function cacheSet(key: string, data: any) {
  await getSupabase().from('agent_cache').upsert({ key, data, updated_at: new Date().toISOString() }, { onConflict: 'key' });
}

export async function getWeeklyConfig(): Promise<{ enabled: boolean }> {
  return { enabled: false, ...((await cacheGet(CONFIG_KEY)) || {}) };
}
export async function setWeeklyEnabled(enabled: boolean, by: string | null) {
  await cacheSet(CONFIG_KEY, { enabled, changedBy: by, changedAt: new Date().toISOString() });
}

/** The three switches and checks behind live mode, for the Hub panel. */
export async function liveChecks() {
  const { data } = await getSupabase().from('marketing_photo_settings').select('live_mode, recipient').eq('id', 1).maybeSingle();
  return {
    hubLive: data?.live_mode === true,
    vercelLive: process.env.MARKETING_PHOTO_ENGINE_LIVE === 'true',
    cronSecretSet: !!process.env.CRON_SECRET,
    recipient: data?.recipient || null,
  };
}

export async function setHubLive(on: boolean) {
  await getSupabase().from('marketing_photo_settings').update({ live_mode: on, updated_at: new Date().toISOString() }).eq('id', 1);
}

export async function isLive(): Promise<boolean> {
  const { data } = await getSupabase().from('marketing_photo_settings').select('live_mode').eq('id', 1).maybeSingle();
  return data?.live_mode === true && process.env.MARKETING_PHOTO_ENGINE_LIVE === 'true';
}

/** Today's Friday (cron) run, if any. */
export async function getRun(date = todayET()) {
  return cacheGet(runKey(date));
}

/** The latest Run now or draft, finished or not. */
export async function getManualRun() {
  const p = await cacheGet(MANUAL_POINTER);
  return p?.key ? cacheGet(p.key) : null;
}

/** Most recent finished live run, Friday or Run now, for the panel. */
export async function getLastLiveRun() {
  return cacheGet('marketing-weekly-last-live');
}

const isFinished = (run) => !!run && run.emailed === true;

/** "Berntsen - Renovation" reads as "Berntsen Renovation" in the email. */
function displayName(name: string) {
  return (name || '').replace(new RegExp('\\s*[-\\u2010-\\u2015]\\s*', 'g'), ' ').replace(/\s+/g, ' ').trim();
}

function plural(n: number, one: string, many = one + 's') {
  return n + ' ' + (n === 1 ? one : many);
}

const EMPTY_COUNTS = { before: 0, progress: 0, finished: 0, renderings: 0, plans: 0, videos: 0, designVideos: 0 };

function countSent(items: any[]) {
  const c = { ...EMPTY_COUNTS };
  for (const s of items || []) {
    if (s.kind === 'before') c.before++;
    else if (s.kind === 'progress' || s.kind === 'professional') c.progress++;
    else if (s.kind === 'finished') c.finished++;
    else if (s.kind === 'rendering') c.renderings++;
    else if (s.kind === 'plan') c.plans++;
    else if (s.kind === 'video') c.videos++;
    else if (s.kind === 'design-video') c.designVideos++;
  }
  return c;
}

function addCounts(a: any, b: any) {
  const out = { ...EMPTY_COUNTS };
  for (const k of Object.keys(out)) out[k] = (a?.[k] || 0) + (b?.[k] || 0);
  return out;
}

/** Plain bullet lines for a job, used in the draft details and the fallback email. */
function countLines(c: any) {
  const lines = [];
  if (c.finished) lines.push(plural(c.finished, 'finished photo'));
  if (c.progress) lines.push(plural(c.progress, 'progress photo'));
  if (c.before) lines.push(plural(c.before, 'before photo'));
  if (c.renderings) lines.push(plural(c.renderings, 'design rendering'));
  if (c.plans) lines.push(plural(c.plans, 'plan file'));
  if (c.videos) lines.push(plural(c.videos, 'walk-through video'));
  if (c.designVideos) lines.push(plural(c.designVideos, 'design walk-through video'));
  return lines;
}

/** A job is worth telling Mike about when files went over or its writeup changed. */
function hasNews(j) {
  return countLines(j.counts || {}).length > 0 || !!j.profileUpdated || !!j.movedToCompleted;
}

type Opts = { trigger: 'cron' | 'manual'; deadlineMs?: number; forceDraft?: boolean };

/** Reject with { timedOut: true } if p has not settled within ms. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer;
  const t = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('timed out'), { timedOut: true })), ms);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

/** Find the run this call works on, starting a new one when needed. */
async function openRun(opts: Opts, date: string) {
  if (opts.trigger === 'cron') {
    const key = runKey(date);
    const run = await cacheGet(key);
    if (run) return { key, run };
    // Never start Friday's run on top of an unfinished live Run now.
    const manual = await getManualRun();
    if (manual && manual.mode === 'live' && !isFinished(manual)) {
      return { key, run: null, waiting: 'A Run now is still in progress; the Friday run will start once it finishes.' };
    }
    return { key, run: null, mode: (await isLive()) ? 'live' : 'draft' };
  }

  const mode = opts.forceDraft ? 'draft' : 'live';
  const pointer = await cacheGet(MANUAL_POINTER);
  const current = pointer?.key ? await cacheGet(pointer.key) : null;
  if (current && !isFinished(current)) {
    if (current.mode !== mode) {
      throw new Error('A ' + (current.mode === 'live' ? 'Run now' : 'draft') + ' is still in progress. Click its button until it finishes first.');
    }
    return { key: pointer.key, run: current };
  }
  if (mode === 'live') {
    if (!(await isLive())) throw new Error('Live mode is not fully on, so Run now cannot send anything. Check the live switches above.');
    const friday = await getRun(date);
    if (friday && friday.mode === 'live' && !isFinished(friday)) {
      throw new Error("Friday's run is in progress right now. Try again once it finishes.");
    }
  }
  const key = runKey(date) + ':manual-' + Date.now();
  await cacheSet(MANUAL_POINTER, { key, mode, startedAt: new Date().toISOString() });
  return { key, run: null, mode };
}

/**
 * Do as much of the current run as fits before deadlineMs. Safe to call again
 * and again: finished steps are never repeated.
 */
export async function runWeeklyTick(opts: Opts) {
  const started = Date.now();
  const deadline = opts.deadlineMs || 240000;
  const timeLeft = () => deadline - (Date.now() - started);
  const supabase = getSupabase();
  const date = todayET();

  const opened = await openRun(opts, date);
  if (opened.waiting) {
    return { date, mode: null, finished: false, emailed: false, jobs: [], waiting: opened.waiting, email: null };
  }
  const key = opened.key;
  let run = opened.run;

  if (!run) {
    // The baseline each job moves to; taken before the check so nothing
    // added while the run works can slip under it.
    const startedAt = new Date().toISOString();
    // Pick up anything added since the last check, including earlier today.
    let detectError = null;
    try {
      await detectNewMarketingItems();
    } catch (err: any) {
      detectError = String(err?.message || err).slice(0, 300);
    }
    const { data: flagged } = await supabase
      .from('marketing_photo_selected_jobs')
      .select('job_id, job_name')
      .eq('included', true)
      .eq('needs_processing', true);
    run = {
      key,
      date,
      mode: opened.mode,
      trigger: opts.trigger === 'cron' ? 'friday' : 'run-now',
      startedAt,
      detectError,
      jobs: (flagged || [])
        .sort((a, b) => (a.job_name || '').localeCompare(b.job_name || ''))
        .map((f) => ({ jobId: f.job_id, name: f.job_name, copy: 'pending', profile: 'pending' })),
      emailed: false,
    };
    await cacheSet(key, run);
  }
  const draft = run.mode !== 'live';

  for (const j of run.jobs) {
    if (j.copy === 'done' && j.profile === 'done') continue;
    // A job's copy step only starts with most of a call ahead of it; the
    // next call (Hub click or the cron 10 minutes later) carries on.
    if (j.copy !== 'done' && timeLeft() < 150000) break;
    if (timeLeft() < 60000) break;

    try {
      // 1. Copy step. Capped so a stalled download or listing can never run
      // the call into Vercel's hard limit, where nothing would be saved.
      if (j.copy !== 'done') {
        const cap = Math.max(30000, timeLeft() - 15000);
        let r;
        try {
          r = await withTimeout(
            runCopyStep({ jobId: j.jobId, dryRun: draft, deadlineMs: Math.max(30000, timeLeft() - 60000) }),
            cap
          );
        } catch (err: any) {
          if (!err?.timedOut) throw err;
          j.timeouts = (j.timeouts || 0) + 1;
          if (j.timeouts >= 2) {
            j.error = 'Copying this job took too long twice in a row, so it was left for the next run.';
            j.copy = 'done';
            j.profile = 'done';
          }
          await cacheSet(key, run);
          break; // a fresh call retries it with the full time
        }
        if (r.skipped) {
          j.copy = 'done';
          j.profile = 'done';
          j.skipped = r.skipped;
          await cacheSet(key, run);
          continue;
        }
        // A live copy can take several calls; each call reports only what it
        // sent, so the counts and the file list add up across calls.
        const sentItems = draft ? r.send : r.sent;
        j.counts = draft ? countSent(sentItems) : addCounts(j.counts, countSent(sentItems));
        const items = (sentItems || []).map((s) => ({ kind: s.kind, name: s.ftpName || s.name, to: s.to || null }));
        j.items = (draft ? items : (j.items || []).concat(items)).slice(0, 80);
        j.waiting = (r.wait || []).length;
        j.excluded = (draft ? 0 : j.excluded || 0) + (r.exclude || []).length;
        j.failed = (draft ? [] : j.failed || []).concat((r.failed || []).map((f) => f.name + ': ' + f.error));
        j.earliestWaiting = r.earliestWaiting || null;
        j.folder = r.folderName || r.folder?.target || r.folder?.current;
        j.newFolder = !!j.newFolder || !!r.folder?.isNew;
        j.movedToCompleted = !!j.movedToCompleted || (!!r.folder && r.folder.current !== r.folder.target && /\(Completed\)$/.test(r.folder.target || ''));
        if (!r.done) {
          // Out of time partway through the uploads; this call ends here.
          await cacheSet(key, run);
          break;
        }
        j.copy = 'done';
        await cacheSet(key, run);
        if (timeLeft() < 60000) break;
      }

      // 2. Profile: adds to the job's existing writeup on the FTP.
      if (j.profile !== 'done') {
        let p;
        try {
          p = await withTimeout(
            runProfile({ jobId: j.jobId, mode: draft ? 'preview' : 'publish', emailPreview: false }),
            Math.max(30000, timeLeft() - 15000)
          );
        } catch (err: any) {
          if (!err?.timedOut) throw err;
          j.profileTimeouts = (j.profileTimeouts || 0) + 1;
          if (j.profileTimeouts >= 2) {
            j.error = 'Updating the writeup took too long twice in a row, so it was left for the next run.';
            j.profile = 'done';
          }
          await cacheSet(key, run);
          break;
        }
        j.profileUpdated = draft ? !p.nothingNew : p.published === true;
        j.profileWhatsNew = p.whatsNew?.text || null;
        j.profilePreviewUrl = p.downloadUrl || null;
        j.profile = 'done';
      }

      // 3. Live only: clear the flag and move the baseline to this run's
      // start. Photos still waiting for labels keep the baseline at their
      // date so they are picked up once labeled.
      if (!draft) {
        const floor = j.earliestWaiting && j.earliestWaiting < run.startedAt
          ? new Date(Date.parse(j.earliestWaiting) - 1000).toISOString()
          : run.startedAt;
        await supabase
          .from('marketing_photo_selected_jobs')
          .update({ needs_processing: false, scan_mode: 'delta', last_processed_at: floor, updated_at: new Date().toISOString() })
          .eq('job_id', j.jobId);
        const c = j.counts || {};
        await supabase.from('marketing_photo_runs').insert({
          job_id: j.jobId,
          job_name: j.name,
          folder_name: j.folder,
          trigger: run.trigger === 'friday' ? 'scheduled' : 'run-now',
          status: 'complete',
          photos_added: (c.before || 0) + (c.progress || 0) + (c.finished || 0),
          videos_added: (c.videos || 0) + (c.designVideos || 0),
          profile_updated: !!j.profileUpdated,
          change_summary: j.profileWhatsNew,
          email_status: 'held',
          completed_at: new Date().toISOString(),
        });
      }
    } catch (err: any) {
      j.error = String(err?.message || err).slice(0, 500);
      j.copy = 'done';
      j.profile = 'done';
    }
    await cacheSet(key, run);
  }

  const finished = run.jobs.every((j) => j.copy === 'done' && j.profile === 'done');
  // The Friday run holds the email until SEND_AT_ET; a later cron call sends it.
  if (finished && !run.emailed && opts.trigger === 'cron' && nowET() < SEND_AT_ET) {
    if (!run.readyAt) {
      run.readyAt = new Date().toISOString();
      await cacheSet(key, run);
    }
    return { date, key, mode: run.mode, trigger: run.trigger, finished, emailed: false, held: 'Email waits until ' + SEND_AT_ET + ' ET', jobs: run.jobs, email: null };
  }
  if (finished && !run.emailed) {
    run.email = await sendWeeklyEmail(run);
    run.emailed = true;
    run.finishedAt = new Date().toISOString();
    await cacheSet(key, run);
    if (!draft) {
      await cacheSet('marketing-weekly-last-live', {
        key,
        trigger: run.trigger,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        jobs: run.jobs.filter(hasNews).map((j) => displayName(j.name)),
        emailSent: !!run.email?.ok && !run.email?.skipped,
      });
      if (run.email?.ok) {
        await supabase.from('marketing_photo_runs').update({ email_status: 'sent' }).in('trigger', ['scheduled', 'run-now']).eq('email_status', 'held');
      }
    }
  }
  return { date, key, mode: run.mode, trigger: run.trigger, finished, emailed: run.emailed, jobs: run.jobs, email: run.email || null };
}

// ------------------------------------------------------------ Mike's email

/*
 * Short and to the point, as Nathan asked: a greeting, one line, then each
 * updated job with bullets of what was added and the count, then a short
 * close. Built from the run's own counts, so nothing is invented and no
 * money or office detail can slip in. The opening and closing lines rotate
 * so it does not read the same every week.
 */

const INTROS_MANY = ['A few updates for you on the FTP:', 'Here is what I added to the FTP:', 'New files are up on the FTP:'];
const INTROS_ONE = ['I added an update to the FTP:', 'One update for you on the FTP:', 'New files are up on the FTP:'];
const CLOSINGS = [
  'Let me know if you need anything else.',
  "Take a look when you get a chance and let me know if you'd like anything organized differently.",
  'Let me know what you think.',
];

function pick(list: string[], seed: string) {
  let n = 0;
  for (const ch of seed) n = (n * 31 + ch.charCodeAt(0)) >>> 0;
  return list[n % list.length];
}

/** Bullet lines for one job: counts of what was added, then the writeup and folder notes. */
function jobBullets(j) {
  const c = j.counts || {};
  const b = [];
  const photos = [];
  if (c.progress) photos.push(plural(c.progress, 'progress photo'));
  if (c.finished) photos.push(plural(c.finished, 'finished photo'));
  if (c.before) photos.push(plural(c.before, 'before photo'));
  if (photos.length) b.push(photos.join(', '));
  if (c.videos) b.push(plural(c.videos, 'walk-through video'));
  if (c.designVideos) b.push(plural(c.designVideos, 'design walk-through video'));
  if (c.plans) b.push(plural(c.plans, 'plan file'));
  if (c.renderings) b.push(plural(c.renderings, 'design rendering'));
  if (j.profileUpdated) b.push('Writeup updated (dated note at the top)');
  if (j.newFolder && j.folder) b.push('New folder: "' + j.folder + '"');
  if (j.movedToCompleted) b.push('Moved to the Completed folder');
  return b;
}

function composeMikeEmail(jobs, seed: string) {
  const blocks = jobs.map((j) => ({ title: displayName(j.name), bullets: jobBullets(j) })).filter((x) => x.bullets.length);
  const intro = pick(blocks.length > 1 ? INTROS_MANY : INTROS_ONE, seed);
  const closing = pick(CLOSINGS, seed + 'c');
  const names = blocks.map((x) => x.title.split(' ')[0]);
  const subject = names.length === 1
    ? 'New files for ' + blocks[0].title
    : names.length <= 4
      ? 'Updates for ' + names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1]
      : 'Project updates on the FTP';
  const text = [
    'Hi Mike,',
    '',
    intro,
    '',
    ...blocks.flatMap((x) => [x.title, ...x.bullets.map((l) => '- ' + l), '']),
    closing,
    '',
    'Nathan',
  ].join('\n');
  const html =
    '<div style="font-family:Arial,sans-serif;font-size:14px;color:#222;line-height:1.5">' +
    '<p>Hi Mike,</p><p>' + esc(intro) + '</p>' +
    blocks.map((x) => '<p style="margin-bottom:4px"><strong>' + esc(x.title) + '</strong></p><ul style="margin-top:0">' + x.bullets.map((l) => '<li>' + esc(l) + '</li>').join('') + '</ul>').join('') +
    '<p>' + esc(closing) + '</p><p>Nathan</p></div>';
  return { subject, text, html, count: blocks.length };
}

async function sendWeeklyEmail(run) {
  const draft = run.mode !== 'live';
  const { data: settings } = await getSupabase()
    .from('marketing_photo_settings')
    .select('recipient, preview_recipient')
    .eq('id', 1)
    .maybeSingle();

  const newsJobs = run.jobs.filter((j) => !j.error && !j.skipped && hasNews(j));
  const problems = run.jobs.filter((j) => j.error || j.skipped || (j.failed && j.failed.length));

  if (!newsJobs.length && !draft && !problems.length) return { ok: true, skipped: 'nothing new for Mike' };

  const email = newsJobs.length ? composeMikeEmail(newsJobs, run.key || run.date) : null;

  if (!draft) {
    const sent = email
      ? await sendEmail({
          to: settings?.recipient || 'mike@lighthoused.com',
          bcc: NATHAN,
          subject: email.subject,
          text: email.text,
          html: email.html,
          from: 'Nathan King <nathan@brettkingbuilder.com>',
          replyTo: NATHAN,
        })
      : { ok: true, skipped: 'nothing new for Mike' };
    if (problems.length) await sendProblemNote(run, problems);
    return { ...sent, subject: email?.subject || null };
  }

  // Draft: Nathan sees exactly what Mike would get, plus the details.
  const notes = run.jobs.map((j) => {
    const parts = [
      displayName(j.name) + ':',
      j.skipped ? 'skipped (' + j.skipped + ')' : null,
      j.error ? 'ERROR ' + j.error : null,
      countLines(j.counts || {}).join(', ') || null,
      j.waiting ? plural(j.waiting, 'photo') + ' waiting for labels' : null,
      j.excluded ? plural(j.excluded, 'file') + ' left out for good' : null,
      j.failed?.length ? 'failed: ' + j.failed.join('; ') : null,
      j.profileWhatsNew ? "profile What's new: " + j.profileWhatsNew : null,
    ].filter(Boolean);
    if (parts.length === 1) parts.push('nothing new');
    return { text: parts.join(' '), url: j.profilePreviewUrl };
  });
  const mikePart = email
    ? '<p><strong>Subject:</strong> ' + esc(email.subject) + '</p>' + email.html
    : '<p>Nothing new for Mike, so no email would go to him.</p>';
  const draftHtml =
    '<div style="font-family:Arial,sans-serif;font-size:14px;color:#222;line-height:1.5">' +
    '<p style="background:#fff4d6;padding:8px 10px;border-radius:6px"><strong>Draft.</strong> This is what Mike would get. Nothing was copied to the FTP, no profile was published, nothing was recorded as sent, and this went only to you.</p>' +
    '<hr style="border:none;border-top:1px solid #ddd">' + mikePart + '<hr style="border:none;border-top:1px solid #ddd">' +
    '<p><strong>Details per job</strong></p><ul>' +
    notes.map((n) => '<li>' + esc(n.text) + (n.url ? ' <a href="' + n.url + '">Profile preview (.docx)</a>' : '') + '</li>').join('') +
    '</ul></div>';
  const textMike = email ? 'Subject: ' + email.subject + '\n\n' + email.text : 'Nothing new for Mike.';
  return sendEmail({
    to: settings?.preview_recipient || NATHAN,
    subject: '[Draft] ' + (email?.subject || 'Marketing update, nothing new') + ' (' + longDate(run.date) + ')',
    text: 'DRAFT: nothing was copied or published, sent only to you.\n\n' + textMike + '\n\nDetails:\n' + notes.map((n) => '- ' + n.text + (n.url ? ' ' + n.url : '')).join('\n'),
    html: draftHtml,
    from: 'Nathan King <nathan@brettkingbuilder.com>',
    replyTo: NATHAN,
  });
}

async function sendProblemNote(run, problems) {
  const lines = problems.map((j) =>
    displayName(j.name) + ': ' + [j.skipped && 'skipped (' + j.skipped + ')', j.error && 'error ' + j.error, j.failed?.length && 'failed ' + j.failed.join('; ')].filter(Boolean).join(', ')
  );
  return sendEmail({
    to: NATHAN,
    subject: 'Marketing run: ' + (problems.length === 1 ? '1 job needs' : problems.length + ' jobs need') + ' a look (' + longDate(run.date) + ')',
    text: lines.join('\n'),
    html: '<ul>' + lines.map((l) => '<li>' + esc(l) + '</li>').join('') + '</ul>',
    from: 'Nathan King <nathan@brettkingbuilder.com>',
  });
}

function esc(s: string) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
