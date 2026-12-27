import express from 'express';
import multer from 'multer';
import sharp from 'sharp';
import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

const run = promisify(execFile);
const MAX_MB = Number(process.env.MAX_MB || 100);
const STORE = path.resolve('data/files');
mkdirSync(STORE, { recursive: true });
const db = new DatabaseSync('data/files.db');
db.exec('CREATE TABLE IF NOT EXISTS files(id TEXT PRIMARY KEY,name TEXT,ext TEXT,cat TEXT,size INTEGER,date TEXT,reports INTEGER DEFAULT 0)');

const CATS = {
  Documents: ['pdf','docx','doc','txt','pptx'], Spreadsheets: ['xlsx','xls','csv'],
  Images: ['jpg','jpeg','png','webp','svg'], Audio: ['mp3','wav','m4a','ogg'], Videos: ['mp4','mov','webm']
};
const catOf = e => Object.keys(CATS).find(c => CATS[c].includes(e));
const TARGETS = {
  docx:['pdf','txt'], doc:['pdf','docx','txt'], txt:['pdf','docx'], pdf:['txt','docx'],
  pptx:['pdf'], xlsx:['pdf','csv'], xls:['pdf','xlsx','csv'], csv:['xlsx','pdf'],
  jpg:['png','webp'], jpeg:['png','webp'], png:['jpg','webp'], webp:['jpg','png'], svg:['png','jpg','webp'],
  mp3:['wav','m4a','ogg'], wav:['mp3','m4a','ogg'], m4a:['mp3','wav'], ogg:['mp3','wav'],
  mp4:['webm','mp3','wav'], mov:['mp4','mp3'], webm:['mp4','mp3']
};
// Force the input format so a disguised playlist cannot make ffmpeg read other files
const DEMUX = { mp3:'mp3', wav:'wav', m4a:'mov', ogg:'ogg', mp4:'mov', mov:'mov', webm:'matroska' };
const ffIn = (file, ext) => ['-y','-protocol_whitelist','file','-f',DEMUX[ext],'-i',file];
const extOf = n => path.extname(n).slice(1).toLowerCase();
const fail = (msg, code = 400) => Object.assign(new Error(msg), { code });

async function checkContent(file, ext) {
  const h = await fs.open(file), b = Buffer.alloc(512);
  await h.read(b, 0, 512, 0); await h.close();
  const hex = b.toString('hex', 0, 4);
  const bad = (ext === 'pdf' && b.toString('latin1',0,4) !== '%PDF')
    || (['docx','xlsx','pptx'].includes(ext) && hex !== '504b0304')
    || (['doc','xls'].includes(ext) && hex !== 'd0cf11e0')
    || (['txt','csv'].includes(ext) && b.includes(0));
  if (bad) throw fail('The file content does not match its extension.');
  if (catOf(ext) === 'Images') await sharp(file).metadata().catch(() => { throw fail('This image is damaged or invalid.'); });
}

async function office(input, ext, to, dir) {
  const filter = { txt:'txt:Text', docx:'docx:MS Word 2007 XML' }[to] || to;
  const args = [`-env:UserInstallation=${pathToFileURL(dir + '/profile')}`, '--headless'];
  if (ext === 'pdf') args.push('--infilter=writer_pdf_import');
  if (ext === 'txt') args.push('--infilter=Text (encoded):UTF8');
  await run('soffice', [...args, '--convert-to', filter, '--outdir', dir, input], { timeout: 120000 });
  return path.join(dir, path.parse(input).name + '.' + to);
}

async function convert(input, ext, to, dir) {
  const out = path.join(dir, 'out.' + to);
  if (catOf(ext) === 'Images') {
    let img = sharp(input);
    if (to === 'jpg') img = img.flatten({ background: '#fff' });
    await img.toFormat(to === 'jpg' ? 'jpeg' : to, { quality: 95 }).toFile(out);
  } else if (DEMUX[ext]) {
    await run('ffmpeg', [...ffIn(input, ext), out], { timeout: 600000 });
  } else if (ext === 'pdf' && to === 'txt') {
    await run('pdftotext', ['-layout', input, out], { timeout: 60000 });
  } else return office(input, ext, to, dir);
  return out;
}

let asr;
async function transcribe(input, ext, language, dir) {
  const raw = path.join(dir, 'audio.raw');
  await run('ffmpeg', [...ffIn(input, ext), '-vn','-ac','1','-ar','16000','-f','f32le', raw], { timeout: 600000 });
  const b = await fs.readFile(raw);
  if (!b.length) throw fail('No audio was found in this file.');
  const audio = new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
  if (!asr) {
    const { pipeline } = await import('@huggingface/transformers');
    asr = pipeline('automatic-speech-recognition', process.env.WHISPER || 'Xenova/whisper-base', { dtype: 'q8' })
      .catch(e => { asr = null; throw e; });
  }
  const r = await (await asr)(audio, { language, task: 'transcribe', chunk_length_s: 30, stride_length_s: 5, return_timestamps: true });
  return r.chunks.map(c => ({ start: c.timestamp[0], text: c.text.trim() }));
}

const app = express();
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options':'nosniff', 'Content-Security-Policy':"default-src 'self'; object-src 'none'" });
  next();
});
app.use(express.static('public'));
app.use(express.json({ limit: '2mb' }));

