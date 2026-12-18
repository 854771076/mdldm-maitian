// 网页一键发布：上传成片/封面 → 建发布工程 → 校验 → 登记计划 →（可选）开跑。
// 路由：GET /api/publish-spec、POST /api/publish-upload、POST /api/publish-create
import fs from 'node:fs'; import path from 'node:path'; import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import { config } from './feishu.mjs';
import { pluginInfo } from './plugin.mjs';
import { validateProject } from './validate.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.resolve(DIR, '..');
const HUB = path.join(DIR, 'hub.mjs');
const UP = path.join(config.rootPath || ROOT, '_uploads');
const MAX_UPLOAD = 4 * 1024 * 1024 * 1024;

const readJson = (req, cap = 1024 * 1024) => new Promise((resolve, reject) => {
  let b = '', n = 0;
  req.on('data', d => { n += d.length; if (n > cap) { reject(new Error('请求体太大')); req.destroy(); return; } b += d; });
  req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { reject(new Error('请求格式不对')); } });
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
  const ids = (config.batches || []).flat().filter(id => PLATFORMS[id] && id !== 'zsz');
  return ids.map(id => {
    const s = PLATFORMS[id];
    return { id, name: s.name, fields: Object.entries(s.fields).map(([k, v]) => [k, v[0], v[1]]), tags: !!s.tags, topics: !!s.topics };
  });
}

export async function handlePublishRoutes(req, res, u, send) {
  if (u.pathname === '/api/publish-spec' && req.method === 'GET') {
    const platforms = await platformSpecs();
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
  const series = String(a.series || '').replace(/[\\/:*?"<>|]/g, '').trim().slice(0, 40) || '未分类';
  const title = String(a.title || '').replace(/[\\/:*?"<>|#]/g, '').trim().slice(0, 60);
  if (!title) throw Object.assign(new Error('先填本期标题'), { status: 400 });
  if (!a.video || !a.video.token) throw Object.assign(new Error('先上传成片'), { status: 400 });
  const specs = await platformSpecs();
  if (!specs) throw Object.assign(new Error('麦田发布助手还没装好，没法校验'), { status: 500 });
  const specOf = Object.fromEntries(specs.map(s => [s.id, s]));

  // 上传的文件挪进工程目录
  const upFile = (token) => {
    const t = String(token || '').replace(/[^\w]/g, '');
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

  // 平台文案：没填任何内容的平台自动跳过
  const platforms = {};
  for (const [id, raw] of Object.entries(a.platforms || {})) {
    const spec = specOf[id];
    if (!spec) continue;
    const p = raw && typeof raw === 'object' ? raw : {};
    if (p.skip) { platforms[id] = { skip: String(p.skip).slice(0, 60) || '手动跳过' }; continue; }
    const o = {};
    let filled = false;
    for (const [k] of spec.fields) {
      const val = String(p[k] ?? '');
      if (val.trim()) filled = true;
      o[k] = val;
    }
    const listKey = spec.tags ? 'tags' : spec.topics ? 'topics' : null;
    if (listKey) {
      let list = p[listKey];
      if (typeof list === 'string') list = list.split(/[\s,，、#]+/).filter(Boolean);
      if (Array.isArray(list)) {
        list = list.map(t => String(t).trim()).filter(Boolean);
        if (listKey === 'topics') list = list.map(t => t.startsWith('#') ? t : '#' + t);
        if (list.length) { o[listKey] = list; filled = true; }
      }
    }
    if (!filled) { platforms[id] = { skip: '网页里没填内容' }; continue; }
    o.covers = Object.keys(covers);
    platforms[id] = o;
  }

  const id = crypto.randomBytes(4).toString('hex');
  const pj = { version: 1, id, episode: n, name: `${series} · 第${n}期｜${title}`, video: videoName, covers, platforms };
  if (a.schedule) { const t = Date.parse(a.schedule); if (!isNaN(t)) pj.schedule = new Date(t).toISOString(); }
  fs.writeFileSync(path.join(dir, 'publish.json'), JSON.stringify(pj, null, 2));

  const r = await validateProject(dir);
  if (!r.ok) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw Object.assign(new Error('校验没过，工程已撤销，改好再交'), { status: 400, text: r.text });
  }
  // 登记计划
  let planOut = '';
  try { planOut = execFileSync(process.execPath, [HUB, 'plan', dir], { cwd: ROOT, timeout: 60000, env: { ...process.env, HUB_NO_WEB: '1' }, encoding: 'utf8' }); } catch (e) { planOut = e.message; }
  // 开跑：没定时（或定时已过）才自动跑；有定时的交给守护进程到点跑
  let ran = false;
  const schedOk = pj.schedule && Date.parse(pj.schedule) > Date.now() + 2 * 3600e3;
  if (a.run && !schedOk) {
    spawn(process.execPath, [HUB, 'run', dir], { cwd: ROOT, detached: true, stdio: 'ignore', env: { ...process.env, HUB_NO_WEB: '1' } }).unref();
    ran = true;
  }
  return { ok: true, id, name: pj.name, dir, text: `${r.text}\n${planOut.trim()}\n${ran ? '已开跑：专用 Chrome 会分批去各平台填写；国内平台填好后等你去点「发布」' : schedOk ? '已登记定时计划，到点守护进程自动跑' : '已登记计划（没开跑）'}` };
}
