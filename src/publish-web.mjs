// 网页一键发布：上传成片/封面 → 建发布工程 → 校验 → 登记计划 →（可选）开跑。
// 路由：GET /api/publish-spec、POST /api/publish-upload、POST /api/publish-create
import fs from 'node:fs'; import path from 'node:path'; import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import { config } from './feishu.mjs';
import { pluginInfo } from './plugin.mjs';
import { db, getMeta, setMeta, upsertEpisode, saveSnapshot, setTask, log } from './db.mjs';
import { currentAccountTargets } from './account-collect.mjs';
import { uidValid } from './publish-accounts.mjs';
import { validateProject } from './validate.mjs';
import { enqueuePublish, transaction } from './publish-queue.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.resolve(DIR, '..');
const UP = path.join(config.rootPath || ROOT, '_uploads');
const MAX_UPLOAD = 4 * 1024 * 1024 * 1024;

const readJson = (req, cap = 1024 * 1024) => new Promise((resolve, reject) => {
  const chunks = []; let n = 0;
  req.on('data', d => { n += d.length; if (n > cap) { reject(new Error('请求体太大')); req.destroy(); return; } chunks.push(d); });
  req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(new Error('请求格式不对')); } });
  req.on('error', reject);
});
const csrfOk = (req) => {
  const origin = req.headers.origin;
  const protocol = req.headers['x-forwarded-proto'] || (req.socket.encrypted || /https/.test(req.headers['cf-visitor'] || '') ? 'https' : 'http');
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  return !origin || origin === `${protocol}://${req.headers.host}`;
};
const cleanName = (s) => String(s || '').split(/[\\/]/).pop().replace(/[^\w.\-\u4e00-\u9fa5]/g, '_').slice(0, 120) || 'file';
const sweep = () => { try { for (const t of fs.readdirSync(UP)) { const p = path.join(UP, t); const st = fs.statSync(p); if (Date.now() - st.mtimeMs > 48 * 3600e3) fs.rmSync(p, { recursive: true, force: true }); } } catch {} };

async function platformSpecs() {
  const p = pluginInfo();
  if (!p.dir) return null;
  const { PLATFORMS } = await import(pathToFileURL(path.join(p.dir, 'lib', 'bundle.js')).href);
  const ids = [...new Set((config.batches || []).flat())].filter(id => PLATFORMS[id] && id !== 'zsz' && !(config.disabled || []).includes(id));
  const direct = (process.env.HUB_DRIVER || config.driver || 'direct') === 'direct';
  const accounts = ids.includes('bilibili') ? currentAccountTargets().filter(t => t.platform === 'bilibili') : [];
  const identity = db.prepare('SELECT uid FROM account_traffic_identity WHERE platform=?');
  return ids.flatMap(id => {
    const s = PLATFORMS[id];
    const spec = { id, platform: id, platformName: s.name, name: '默认账号', fields: Object.entries(s.fields).map(([k, v]) => [k, v[0], v[1]]), tags: !!s.tags, topics: !!s.topics };
    // A publish batch defines platform support, not an existing account.
    const loggedIn = getMeta(`login:${id}`) === 'ok';
    if (id !== 'bilibili') return loggedIn ? [spec] : [];
    const uids = accounts.map(t => t.uid || identity.get(t.id)?.uid || '');
    return accounts.flatMap((t, index) => {
      const uid = uids[index];
      if (t.accountId === 'default' && !uid && !loggedIn) return [];
      const needsDirect = !direct && (t.accountId !== 'default' || accounts.length > 1);
      const reason = needsDirect ? '多账号发布需要直连模式' : direct && uid && uids.filter(u => u === uid).length > 1 ? '多个账号绑定了同一个 UID，请在系统页检查' : direct && !uidValid(uid) ? '请先在系统页打开该账号登录，再去作品页采集以绑定 UID' : '';
      return [{ ...spec, id: t.id, name: t.name.split(' · ').slice(1).join(' · ') || '默认账号', uid: direct ? uid : '', reason }];
    });
  });
}

export async function handlePublishRoutes(req, res, u, send) {
  if (u.pathname === '/api/publish-spec' && req.method === 'GET') {
    let platforms;
    try { platforms = await platformSpecs(); }
    catch { return send(res, 400, { error: '读取发布配置失败，请检查系统账号及发布助手设置' }); }
    if (!platforms) return send(res, 200, { platforms: [], series: [] });
    let series = [];
    try { series = fs.readdirSync(config.rootPath, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('_') && !e.name.startsWith('.')).map(e => e.name); } catch {}
    return send(res, 200, { platforms, series, auto: config.auto || [] });
  }
  if (u.pathname === '/api/publish-upload' && req.method === 'POST') {
    if (!csrfOk(req)) return send(res, 403, { error: '不接受其他网站发起的操作' });
    try { return send(res, 200, await upload(req, u)); }
    catch (e) {
      console.warn(`publish-upload: ${e.code || e.status || 'write_error'}`);
      if (!res.destroyed && !res.headersSent) return send(res, e.status || 500, { error: e.status ? e.message : '上传中断或保存失败，请重试' });
      return true;
    }
  }
  if (u.pathname === '/api/publish-create' && req.method === 'POST') {
    if (!csrfOk(req)) return send(res, 403, { error: '不接受其他网站发起的操作' });
    let a; try { a = await readJson(req); } catch (e) { return send(res, 400, { error: e.message }); }
    try { return send(res, 200, await createProject(a)); }
    catch (e) { return send(res, e.status || 500, { error: e.message, text: e.text || '' }); }
  }
  return false;
}

