'use strict';
/* Export the environment list to a file, and import it here or on another PC. Projects that aren't on this PC
 * are cloned from their Git remote (the import asks first), or pointed at a folder you choose. */

const ENV_FILE_KIND = 'mc-dev-hub/environments';
const today = () => new Date().toISOString().slice(0, 10);

// ---------- export ----------
$('#exportEnvsBtn').addEventListener('click', () => {
  if (!S.envs.length) return toast('There are no environments to export yet.', true);
  $('#exportList').innerHTML = S.envs.map((e) => `<label class="pick-row">
      <input type="checkbox" value="${h(e.id)}" checked>
      <span class="pick-main"><b>${h(e.name)}</b><span class="mono small-text muted">${h(e.path)}</span></span>
      <span class="muted small-text">${e.launchers.length ? `${e.launchers.length} launcher${e.launchers.length > 1 ? 's' : ''}` : 'no launchers'}</span>
    </label>`).join('');
  $('#exportEnvVars').checked = false;
  $('#exportEnvVarsNote').hidden = true;
  syncExportPicks();
  $('#exportDialog').showModal();
});
function syncExportPicks() {
  const boxes = $$('#exportList input');
  const n = boxes.filter((b) => b.checked).length;
  $('#exportAll').checked = n === boxes.length;
  $('#exportAll').indeterminate = n > 0 && n < boxes.length;
  $('#exportCount').textContent = `${n} of ${boxes.length} chosen`;
  $('#exportGo').disabled = !n;
}
$('#exportList').addEventListener('change', syncExportPicks);
$('#exportAll').addEventListener('change', (ev) => { $$('#exportList input').forEach((b) => { b.checked = ev.target.checked; }); syncExportPicks(); });
$('#exportEnvVars').addEventListener('change', (ev) => { $('#exportEnvVarsNote').hidden = !ev.target.checked; });
$('#exportDialog form').addEventListener('submit', async (ev) => {
  if (ev.submitter?.value !== 'ok') return;
  ev.preventDefault(); // stay open until it's saved (or cancelled in the Save dialog)
  const ids = $$('#exportList input').filter((b) => b.checked).map((b) => b.value);
  const btn = $('#exportGo');
  btn.disabled = true;
  try {
    const doc = await api('POST', '/api/envs/export', { ids, envVars: $('#exportEnvVars').checked });
    const content = JSON.stringify(doc, null, 2);
    const name = `mc-dev-hub-environments-${today()}.json`;
    const r = await api('POST', '/api/save-file', { name, content });
    if (r.cancelled) return;
    if (r.unsupported) { // no Save dialog on this system: download it
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([content], { type: 'application/json' }));
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    }
    $('#exportDialog').close();
    toast(`Exported ${ids.length} environment${ids.length > 1 ? 's' : ''}${r.path ? ` to ${r.path}` : ''}`);
  } catch (err) { fail(err); }
  finally { btn.disabled = false; }
});

// ---------- import ----------
let importRows = []; // { env (from the file), check, dir, pick, state, msg }

$('#importEnvsBtn').addEventListener('click', async () => {
  try {
    const r = await api('POST', '/api/open-env-file');
    if (r.cancelled) return;
    if (r.unsupported) return pickImportFile();
    openImport(r.content, r.path);
  } catch (err) { fail(err); }
});
function pickImportFile() { // systems without the Open dialog: the browser's own file picker
  const inp = document.createElement('input');
  inp.type = 'file';
  inp.accept = '.json,application/json';
  inp.onchange = async () => { const f = inp.files?.[0]; if (f) openImport(await f.text(), f.name); };
  inp.click();
}

async function openImport(text, from) {
  let doc;
  try { doc = JSON.parse(text); } catch { return toast('That file isn\'t an MC Dev Hub environment list (not JSON).', true); }
  if (doc?.kind !== ENV_FILE_KIND || !Array.isArray(doc.environments)) return toast('That file isn\'t an MC Dev Hub environment list.', true);
  if (!doc.environments.length) return toast('That file has no environments in it.', true);
  importRows = doc.environments.map((env) => ({ env, dir: String(env.path || ''), check: null, state: 'checking', msg: '' }));
  $('#importFrom').innerHTML = `From <span class="mono">${h(from || 'the file')}</span>${doc.exportedAt ? `, exported ${h(new Date(doc.exportedAt).toLocaleString())}` : ''}. Choose what to add. Projects that aren't on this PC can be cloned from their Git remote.`;
  $('#importGo').hidden = false;
  $('#importCancel').textContent = 'Cancel';
  renderImport();
  $('#importDialog').showModal();
  await checkImportRows(importRows.map((_, i) => i));
}

