// 网页一键发布：上传成片/封面 → 建发布工程 → 校验 → 登记计划 →（可选）开跑。
// 路由：GET /api/publish-spec、POST /api/publish-upload、POST /api/publish-create
import fs from 'node:fs'; import path from 'node:path'; import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import { config } from './feishu.mjs';
import { pluginInfo } from './plugin.mjs';
import { db, getMeta } from './db.mjs';
import { currentAccountTargets } from './account-collect.mjs';
import { uidValid } from './publish-accounts.mjs';
import { validateProject } from './validate.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.resolve(DIR, '..');
const HUB = path.join(DIR, 'hub.mjs');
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
    const len = Number(req.headers['content-length'] || 0);
    if (len > MAX_UPLOAD) return send(res, 413, { error: '文件太大（上限 4GB）' });
    const token = crypto.randomBytes(8).toString('hex');
    const dir = path.join(UP, token);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, cleanName(u.searchParams.get('name')));
    const ws = fs.createWriteStream(file);
    req.pipe(ws);
    ws.on('error', (e) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} if (!res.headersSent) send(res, 500, { error: '写入失败：' + e.message }); });
    req.on('error', (e) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} if (!res.headersSent) send(res, 500, { error: '上传中断：' + e.message }); });
    ws.on('finish', () => {
      sweep();
      send(res, 200, { token, name: path.basename(file), size: fs.statSync(file).size });
    });
    return true;
  }
  if (u.pathname === '/api/publish-create' && req.method === 'POST') {
    if (!csrfOk(req)) return send(res, 403, { error: '不接受其他网站发起的操作' });
    let a; try { a = await readJson(req); } catch (e) { return send(res, 400, { error: e.message }); }
    try { return send(res, 200, await createProject(a)); }
    catch (e) { return send(res, e.status || 500, { error: e.message, text: e.text || '' }); }
  }
  return false;
}

async function createProject(a) {
  if (!a || typeof a !== 'object') throw Object.assign(new Error('请求格式不对'), { status: 400 });
  const series = String(a.series || '').replace(/[\\/:*?"<>|]/g, '').trim().slice(0, 40) || '未分类';
  const title = String(a.title || '').replace(/[\\/:*?"<>|#]/g, '').trim().slice(0, 60);
  if (series === '.' || series === '..') throw Object.assign(new Error('系列名称无效'), { status: 400 });
  if (!title) throw Object.assign(new Error('先填本期标题'), { status: 400 });
  if (!a.video || !a.video.token) throw Object.assign(new Error('先上传成片'), { status: 400 });
  const specs = await platformSpecs();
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
    let names = []; try { names = fs.readdirSync(d); } catch {}
    if (!names.length) throw Object.assign(new Error('上传的文件找不到了，重新上传'), { status: 400 });
    return { dir: d, src: path.join(d, names[0]) };
  };
  const v = upFile(a.video.token);
  const vext = (path.extname(v.src) || '.mp4').toLowerCase();

  const rootSeries = path.join(config.rootPath, series);
  fs.mkdirSync(rootSeries, { recursive: true });
  let n = fs.readdirSync(rootSeries, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('_')).length + 1;
  const slug = title.replace(/\s+/g, '').slice(0, 30);
  let dir;
  while (fs.existsSync(dir = path.join(rootSeries, `第${n}期-${slug}`))) n++;
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, '封面'), { recursive: true });
  const videoName = `成片${vext}`;
  fs.renameSync(v.src, path.join(dir, videoName));

  const covers = {};
  for (const [i, c] of (a.covers || []).entries()) {
    if (!c || !c.token) continue;
    let cu; try { cu = upFile(c.token); } catch { continue; }
    const m = String(cu.src).match(/(\d+)\s*[xX×]\s*(\d+)/);
    const stem = path.basename(cu.src, path.extname(cu.src));
    const key = m ? `${m[1]}x${m[2]}` : (stem.replace(/^cover[-_ ]?/i, '') || `cover${i + 1}`).replace(/[^\w-]/g, '');
    const ext = (path.extname(cu.src) || '.png').toLowerCase();
    const rel = `封面/${key}${ext}`;
    fs.renameSync(cu.src, path.join(dir, rel));
    covers[key] = rel;
  }

  for (const p of Object.values(platforms)) p.covers = Object.keys(covers);

  const id = crypto.randomBytes(4).toString('hex');
  const pj = { version: 1, id, episode: n, name: `${series} · 第${n}期｜${title}`, video: videoName, covers, platforms };
  if (schedule !== null) pj.schedule = new Date(schedule).toISOString();
  fs.writeFileSync(path.join(dir, 'publish.json'), JSON.stringify(pj, null, 2));

  const r = await validateProject(dir);
  if (!r.ok) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw Object.assign(new Error('校验没过，工程已撤销，改好再交'), { status: 400, text: r.text });
  }
  // “只登记”不会启动上传；有定时时间也在点击“开始填写”后把时间交给平台。
  const env = { ...process.env, HUB_NO_WEB: '1' };
  const planOut = execFileSync(process.execPath, [HUB, 'plan', dir], { cwd: ROOT, timeout: 60000, env, encoding: 'utf8' });
  if (a.run) {
    const child = spawn(process.execPath, [HUB, 'run', dir], { cwd: ROOT, detached: true, stdio: 'ignore', env });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    child.unref();
  }
  return { ok: true, id, name: pj.name, dir, text: `${r.text}\n${planOut.trim()}\n${a.run ? '已启动填写任务。B站等国内平台需核对后手动发布。' : '已登记计划，未启动填写。'}` };
}