const uploadBusy = new Set();
const tokenValid = t => /^[a-f0-9]{16}$/.test(t);
const badUpload = (message, status = 400) => Object.assign(new Error(message), { status });
async function upload(req, u) {
  const q = u.searchParams;
  const chunked = q.has('size');
  const token = chunked ? q.get('token') : crypto.randomBytes(8).toString('hex');
  const total = Number(chunked ? q.get('size') : req.headers['content-length']);
  const offset = Number(q.get('offset') || 0);
  if (!tokenValid(token) || !Number.isSafeInteger(total) || total <= 0 || !Number.isSafeInteger(offset) || offset < 0 || offset >= total || (!chunked && offset)) throw badUpload('上传参数无效或文件为空');
  if (total > MAX_UPLOAD) throw badUpload('文件太大（上限 4GB）', 413);
  const length = chunked ? Math.min(8 * 1024 * 1024, total - offset) : total;
  if (req.headers['content-length'] && Number(req.headers['content-length']) !== length) throw badUpload('上传分片长度不正确');
  if (uploadBusy.has(token)) throw badUpload('文件分片仍在接收，请重试', 409);
  uploadBusy.add(token);
  const dir = path.join(UP, token), meta = path.join(dir, '.upload.json'), part = path.join(dir, '.upload.part');
  const name = cleanName(q.get('name')).replace(/^\.+/, '_');
  try {
    fs.mkdirSync(dir, { recursive: true });
    const progress = fs.existsSync(meta) ? JSON.parse(fs.readFileSync(meta, 'utf8')) : { name, total, received: 0 };
    if (progress.name !== name || progress.total !== total || offset > progress.received) throw badUpload('上传进度不匹配，请重新选择文件', 409);
    const file = path.join(dir, name), end = offset + length;
    let received = 0;
    const meter = new Transform({ transform(data, enc, cb) {
      received += data.length;
      if (received > length) cb(badUpload('上传分片超出长度', 413)); else cb(null, data);
    } });
    const duplicate = offset < progress.received;
    if (duplicate && end > progress.received) throw badUpload('上传分片重叠，请重新选择文件', 409);
    if (!duplicate) {
      await pipeline(req, meter, fs.createWriteStream(part, { flags: offset ? 'r+' : 'w', start: offset }));
      if (received !== length) throw badUpload('未收到完整分片，请重试');
      progress.received = end;
      fs.writeFileSync(meta + '.tmp', JSON.stringify(progress));
      fs.renameSync(meta + '.tmp', meta);
    } else {
      req.resume();
      for await (const data of req) received += data.length;
      if (received !== length) throw badUpload('未收到完整分片，请重试');
    }
    const done = progress.received === total;
    if (done && fs.existsSync(part)) fs.renameSync(part, file);
    fs.utimesSync(dir, new Date(), new Date());
    if (done) sweep();
    return { token, name, size: total, received: end, done };
  } finally { uploadBusy.delete(token); }
}