const hits = new Map();
setInterval(() => hits.clear(), 3600000);
const limit = (req, res, next) => {
  const n = (hits.get(req.ip) || 0) + 1; hits.set(req.ip, n);
  n > 60 ? res.status(429).json({ error:'Hourly limit reached. Try again later.' }) : next();
};
const upload = multer({ dest: os.tmpdir(), limits: { fileSize: MAX_MB * 1048576, files: 1 } }).single('file');
let active = 0;

// Each job gets its own temp folder, removed after the response is sent
const job = handler => [limit, upload, async (req, res, next) => {
  let dir, busy = false;
  const clean = async () => {
    if (req.file) await fs.rm(req.file.path, { force: true });
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  };
  try {
    if (!req.file) throw fail('Choose a file first.');
    if (active >= 3) throw fail('The server is busy. Try again in a minute.', 503);
    active++; busy = true;
    const name = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
    const ext = extOf(name);
    if (!catOf(ext)) throw fail(`.${ext} files are not supported.`);
    await checkContent(req.file.path, ext);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ff-'));
    const input = path.join(dir, 'in.' + ext);
    await fs.copyFile(req.file.path, input);
    await handler({ req, res, input, ext, name, dir });
    if (res.writableFinished) await clean(); else res.once('close', clean);
  } catch (e) { await clean(); next(e); }
  finally { if (busy) active--; }
}];

app.post('/api/convert', job(async ({ req, res, input, ext, name, dir }) => {
  const to = req.body.to;
  if (!TARGETS[ext]?.includes(to)) throw fail(`Converting .${ext} to .${to} is not supported.`);
  const out = await convert(input, ext, to, dir);
  await fs.access(out);
  res.download(out, path.parse(name).name + '.' + to);
}));

app.post('/api/transcribe', job(async ({ req, res, input, ext, dir }) => {
  if (!DEMUX[ext]) throw fail('Upload an audio or video file.');
  res.json(await transcribe(input, ext, req.body.language || 'english', dir));
}));

app.post('/api/export', limit, async (req, res, next) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ff-'));
  res.once('close', () => fs.rm(dir, { recursive: true, force: true }));
  try {
    const to = req.body.to === 'pdf' ? 'pdf' : 'docx';
    const input = path.join(dir, 'transcript.txt');
    await fs.writeFile(input, String(req.body.text || ''));
    res.download(await office(input, 'txt', to, dir));
  } catch (e) { next(e); }
});

app.post('/api/files', job(async ({ req, res, input, ext, name }) => {
  if (req.body.public !== 'yes') throw fail('Confirm that this file will be public.');
  const id = randomUUID();
  await fs.copyFile(input, path.join(STORE, id));
  db.prepare('INSERT INTO files(id,name,ext,cat,size,date) VALUES(?,?,?,?,?,?)')
    .run(id, name.slice(0, 180), ext, catOf(ext), req.file.size, new Date().toISOString());
  res.json({ id });
}));

const find = id => {
  const f = db.prepare('SELECT * FROM files WHERE id=? AND reports<3').get(id);
  if (!f) throw fail('File not found.', 404);
  return f;
};
app.get('/api/config', (req, res) => res.json({ targets: TARGETS, maxMb: MAX_MB }));
app.get('/api/files', (req, res) => res.json(db.prepare(
  'SELECT * FROM files WHERE reports<3 AND instr(lower(name),lower(?))>0 AND (?=\'\' OR cat=?) ORDER BY date DESC LIMIT 100'
).all(String(req.query.q || ''), String(req.query.cat || ''), String(req.query.cat || ''))));
app.get('/api/files/:id', (req, res) => res.json(find(req.params.id)));
app.get('/api/files/:id/:mode', (req, res) => {
  const f = find(req.params.id), file = path.join(STORE, f.id);
  const safe = ['jpg','jpeg','png','webp','pdf','mp3','wav','m4a','ogg','mp4','webm','mov'];
  if (req.params.mode === 'preview' && safe.includes(f.ext)) res.type(f.ext).sendFile(file);
  else res.download(file, f.name);
});
const reported = new Set();
app.post('/api/files/:id/report', limit, (req, res) => {
  const key = req.ip + req.params.id;
  if (!reported.has(key)) db.prepare('UPDATE files SET reports=reports+1 WHERE id=?').run(req.params.id);
  reported.add(key); res.json({ ok: true });
});
app.delete('/api/files/:id', async (req, res) => {
  const t = process.env.ADMIN_TOKEN;
  if (!t || req.get('authorization') !== 'Bearer ' + t) return res.sendStatus(403);
  const f = db.prepare('SELECT id FROM files WHERE id=?').get(req.params.id);
  if (f) { await fs.rm(path.join(STORE, f.id), { force: true }); db.prepare('DELETE FROM files WHERE id=?').run(f.id); }
  res.sendStatus(204);
});

app.use((e, req, res, next) => {
  console.error(e);
  const msg = e.code === 'LIMIT_FILE_SIZE' ? `Files must be ${MAX_MB} MB or smaller.`
    : typeof e.code === 'number' && e.code >= 400 ? e.message : 'Processing failed. The file may be damaged or unsupported.';
  res.status(e.code >= 400 && e.code < 600 ? e.code : 500).json({ error: msg });
});
app.listen(process.env.PORT || 3000, () => console.log('FileForge is running'));
