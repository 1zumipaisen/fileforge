const app = document.querySelector('#app');
let config;
const $ = s => app.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const size = n => n < 1048576 ? `${Math.ceil(n/1024)} KB` : `${(n/1048576).toFixed(1)} MB`;
const clock = s => new Date((s || 0) * 1000).toISOString().slice(11, 19);

function send(url, form, bar) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('POST', url); x.responseType = 'blob';
    bar.hidden = false; bar.value = 0;
    x.upload.onprogress = e => { if (e.lengthComputable) bar.value = e.loaded / e.total; };
    x.upload.onload = () => bar.removeAttribute('value');
    x.onload = async () => {
      bar.hidden = true;
      if (x.status < 300) return resolve(x.response);
      try { reject(Error(JSON.parse(await x.response.text()).error)); } catch { reject(Error('Request failed.')); }
    };
    x.onerror = () => { bar.hidden = true; reject(Error('Connection lost. Try again.')); };
    x.send(form);
  });
}
function save(blob, name, link) {
  link.href = URL.createObjectURL(blob); link.download = name; link.hidden = false;
}

function tool(el, extra, label, onFile, onRun) {
  el.innerHTML = `<form class="card"><label class="drop">Drop a file here or choose one<br><small>Up to ${config.maxMb} MB</small><br><input type="file" required></label>
    <p class="info"></p><div class="row">${extra}<button>${label}</button></div><progress max="1" hidden></progress><p role="status"></p></form><div class="out"></div>`;
  const form = el.querySelector('form'), input = form.querySelector('[type=file]'), drop = form.querySelector('.drop');
  const status = form.querySelector('[role=status]'), button = form.querySelector('button');
  const picked = () => {
    const f = input.files[0]; if (!f) return;
    form.querySelector('.info').textContent = `${f.name}, ${size(f.size)}`;
    status.textContent = ''; onFile?.(f, form);
  };
  input.onchange = picked;
  drop.ondragover = e => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = e => { e.preventDefault(); drop.classList.remove('over'); input.files = e.dataTransfer.files; picked(); };
  form.onsubmit = async e => {
    e.preventDefault(); button.disabled = true; status.textContent = 'Working. Large files can take a few minutes.';
    const data = new FormData(form); data.set('file', input.files[0]);
    try { await onRun(data, form.querySelector('progress'), el.querySelector('.out'), input.files[0]); status.textContent = 'Done.'; }
    catch (err) { status.textContent = err.message; }
    button.disabled = false;
  };
}

const converter = el => tool(el, '<label>Convert to <select name="to" required></select></label>', 'Convert file',
  (f, form) => {
    const ext = f.name.split('.').pop().toLowerCase(), list = config.targets[ext] || [];
    form.to.innerHTML = list.map(t => `<option value="${t}">${t.toUpperCase()}</option>`).join('');
    if (!list.length) form.querySelector('[role=status]').textContent = `.${ext} files can't be converted.`;
  },
  async (data, bar, out, file) => {
    const to = data.get('to'), blob = await send('/api/convert', data, bar);
    out.innerHTML = '<a class="button">Download converted file</a>';
    save(blob, file.name.replace(/\.[^.]+$/, '') + '.' + to, out.firstChild);
  });

const transcriber = el => tool(el,
  `<label>Spoken language <select name="language">${['english','tagalog','spanish','french','german','japanese','korean','chinese','arabic','hindi']
    .map(l => `<option value="${l}">${l[0].toUpperCase() + l.slice(1)}</option>`).join('')}</select></label>`,
  'Transcribe', null,
  async (data, bar, out) => {
    const parts = JSON.parse(await (await send('/api/transcribe', data, bar)).text());
    out.innerHTML = `<div class="card"><p>Check the text, especially where there is music.</p><textarea aria-label="Transcript"></textarea>
      <div class="row"><button data-a="copy">Copy</button><button data-a="txt">TXT</button><button data-a="docx">DOCX</button><button data-a="pdf">PDF</button><a class="button" hidden>Save file</a></div></div>`;
    const area = out.querySelector('textarea'), link = out.querySelector('a');
    area.value = parts.map(p => `[${clock(p.start)}] ${p.text}`).join('\n\n');
    out.querySelectorAll('button').forEach(b => b.onclick = async () => {
      const a = b.dataset.a;
      if (a === 'copy') { await navigator.clipboard.writeText(area.value); b.textContent = 'Copied'; return; }
      if (a === 'txt') return save(new Blob([area.value]), 'transcript.txt', link);
      const r = await fetch('/api/export', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ to: a, text: area.value }) });
      if (r.ok) save(await r.blob(), 'transcript.' + a, link); else alert('Export failed. Try TXT instead.');
    });
  });

const cards = list => list.length ? `<div class="grid">${list.map(f =>
  `<a class="card" href="#file/${f.id}">${esc(f.name)}<br><small>${f.ext.toUpperCase()}, ${size(f.size)}, ${new Date(f.date).toLocaleDateString()}</small></a>`).join('')}</div>`
  : '<p>No files found. Share one from Explore files.</p>';