async function createProject(a) {
  if (!a || typeof a !== 'object') throw Object.assign(new Error('请求格式不对'), { status: 400 });
  const series = String(a.series || '').replace(/[\\/:*?"<>|]/g, '').trim().slice(0, 40) || '未分类';
  const title = String(a.title || '').replace(/[\\/:*?"<>|#]/g, '').trim().slice(0, 60);
  if (series === '.' || series === '..') throw Object.assign(new Error('系列名称无效'), { status: 400 });
  if (!title) throw Object.assign(new Error('先填本期标题'), { status: 400 });
  if (!a.video || !a.video.token) throw Object.assign(new Error('先上传成片'), { status: 400 });
  const createKey = `publishCreated:${a.video.token}`;
  const prior = () => { const val = getMeta(createKey); return val ? JSON.parse(val) : null; };
  const existing = tokenValid(a.video.token) && prior();
  if (existing) return existing;
  const specs = await platformSpecs();
  const registered = tokenValid(a.video.token) && prior();
  if (registered) return registered;
  if (!specs) throw Object.assign(new Error('麦田发布助手还没装好，没法校验'), { status: 500 });
  const specOf = new Map(specs.map(s => [s.id, s]));
  const selected = Object.entries(a.platforms || {});
  const bad = message => Object.assign(new Error(message), { status: 400 });
  if (!selected.length) throw bad('至少选择一个发布账号');
  const platforms = {};
  for (const [id, p] of selected) {
    const spec = specOf.get(id);
    if (!spec || spec.reason) throw bad(spec?.reason || '发布账号已停用或不存在，请刷新后重选');
    if (!p || typeof p !== 'object' || p.skip) throw bad('请填写已选账号的文案');
    if (spec.uid && p.accountUid !== spec.uid) throw bad('账号绑定已变更，请刷新后重选');
    const o = {};
    for (const [k] of spec.fields) o[k] = String(p[k] ?? '').trim();
    const label = `${spec.platformName} · ${spec.name}`;
    if (!Object.values(o).some(Boolean)) throw bad(`请填写 ${label} 的文案`);
    for (const k of ['tags', 'topics']) {
      if (!spec[k] || !Array.isArray(p[k])) continue;
      const list = p[k].map(v => String(v).trim()).filter(Boolean);
      if (list.length) o[k] = k === 'topics' ? list.map(v => v.startsWith('#') ? v : '#' + v) : list;
    }
    platforms[id] = { ...o, accountName: label, ...(spec.uid ? { accountUid: spec.uid } : {}) };
  }
  const schedule = a.schedule ? Date.parse(a.schedule) : null;
  if (schedule !== null && (!Number.isFinite(schedule) || schedule <= Date.now() + 2 * 3600e3 || schedule > Date.now() + 14 * 86400e3)) throw bad('定时时间须在 2 小时后、14 天内');

  // 上传的文件挪进工程目录
  const upFile = (token) => {
    const t = String(token || '');
    if (!/^[a-f0-9]{16}$/.test(t)) throw bad('上传凭据无效，重新上传');
    const d = path.join(UP, t);
    let names = []; try { names = fs.readdirSync(d).filter(n => !n.startsWith('.')); } catch {}
    if (!names.length) throw Object.assign(new Error('上传的文件找不到了，重新上传'), { status: 400 });
    return { dir: d, src: path.join(d, names[0]) };
  };
  const v = upFile(a.video.token);
  const vext = (path.extname(v.src) || '.mp4').toLowerCase();

  const rootSeries = path.join(config.rootPath, series);
  fs.mkdirSync(rootSeries, { recursive: true });
  let n = fs.readdirSync(rootSeries, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('_') && !e.name.startsWith('.')).length + 1;
  const slug = title.replace(/\s+/g, '').slice(0, 30);
  let dir;
  while (fs.existsSync(dir = path.join(rootSeries, `第${n}期-${slug}`))) n++;
  fs.mkdirSync(dir);
  const moved = [];
  const move = (from, to) => { fs.renameSync(from, to); moved.push([from, to]); };
  try {
  fs.mkdirSync(path.join(dir, '封面'));
  const videoName = `成片${vext}`;
  move(v.src, path.join(dir, videoName));

  const covers = {};
  for (const [i, c] of (a.covers || []).entries()) {
    if (!c || !c.token) continue;
    const cu = upFile(c.token);
    const m = String(cu.src).match(/(\d+)\s*[xX×]\s*(\d+)/);
    const stem = path.basename(cu.src, path.extname(cu.src));
    const key = m ? `${m[1]}x${m[2]}` : (stem.replace(/^cover[-_ ]?/i, '') || `cover${i + 1}`).replace(/[^\w-]/g, '');
    const ext = (path.extname(cu.src) || '.png').toLowerCase();
    const rel = `封面/${key}${ext}`;
    if (Object.hasOwn(covers, key)) throw bad(`封面规格重复：${key}`);
    move(cu.src, path.join(dir, rel));
    covers[key] = rel;
  }

  for (const p of Object.values(platforms)) p.covers = Object.keys(covers);

  const id = crypto.randomBytes(4).toString('hex');
  const pj = { version: 1, id, episode: n, name: `${series} · 第${n}期｜${title}`, video: videoName, covers, platforms };
  if (schedule !== null) pj.schedule = new Date(schedule).toISOString();
  fs.writeFileSync(path.join(dir, 'publish.json'), JSON.stringify(pj, null, 2));

  const r = await validateProject(dir);
  if (!r.ok) throw Object.assign(new Error('校验没过，修改后可重新提交'), { status: 400, text: r.text });
  return transaction(() => {
    upsertEpisode({ ...pj, dir });
    saveSnapshot(id, pj);
    for (const p of Object.keys(platforms)) setTask(id, p, 'planned');
    log(id, '', 'plan', dir);
    const job = a.run ? enqueuePublish(id, Object.keys(platforms)) : null;
    const response = { ok: true, id, name: pj.name, dir, job, text: `${r.text}\n${job ? `已排队 · #${job.id}。B站仍需核对后手动发布。` : '已登记计划，未启动填写。'}` };
    setMeta(createKey, JSON.stringify(response));
    return response;
  });
  } catch (e) {
    // Keep uploaded originals available after failed validation/registration.
    for (const [from, to] of moved.reverse()) fs.renameSync(to, from);
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}
