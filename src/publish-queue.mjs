import { db, getTask, setTask, log } from './db.mjs';

db.exec(`CREATE TABLE IF NOT EXISTS publish_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, episode_id TEXT NOT NULL, platforms TEXT NOT NULL,
  state TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS publish_jobs_state ON publish_jobs(state,id);`);

export const transaction = fn => {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
};
const active = db.prepare("SELECT * FROM publish_jobs WHERE state IN ('queued','running') ORDER BY id");
export const hasPublishJobs = () => !!active.get();
export const RETRY_STATES = ['planned', 'failed', 'not_logged_in'];
export const timedDue = (schedule, now = Date.now()) => !schedule || Date.parse(schedule) > now + 2 * 3600e3;

// Caller may combine registration and enqueue in the same transaction.
export function enqueuePublish(episodeId, platforms) {
  platforms = [...new Set(platforms)];
  if (!platforms.length) throw Object.assign(new Error('没有可填写的账号'), { status: 400 });
  const old = active.all().find(j => j.episode_id === episodeId && platforms.some(p => JSON.parse(j.platforms).includes(p)));
  if (old) {
    if (platforms.every(p => JSON.parse(old.platforms).includes(p))) return { id: old.id, state: old.state };
    throw Object.assign(new Error('部分账号已有任务，请刷新后重试'), { status: 409 });
  }
  if (platforms.some(p => !RETRY_STATES.includes(getTask(episodeId, p)?.state))) throw Object.assign(new Error('该任务当前不能填写'), { status: 409 });
  const { lastInsertRowid: id } = db.prepare("INSERT INTO publish_jobs(episode_id,platforms,state,created_at) VALUES (?,?,'queued',?)").run(episodeId, JSON.stringify(platforms), new Date().toISOString());
  for (const p of platforms) setTask(episodeId, p, 'queued', `已排队 · #${id}`);
  log(episodeId, '', 'publish-queued', `#${id}`);
  return { id, state: 'queued' };
}

function finish(job, error, interrupted) {
  const states = JSON.parse(job.platforms).map(p => {
    const state = getTask(job.episode_id, p)?.state;
    if (['running', 'filled'].includes(state)) {
      setTask(job.episode_id, p, 'unknown', '填写结果未确认，请先到平台检查草稿、定时或已发布记录');
      return 'unknown';
    }
    if (!state || state === 'queued') {
      setTask(job.episode_id, p, 'failed', error || '任务未开始，没有上传');
      return 'failed';
    }
    return state;
  });
  const state = states.includes('unknown') ? 'unknown' : error || states.some(s => ['failed', 'not_logged_in', 'stopped'].includes(s)) ? 'failed' : 'done';
  db.prepare('UPDATE publish_jobs SET state=?,detail=? WHERE id=?').run(state, error || '', job.id);
  log(job.episode_id, '', 'publish-result', `#${job.id} ${state}${interrupted ? '（进程中断）' : ''}`);
}

// Both functions must run with the shared browser lock held.
export const claimPublish = () => transaction(() => {
  for (const job of active.all().filter(j => j.state === 'running')) finish(job, '填写进程中断，未开始的账号可重新填写', true);
  const job = active.get();
  if (!job) return null;
  db.prepare("UPDATE publish_jobs SET state='running' WHERE id=?").run(job.id);
  return job;
});
export const finishPublish = (job, error) => transaction(() => finish(job, error, false));