/** Asks the server how each chosen folder looks on this PC, then picks a sensible default action. */
async function checkImportRows(indexes) {
  const list = indexes.map((i) => ({ path: importRows[i].dir, git: importRows[i].env.git }));
  let res = [];
  try { res = await api('POST', '/api/envs/import/check', { environments: list }); } catch (err) { fail(err); }
  indexes.forEach((i, k) => {
    const row = importRows[i];
    row.check = res[k] || { found: false };
    row.action = importAction(row);
    row.mismatch = row.action === 'add' && !!row.env.git?.remote && row.check.isRepo && !!row.check.remote && row.check.sameRemote === false;
    // nothing is cloned or fetched unless you choose it: clone rows start unticked, empty repos keep their own remote
    if (row.action === 'fill') row.remoteChoice ||= 'folder';
    if (row.action === 'skip' || row.action === 'locate') row.pick = false;
    else if (row.pick == null) row.pick = row.action !== 'clone';
    row.state = 'ready';
  });
  renderImport();
}
/**
 * What importing this environment means for its folder on this PC:
 *  skip    already in MC Dev Hub
 *  locate  no folder, nothing to clone from: choose where it is
 *  clone   no folder (or an empty one) and a Git remote to clone
 *  fill    an empty repository (only .git): get the files from a remote
 *  add     a folder with the project in it
 */
function importAction(row) {
  const c = row.check, remote = row.env.git?.remote;
  if (c.addedAs) return 'skip';
  if (!c.found) return remote ? 'clone' : 'locate';
  if (c.empty) return remote ? 'clone' : 'add';
  if (c.emptyRepo && remote) return 'fill';
  return 'add';
}