const pages = {
  async home() {
    const groups = { Documents:'PDF DOCX DOC TXT PPTX', Spreadsheets:'XLSX XLS CSV', Images:'JPG PNG WEBP SVG', 'Audio and video':'MP3 WAV M4A OGG MP4 MOV WEBM' };
    app.innerHTML = `<section class="hero"><div><h1>Every file, in the format you need</h1><p>Convert, transcribe and share. No account needed.</p>
      <div class="row actions"><a class="button ghost" href="#transcribe">Video to text</a><a class="button ghost" href="#explore">Explore files</a></div></div><div id="tool"></div></section>
      <div class="features">${[['convert','Convert files','Documents, images, audio and video.'],['transcribe','Speech to text','Timestamped transcripts you can edit and export.'],['explore','Share publicly','Upload a file for anyone to find and download.']]
        .map(([h,t,d]) => `<a class="card" href="#${h}"><strong>${t}</strong><br><small>${d}</small></a>`).join('')}</div>
      <h2>Supported formats</h2><div class="features">${Object.entries(groups).map(([n,l]) => `<div class="card formats"><strong>${n}</strong><div class="chips">${l.split(' ').map(t => `<span>${t}</span>`).join('')}</div></div>`).join('')}</div>
      <h2>Recently shared</h2><div id="recent"></div>`;
    converter($('#tool'));
    const list = await (await fetch('/api/files')).json();
    if ($('#recent')) $('#recent').innerHTML = cards(list.slice(0, 6));
  },
  convert() { app.innerHTML = '<h1>File converter</h1><div id="tool"></div>'; converter($('#tool')); },
  transcribe() { app.innerHTML = '<h1>Video and audio to text</h1><div id="tool"></div>'; transcriber($('#tool')); },
  explore() {
    app.innerHTML = `<h1>Explore files</h1><p>Everything shared here is public. Don't upload private or personal documents.</p><div id="tool"></div>
      <div class="row"><input id="q" type="search" placeholder="Search by name" aria-label="Search by name"><select id="cat" aria-label="Category"><option value="">All categories</option>${['Documents','Images','Videos','Audio','Spreadsheets'].map(c => `<option>${c}</option>`).join('')}</select></div><div id="list"></div>`;
    const load = async () => {
      const list = await (await fetch('/api/files?' + new URLSearchParams({ q: $('#q').value, cat: $('#cat').value }))).json();
      if ($('#list')) $('#list').innerHTML = cards(list);
    };
    tool($('#tool'), '<label><input type="checkbox" name="public" value="yes" required> Anyone can see and download this file</label>', 'Share publicly', null,
      async (data, bar) => { await send('/api/files', data, bar); load(); });
    $('#q').oninput = load; $('#cat').onchange = load; load();
  },
  async file(id) {
    const r = await fetch('/api/files/' + encodeURIComponent(id));
    if (!r.ok) { app.innerHTML = '<h1>File not found</h1><a href="#explore">Back to Explore files</a>'; return; }
    const f = await r.json(), src = `/api/files/${f.id}/preview`;
    const view = f.ext === 'svg' ? '' : f.cat === 'Images' ? `<img class="preview" src="${src}" alt="">`
      : f.cat === 'Audio' ? `<audio controls src="${src}"></audio>` : f.cat === 'Videos' ? `<video class="preview" controls src="${src}"></video>`
      : f.ext === 'pdf' ? `<iframe class="preview" src="${src}" title="PDF preview"></iframe>` : '';
    app.innerHTML = `<h1>File details</h1><div class="card"><h2>${esc(f.name)}</h2><p>${f.cat}, ${f.ext.toUpperCase()}, ${size(f.size)}, uploaded ${new Date(f.date).toLocaleString()}</p>
      ${view || '<p>No preview for this format.</p>'}<div class="row"><a class="button" href="/api/files/${f.id}/download">Download</a><button id="report">Report file</button></div></div>`;
    $('#report').onclick = async e => { const b = e.target; const x = await fetch(`/api/files/${f.id}/report`, { method:'POST' }); b.textContent = x.ok ? 'Reported' : 'Try again later'; };
  }
};
const text = {
  about: ['About', 'FileForge converts files, turns speech into text and shares files publicly, with no account.'],
  privacy: ['Privacy Policy', 'Conversion and transcription uploads are temporary and deleted after processing. Files you share publicly are stored and visible to everyone. IP addresses are used briefly to limit abuse.'],
  terms: ['Terms of Service', 'Only upload files you have the right to share. No illegal, harmful or private material. Files may be removed at any time.'],
  contact: ['Contact', 'Add your contact email here, including where to send removal requests.']
};
async function route() {
  const [page, id] = (location.hash.slice(1) || 'home').split('/');
  document.querySelectorAll('nav a').forEach(a => a.toggleAttribute('aria-current', a.hash === '#' + page));
  try {
    config ||= await (await fetch('/api/config')).json();
    if (text[page]) app.innerHTML = `<h1>${text[page][0]}</h1><p>${text[page][1]}</p>`;
    else await (pages[page] || pages.home)(id);
  } catch { app.innerHTML = '<p>The server could not be reached. Reload the page.</p>'; }
}
addEventListener('hashchange', route);
route();