function importRowHtml(row, i) {
  const e = row.env, c = row.check || {}, remote = e.git?.remote, branch = e.git?.branch;
  const n = (e.launchers || []).length;
  const launchers = n ? `${n} launcher${n > 1 ? 's' : ''}` : 'no launchers';
  const repo = (u) => `<span class="mono">${h(u)}</span>`;
  let what, extra = '';
  if (row.state === 'checking' || !row.check) what = '<span class="muted">Checking…</span>';
  else if (c.addedAs) what = `<span class="muted">Already in MC Dev Hub${c.addedAs.name !== e.name ? ` as <b>${h(c.addedAs.name)}</b>` : ''}.</span>`;
  else if (row.action === 'locate') what = '<span class="warn-text">Folder not found, and it has no Git remote to clone from.</span> Select the folder where the project is on this PC.';
  else if (row.action === 'clone') {
    what = `${c.found ? '<span class="warn-text">The folder is empty.</span>' : '<span class="warn-text">Not on this PC.</span>'} Tick it to clone ${repo(remote)}${branch ? ` (branch ${repo(branch)})` : ''} into the folder below and add it with ${launchers}; it's only cloned if you tick it. Or select a folder where the project already is.`;
  } else if (row.action === 'fill') {
    if (c.sameRemote) what = `<span class="warn-text">The folder is an empty Git repository.</span> Its files are fetched from ${repo(remote)}, then it's added with ${launchers}.`;
    else {
      what = `<span class="warn-text">⚠ The folder is an empty Git repository ${c.remote ? `with a different remote: ${repo(c.remote)}` : 'with no remote'}.</span> Which remote should it use?`;
      extra = `<div class="imp-choice">
        <label class="check"><input type="radio" name="rc${i}" data-imp="remote" value="exported" ${row.remoteChoice === 'exported' ? 'checked' : ''}> The exported one, ${repo(remote)}: fetch its files into the folder${branch ? ` (branch ${repo(branch)})` : ''}</label>
        <label class="check"><input type="radio" name="rc${i}" data-imp="remote" value="folder" ${row.remoteChoice === 'folder' ? 'checked' : ''}> This folder's own${c.remote ? `, ${repo(c.remote)}` : ' (none): leave the repository as it is'}</label>
      </div>`;
    }
  } else { // add
    what = `<span class="ok-text">✓ Folder found.</span> Adds it with ${launchers}.`;
    if (row.mismatch) what = `<span class="bad-text">⚠ Not the same project:</span> this folder's Git remote is ${repo(c.remote)}, but the exported environment's is ${repo(remote)}. Importing asks you to confirm, and then it keeps this folder's remote.`;
    else if (remote && c.isRepo && !c.remote) what += ' <span class="warn-text">⚠ Its repository has no remote.</span>';
    else if (remote && !c.isRepo) what += ' <span class="warn-text">⚠ It isn\'t a Git repository here.</span>';
  }
  const done = row.state === 'done', busy = row.state === 'working';
  return `<div class="pick-row import-row ${done ? 'done' : ''}" data-i="${i}">
    <input type="checkbox" data-imp="pick" ${row.pick ? 'checked' : ''} ${c.addedAs || done || busy ? 'disabled' : ''} title="Import this environment">
    <div class="pick-main">
      <div><b>${h(e.name)}</b> ${c.addedAs ? '' : { clone: '<span class="chip">Clone</span>', fill: '<span class="chip">Empty repo</span>', locate: '<span class="chip warn">Select folder</span>' }[row.action] || (row.mismatch ? '<span class="chip danger">Different project</span>' : '')}</div>
      <div class="small-text">${what}</div>
      ${extra}
      ${c.addedAs ? '' : `<div class="row imp-dir">
        <span class="small-text muted">${row.action === 'clone' ? 'Clone into' : 'Folder'}</span>
        <input class="mono" data-imp="dir" value="${h(row.dir)}" spellcheck="false" ${done || busy ? 'disabled' : ''} title="Type a path, or Select folder…">
        <button type="button" class="${row.action === 'locate' ? 'primary' : 'ghost'} small" data-imp="browse" ${done || busy ? 'disabled' : ''}>Select folder…</button>
      </div>`}
      ${row.msg ? `<div class="small-text imp-msg ${row.state === 'error' ? 'bad-text' : row.state === 'done' ? 'ok-text' : 'muted'}">${h(row.msg)}</div>` : ''}
    </div>
  </div>`;
}
function renderImport() {
  $('#importList').innerHTML = importRows.map(importRowHtml).join('');
  const usable = importRows.filter((r) => !r.check?.addedAs && r.state !== 'done');
  const picked = usable.filter((r) => r.pick);
  const clones = picked.filter((r) => r.action === 'clone').length;
  const forAll = importRows.filter(allable); // what the All box covers (not clones)
  const allPicked = forAll.filter((r) => r.pick).length;
  $('#importAll').checked = forAll.length > 0 && allPicked === forAll.length;
  $('#importAll').indeterminate = allPicked > 0 && allPicked < forAll.length;
  $('#importAll').disabled = !forAll.length;
  $('#importCount').textContent = `${picked.length} of ${importRows.length} chosen${clones ? ` · ${clones} to clone` : ''}`;
  $('#importGo').textContent = clones ? `Import (clone ${clones})` : 'Import';
  $('#importGo').disabled = !picked.length || importRows.some((r) => r.state === 'working' || r.state === 'checking');
}

$('#importList').addEventListener('change', (ev) => {
  const rowEl = ev.target.closest('[data-i]');
  if (!rowEl) return;
  const row = importRows[+rowEl.dataset.i];
  if (ev.target.dataset.imp === 'pick') {
    if (ev.target.checked && row.action === 'locate') { ev.target.checked = false; return toast('Choose the folder first: Browse… or type its path.', true); }
    row.pick = ev.target.checked;
    renderImport();
  }
  if (ev.target.dataset.imp === 'dir') setImportDir(+rowEl.dataset.i, ev.target.value.trim());
  if (ev.target.dataset.imp === 'remote') { row.remoteChoice = ev.target.value; renderImport(); }
});
$('#importList').addEventListener('click', async (ev) => {
  const b = ev.target.closest('[data-imp="browse"]');
  if (!b) return;
  const i = +b.closest('[data-i]').dataset.i;
  try {
    const p = await pickFolder(importRows[i].dir);
    if (p) setImportDir(i, p);
  } catch (err) { fail(err); }
});
async function setImportDir(i, dir) {
  const row = importRows[i];
  row.dir = dir;
  row.state = 'checking';
  row.pick = null; // a new folder: the check decides again
  renderImport();
  await checkImportRows([i]);
}
$('#importAll').addEventListener('change', (ev) => {
  // All never ticks a clone: cloning is chosen row by row
  for (const r of importRows) if (allable(r)) r.pick = ev.target.checked;
  renderImport();
});
const allable = (r) => !r.check?.addedAs && r.state !== 'done' && r.action !== 'locate' && r.action !== 'clone';

$('#importDialog form').addEventListener('submit', async (ev) => {
  if (ev.submitter?.value !== 'ok') return;
  ev.preventDefault(); // stays open: each environment shows how it went
  // a folder that holds a different project: confirm each one, or leave it out of this import
  for (const r of importRows.filter((x) => x.pick && x.mismatch && x.state !== 'done')) {
    const ok = await confirmBox({
      title: `"${r.env.name}" isn't the same project`,
      text: `The folder ${r.dir}\nis a Git repository of ${r.check.remote},\nbut the exported environment is ${r.env.git.remote}.\n\nImport it into this folder anyway? It keeps the folder's own remote (${r.check.remote}).`,
      ok: 'Import anyway', danger: true,
    });
    if (ok !== 'ok') { r.pick = false; r.msg = 'Left out: not the same project.'; }
  }
  renderImport();
  const todo = importRows.filter((r) => r.pick && !r.check?.addedAs && r.state !== 'done');
  if (!todo.length) return;
  const clones = todo.filter((r) => r.action === 'clone');
  if (clones.length) {
    const ok = await confirmBox({
      title: `Clone ${clones.length} repositor${clones.length > 1 ? 'ies' : 'y'}?`,
      text: clones.map((r) => `${r.env.git.remote}\n  → ${r.dir}`).join('\n\n') + '\n\nGit may ask you to sign in (in its own window) for private repositories.',
      ok: 'Clone and import',
    });
    if (ok !== 'ok') return;
  }
  $('#importGo').disabled = true;
  let added = 0;
  for (const row of todo) {
    const set = (state, msg) => { row.state = state; row.msg = msg; renderImport(); };
    try {
      if (row.action === 'clone') {
        set('working', `Cloning ${row.env.git.remote}…`);
        const c = await api('POST', '/api/git/clone', { url: row.env.git.remote, dir: row.dir, branch: row.env.git.branch });
        if (!c.ok) { set('error', `Clone failed: ${(c.steps?.[0]?.stderr || '').trim().split('\n').filter(Boolean).pop() || 'git clone failed'}`); continue; }
      } else if (row.action === 'fill' && row.remoteChoice !== 'folder') {
        set('working', `Fetching the files from ${row.env.git.remote}…`);
        const f = await api('POST', '/api/git/fill', { dir: row.dir, url: row.env.git.remote, branch: row.env.git.branch });
        const bad = f.steps?.find((s) => !s.ok);
        if (!f.ok) { set('error', `Couldn't get the files: ${(bad?.stderr || '').trim().split('\n').filter(Boolean).pop() || 'git failed'}`); continue; }
      } else set('working', 'Adding…');
      await api('POST', '/api/envs/import', { environment: { ...row.env, path: row.dir } });
      added++;
      set('done', row.action === 'clone' ? '✓ Cloned and added.' : row.action === 'fill' && row.remoteChoice !== 'folder' ? '✓ Files fetched and added.' : '✓ Added.');
    } catch (err) { set('error', err.message); }
  }
  await loadState();
  // anything left (e.g. a project whose folder you still have to choose) can be imported in another go
  const left = importRows.some((r) => !r.check?.addedAs && r.state !== 'done');
  $('#importGo').hidden = !left;
  $('#importCancel').textContent = 'Close';
  renderImport();
  const failed = todo.length - added;
  toast(`Imported ${added} environment${added === 1 ? '' : 's'}${failed ? ` · ${failed} didn't work, see the list` : ''}`, !!failed);
});
