// Thin wrapper around the git CLI for the Git tab.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { adoptGit } from './system.js';

function git(cwd, args, timeout = 120000) {
  return new Promise((resolve) => {
    execFile('git', args, {
      cwd, timeout, windowsHide: true, maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || ''), missing: err?.code === 'ENOENT' });
    });
  });
}

// git@github.com:me/repo.git | ssh://git@host:22/me/repo.git | https://user@host/me/repo.git -> https://host/me/repo
export function webUrl(url) {
  if (!url) return '';
  let m = url.match(/^[\w.-]+@([^:/]+):(?!\d+\/)(.+?)(?:\.git)?\/?$/);
  if (m) return `https://${m[1]}/${m[2]}`;
  m = url.match(/^(?:ssh|git|https?):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/);
  if (m) return `https://${m[1]}/${m[2]}`;
  return '';
}

function parseStatus(out) {
  const entries = out.split('\0');
  const head = { branch: '', upstream: '', ahead: 0, behind: 0, detached: false, noCommits: false };
  const files = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e) continue;
    if (e.startsWith('## ')) {
      const h = e.slice(3);
      let m;
      if ((m = h.match(/^No commits yet on (.+)$/))) { head.branch = m[1]; head.noCommits = true; continue; }
      if (h.startsWith('HEAD (no branch)')) { head.detached = true; head.branch = 'HEAD'; continue; }
      m = h.match(/^(.+?)(?:\.\.\.(\S+))?(?: \[(.+)\])?$/);
      if (m) {
        head.branch = m[1];
        head.upstream = m[2] || '';
        const info = m[3] || '';
        head.ahead = +(info.match(/ahead (\d+)/)?.[1] || 0);
        head.behind = +(info.match(/behind (\d+)/)?.[1] || 0);
        head.gone = /gone/.test(info);
      }
      continue;
    }
    const x = e[0], y = e[1], p = e.slice(3);
    let from = '';
    if (x === 'R' || x === 'C') { from = entries[++i] || ''; }
    // unmerged (a merge conflict): UU, AA, DD, AU, UA, DU, UD
    const conflict = x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D');
    files.push({ x, y, path: p, from, conflict, staged: !conflict && x !== ' ' && x !== '?', unstaged: !conflict && y !== ' ', untracked: x === '?' });
  }
  return { head, files };
}

export async function info(cwd) {
  let probe = await git(cwd, ['rev-parse', '--show-toplevel']);
  if (probe.missing && await adoptGit()) probe = await git(cwd, ['rev-parse', '--show-toplevel']); // installed since the hub started
  if (probe.missing) return { isRepo: false, gitMissing: true };
  if (!probe.ok) return { isRepo: false };
  const [status, remotes, log, branches, remoteBranches, stash, uname, uemail, mergeHead] = await Promise.all([
    git(cwd, ['status', '--porcelain=v1', '-b', '-z', '-uall']),
    git(cwd, ['remote', '-v']),
    git(cwd, ['log', '-n', '25', '--pretty=format:%H%x1f%h%x1f%an%x1f%ar%x1f%aI%x1f%s%x1f%D%x1e']),
    git(cwd, ['branch', '--format=%(refname:short)']),
    git(cwd, ['branch', '-r', '--format=%(refname:short)']),
    git(cwd, ['stash', 'list', '--format=%gd%x1f%s']),
    git(cwd, ['config', 'user.name']),
    git(cwd, ['config', 'user.email']),
    git(cwd, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']), // a merge (or pull) stopped half-way
  ]);

  const { head, files } = parseStatus(status.stdout);
  let merging = null;
  if (mergeHead.ok && mergeHead.stdout.trim()) {
    const msg = (await git(cwd, ['rev-parse', '--git-path', 'MERGE_MSG'])).stdout.trim();
    let subject = '';
    try { subject = fs.readFileSync(path.resolve(probe.stdout.trim(), msg), 'utf8').split(/\r?\n/)[0]; } catch { /* no message file */ }
    merging = { subject, conflicts: files.filter((f) => f.conflict).length };
  }
  const remoteMap = {};
  for (const line of remotes.stdout.split(/\r?\n/)) {
    const m = line.match(/^(\S+)\s+(\S+)\s+\((fetch|push)\)$/);
    if (!m) continue;
    const r = (remoteMap[m[1]] ||= { name: m[1], fetchUrl: '', pushUrl: '' });
    r[m[3] === 'fetch' ? 'fetchUrl' : 'pushUrl'] = m[2];
  }
  const remoteList = Object.values(remoteMap).map((r) => ({ ...r, webUrl: webUrl(r.fetchUrl || r.pushUrl) }));
  remoteList.sort((a, b) => (a.name === 'origin' ? -1 : b.name === 'origin' ? 1 : a.name.localeCompare(b.name)));

  const commits = log.stdout.split('\x1e').map((s) => s.replace(/^\s+/, '')).filter(Boolean).map((s) => {
    const [hash, short, author, rel, date, subject, refs] = s.split('\x1f');
    return { hash, short, author, rel, date, subject, refs };
  });
  const local = branches.stdout.split(/\r?\n/).filter(Boolean);
  const remoteRefs = remoteBranches.stdout.split(/\r?\n/).filter((rb) => rb.includes('/') && !rb.endsWith('/HEAD'));
  const remoteOnly = [];
  for (const rb of remoteBranches.stdout.split(/\r?\n/).filter(Boolean)) {
    const slash = rb.indexOf('/');
    if (slash < 0) continue; // the bare "origin" HEAD entry
    const name = rb.slice(slash + 1);
    if (name === 'HEAD' || local.includes(name) || remoteOnly.includes(name)) continue;
    remoteOnly.push(name);
  }

  return {
    isRepo: true,
    root: probe.stdout.trim(),
    head,
    files,
    remotes: remoteList,
    commits,
    branches: local,
    remoteBranches: remoteOnly,
    remoteRefs, // as of the last fetch
    merging, // { subject, conflicts } while a merge waits to be finished or aborted
    stashes: stash.stdout.split(/\r?\n/).filter(Boolean).map((s) => { const [ref, msg] = s.split('\x1f'); return { ref, msg }; }),
    user: { name: uname.stdout.trim(), email: uemail.stdout.trim() },
  };
}

// Files whose contents stay hidden in the diff view until asked for (keys, passwords, tokens)
const SECRET_FILE_RE = /(^|\/)(\.env(\..*)?|id_rsa[^/]*|[^/]*\.(pem|key|pfx|p12|keystore))$|(^|\/)secrets\//i;
const MAX_DIFF_BYTES = 2 * 1024 * 1024;

/**
 * One file's changes as a unified diff, for the before/after view.
 * staged: HEAD vs index; otherwise index vs working tree; untracked: the whole file as added.
 * full: the whole file as context, not just 3 lines around each change.
 * -> { path, from, diff, binary, tooLarge, secret, untracked, staged }
 */
export async function fileDiff(cwd, { path: file, from: oldPath = '', staged = false, untracked = false, full = false, reveal = false }) {
  const top = (await git(cwd, ['rev-parse', '--show-toplevel'])).stdout.trim(); // status paths are relative to the repo root
  if (!top) throw Object.assign(new Error('Not a git repository'), { status: 400 });
  const rel = String(file || '').replace(/\\/g, '/');
  if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) throw Object.assign(new Error('Bad file path'), { status: 400 });
  const base = { path: rel, from: '', diff: '', binary: false, tooLarge: false, secret: false, untracked, staged };
  if (SECRET_FILE_RE.test(rel) && !reveal) return { ...base, secret: true };

  if (untracked) {
    const fs = await import('node:fs');
    const pathMod = await import('node:path');
    const abs = pathMod.resolve(top, rel);
    if (!abs.toLowerCase().startsWith(pathMod.resolve(top).toLowerCase() + pathMod.sep)) throw Object.assign(new Error('Bad file path'), { status: 400 });
    let st;
    try { st = fs.statSync(abs); } catch { throw Object.assign(new Error('The file is gone'), { status: 404 }); }
    if (!st.isFile()) return { ...base, binary: true };
    if (st.size > MAX_DIFF_BYTES) return { ...base, tooLarge: true };
    const buf = fs.readFileSync(abs);
    if (buf.includes(0)) return { ...base, binary: true };
    const lines = buf.toString('utf8').replace(/\r\n/g, '\n').split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    const diff = `@@ -0,0 +1,${lines.length} @@\n` + lines.map((l) => '+' + l).join('\n');
    return { ...base, diff: lines.length ? diff : '' };
  }

  // a rename needs both names in the pathspec, or git sees only a new file
  const from = String(oldPath || '').replace(/\\/g, '/');
  const paths = from && !from.startsWith('/') && !from.split('/').includes('..') ? [from, rel] : [rel];
  const args = ['-c', 'core.quotepath=off', 'diff', '--no-color', '--no-ext-diff', '-M', full ? '-U100000' : '-U3', ...(staged ? ['--cached'] : []), '--', ...paths];
  const r = await git(top, args, 30000);
  if (!r.ok) throw Object.assign(new Error((r.stderr || 'git diff failed').trim().split('\n').pop()), { status: 500 });
  let out = r.stdout;
  if (out.length > MAX_DIFF_BYTES) return { ...base, tooLarge: true };
  if (/^Binary files .* differ$/m.test(out)) return { ...base, binary: true };
  const renamedFrom = (out.match(/^rename from (.+)$/m) || [])[1] || '';
  const similarity = +((out.match(/^similarity index (\d+)%$/m) || [])[1] || 0);
  const at = out.indexOf('\n@@');
  out = at >= 0 ? out.slice(at + 1) : ''; // drop the header (diff --git, index, ---/+++ lines); keep the hunks
  return { ...base, from: renamedFrom, similarity, diff: out.replace(/\r(?=\n)/g, '') };
}

/** For the environment list file: the folder's remote (origin, else the first one) and current branch. null if not a repo. */
export async function remoteInfo(cwd) {
  const top = await git(cwd, ['rev-parse', '--show-toplevel']);
  if (!top.ok) return null;
  const [remotes, branch] = await Promise.all([git(cwd, ['remote']), git(cwd, ['branch', '--show-current'])]);
  const names = remotes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const name = names.includes('origin') ? 'origin' : names[0];
  const url = name ? (await git(cwd, ['remote', 'get-url', name])).stdout.trim() : '';
  return { remote: url || null, branch: branch.stdout.trim() || null };
}

/** A repository address git can clone: https://, ssh://, git://, file://, user@host:path, or a repository on a disk path. Never something read as an option. */
export const CLONE_URL_RE = /^(?:(?:https?|ssh|git|file):\/\/\S+|[\w.-]+@[\w.-]+:\S+|[A-Za-z]:[\\/].*|\/.+)$/i;
/** Two remote addresses for the same repository? (https vs ssh forms of one GitHub repo match; disk paths compare as paths) */
const sameUrl = (a, b) => {
  if (!a || !b) return false;
  const key = (u) => (webUrl(u) || u).replace(/\\/g, '/').replace(/\.git\/?$|\/+$/i, '').toLowerCase();
  return key(a) === key(b);
};

/**
 * Clones a repository into dir (which must not exist yet, or be empty), on the given branch if it exists there.
 * -> { ok, steps }
 */
export async function clone(url, dir, branch) {
  const u = String(url || '').trim();
  if (!CLONE_URL_RE.test(u)) throw Object.assign(new Error(`Not a repository address git can clone: ${u}`), { status: 400 });
  const target = path.resolve(String(dir || ''));
  if (fs.existsSync(target) && fs.readdirSync(target).length) throw Object.assign(new Error(`${target} already exists and isn't empty`), { status: 409 });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const args = ['clone', ...(branch && /^[\w./-]+$/.test(branch) ? ['--branch', branch] : []), '--', u, target];
  let r = await git(path.dirname(target), args, 30 * 60 * 1000);
  // that branch may not exist on the remote any more: clone its default branch instead
  if (!r.ok && branch && /Remote branch .* not found/i.test(r.stderr)) r = await git(path.dirname(target), ['clone', '--', u, target], 30 * 60 * 1000);
  return { ok: r.ok, steps: [{ cmd: `git clone ${u} "${target}"`, ...r }] };
}

/**
 * How an imported environment's folder looks on this PC.
 * -> { found: false } | { found, empty (nothing in it), emptyRepo (only a .git, no commits), isRepo, remote, sameRemote }
 */
export async function importCheck(dir, remote) {
  let names = null;
  try { if (fs.statSync(dir).isDirectory()) names = fs.readdirSync(dir); } catch { /* missing */ }
  if (!names) return { found: false };
  const info = names.includes('.git') ? await remoteInfo(dir) : null;
  const onlyGit = names.length === 1 && names[0] === '.git';
  const noCommits = info ? !(await git(dir, ['rev-parse', '--verify', '-q', 'HEAD'])).ok : false;
  return {
    found: true,
    empty: names.length === 0,
    emptyRepo: !!info && onlyGit && noCommits,
    isRepo: !!info,
    remote: info?.remote || null,
    sameRemote: remote && info ? sameUrl(info.remote, remote) : null,
  };
}

/**
 * An empty repository (only .git, no commits) gets its files from a remote: origin is set to url, fetched, and the
 * branch checked out (the remote's default branch if that one isn't there). -> { ok, steps }
 */
export async function fillEmptyRepo(dir, url, branch) {
  const u = String(url || '').trim();
  if (!CLONE_URL_RE.test(u)) throw Object.assign(new Error(`Not a repository address git can fetch: ${u}`), { status: 400 });
  const c = await importCheck(dir, u);
  if (!c.emptyRepo) throw Object.assign(new Error(`${dir} isn't an empty repository any more`), { status: 409 });
  const steps = [];
  const run1 = async (args, timeout) => { const r = await git(dir, args, timeout); steps.push({ cmd: 'git ' + args.join(' '), ...r }); return r; };
  const has = (await git(dir, ['remote'])).stdout.split(/\r?\n/).includes('origin');
  if (!(await run1(has ? ['remote', 'set-url', 'origin', u] : ['remote', 'add', 'origin', u])).ok) return { ok: false, steps };
  if (!(await run1(['fetch', 'origin'], 30 * 60 * 1000)).ok) return { ok: false, steps };
  let b = branch && /^[\w./-]+$/.test(branch) && (await git(dir, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${branch}`])).ok ? branch : '';
  if (!b) { // the remote's default branch
    await git(dir, ['remote', 'set-head', 'origin', '--auto']);
    b = (await git(dir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).stdout.trim().replace(/^origin\//, '');
  }
  if (!b) { steps.push({ cmd: 'git checkout', ok: false, code: 1, stdout: '', stderr: 'The remote has no branches to check out' }); return { ok: false, steps }; }
  const co = await run1(['checkout', '-B', b, '--track', `origin/${b}`]);
  return { ok: co.ok, steps };
}

// Splits `commit -m "a b"` into ['commit', '-m', 'a b']
export function splitArgs(s) {
  const out = [];
  let cur = '', q = null, any = false;
  for (const ch of String(s)) {
    if (q) { if (ch === q) q = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; any = true; continue; }
    if (/\s/.test(ch)) { if (cur || any) { out.push(cur); cur = ''; any = false; } continue; }
    cur += ch;
  }
  if (cur || any) out.push(cur);
  return out;
}

const NAME_RE = /^(?!-)[^\s~^:?*[\\]+$/;
const REMOTE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export async function action(cwd, body) {
  const a = body.action;
  const steps = [];
  const exec = async (args, timeout) => {
    const r = await git(cwd, args, timeout);
    steps.push({ cmd: 'git ' + args.map((x) => (/\s/.test(x) ? `"${x}"` : x)).join(' '), ...r });
    return r;
  };

  switch (a) {
    case 'fetch': await exec(['fetch', '--all', '--prune']); break;
    case 'pull': {
      // the current branch's own copy on the remote, into the local branch
      const st = await info(cwd);
      if (!st.head?.upstream) throw Object.assign(new Error(`${st.head?.branch || 'This branch'} isn't on the remote yet, so there's nothing to pull. Push publishes it.`), { status: 400 });
      if (st.head.gone) throw Object.assign(new Error(`${st.head.upstream} was deleted on the remote, so there's nothing to pull.`), { status: 400 });
      await exec(['pull', '--no-edit']);
      break;
    }
    case 'merge': {
      // another branch (local, or remote like origin/main) into the current one
      const ref = String(body.branch || '').trim();
      if (!NAME_RE.test(ref)) throw Object.assign(new Error('Pick a branch to merge'), { status: 400 });
      const st = await info(cwd);
      if (st.merging) throw Object.assign(new Error('A merge is already in progress: finish or abort it first.'), { status: 409 });
      if (ref === st.head.branch) throw Object.assign(new Error('That is the branch you are on. Pick another one to merge into it.'), { status: 400 });
      const remote = (st.remotes || []).find((r) => ref.startsWith(r.name + '/'));
      if (remote) { // bring the remote branch up to date first
        const f = await exec(['fetch', remote.name, ref.slice(remote.name.length + 1)]);
        if (!f.ok) break;
      }
      await exec(['merge', '--no-edit', ref]);
      break;
    }
    case 'mergeAbort': await exec(['merge', '--abort']); break;
    case 'mergeFinish': {
      const st = await info(cwd);
      if (!st.merging) throw Object.assign(new Error('No merge in progress'), { status: 400 });
      if (st.merging.conflicts) throw Object.assign(new Error(`Resolve the ${st.merging.conflicts} conflicted file${st.merging.conflicts > 1 ? 's' : ''} first: fix them in your editor, then stage them with +.`), { status: 400 });
      await exec(['commit', '--no-edit']);
      break;
    }
    case 'push': {
      const st = await info(cwd);
      const hd = st.head || {};
      if (!hd.branch || hd.detached) throw Object.assign(new Error('You are not on a branch, so there is nothing to push.'), { status: 400 });
      // tracked as "<remote>/<same name>": a plain push. Otherwise (not published yet, its remote branch was deleted,
      // or it tracks a branch with another name, e.g. the one it was created from) publish it under its own name.
      const names = (st.remotes || []).map((r) => r.name);
      const upRemote = hd.upstream ? names.find((n) => hd.upstream.startsWith(n + '/')) : null;
      const sameName = upRemote && hd.upstream.slice(upRemote.length + 1) === hd.branch;
      if (hd.upstream && !hd.gone && sameName) await exec(['push']);
      else {
        const remote = upRemote || (names.includes('origin') ? 'origin' : names[0]);
        if (!remote) throw Object.assign(new Error('No remote configured. Add one with: remote add origin <url>'), { status: 400 });
        await exec(['push', '-u', remote, `HEAD:refs/heads/${hd.branch}`]);
      }
      break;
    }
    case 'commit': {
      const msg = String(body.message || '').trim();
      if (!msg) throw Object.assign(new Error('Write a commit message first'), { status: 400 });
      if (body.stageAll) { const r = await exec(['add', '-A']); if (!r.ok) break; }
      const r = await exec(['commit', '-m', msg]);
      if (r.ok && body.push) return { steps: [...steps, ...(await action(cwd, { action: 'push' })).steps] };
      break;
    }
    case 'stage': await exec(['add', '--', String(body.path)]); break;
    case 'unstage': await exec(['restore', '--staged', '--', String(body.path)]); break;
    case 'stageAll': await exec(['add', '-A']); break;
    case 'unstageAll': await exec(['reset', '-q']); break;
    case 'switch': {
      const b = String(body.branch || '');
      if (!NAME_RE.test(b)) throw Object.assign(new Error('Invalid branch name'), { status: 400 });
      if (body.mode === 'stash') { // put uncommitted changes (new files too) aside, then switch
        const cur = (await git(cwd, ['branch', '--show-current'])).stdout.trim() || 'HEAD';
        const s = await exec(['stash', 'push', '-u', '-m', `MC Dev Hub: changes on ${cur} before switching to ${b}`]);
        if (s.ok) await exec(['switch', b]);
        break;
      }
      if (body.mode === 'merge') { await exec(['switch', '--merge', b]); break; } // carry the changes over, merging them
      const r = await exec(['switch', b]);
      const text = `${r.stderr}\n${r.stdout}`;
      if (!r.ok && /would be overwritten by (checkout|switch)/i.test(text)) {
        // Git refused because of uncommitted work: say which files, and let the user choose what to do
        const m = /would be overwritten by (?:checkout|switch):\s*\r?\n([\s\S]*?)\r?\n\s*(?:Please|Aborting)/i.exec(text);
        const files = (m?.[1] || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
        return { steps, blocked: { branch: b, files, untracked: /untracked working tree files/i.test(text) } };
      }
      break;
    }
    case 'newBranch': {
      const b = String(body.branch || '').trim();
      if (!NAME_RE.test(b)) throw Object.assign(new Error('Invalid branch name'), { status: 400 });
      // --no-track: a new branch doesn't inherit the tracking of the branch it came from (Push then publishes it under its own name)
      await exec(['switch', '--no-track', '-c', b]);
      break;
    }
    case 'stash': await exec(['stash', 'push', '-u', ...(body.message ? ['-m', String(body.message)] : [])]); break;
    case 'stashPop': await exec(['stash', 'pop']); break;
    case 'init': await exec(['init']); break;
    case 'remoteAdd': {
      const name = String(body.name || '').trim();
      const url = String(body.url || '').trim();
      if (!REMOTE_NAME_RE.test(name)) throw Object.assign(new Error('Remote name: letters, numbers, dot, dash or underscore, e.g. origin'), { status: 400 });
      if (!url || url.startsWith('-') || /\s/.test(url) || url.length > 2000) throw Object.assign(new Error('Enter the repository URL, e.g. https://github.com/you/project.git'), { status: 400 });
      await exec(['remote', 'add', name, url]);
      break;
    }
    case 'remoteRemove': {
      const name = String(body.name || '').trim();
      if (!REMOTE_NAME_RE.test(name)) throw Object.assign(new Error('Invalid remote name'), { status: 400 });
      await exec(['remote', 'remove', name]);
      break;
    }
    case 'custom': {
      let args = splitArgs(body.args || '');
      if (args[0] === 'git') args = args.slice(1);
      if (!args.length) throw Object.assign(new Error('Type a git command, e.g. log --oneline -5'), { status: 400 });
      await exec(args, 5 * 60 * 1000);
      break;
    }
    default: throw Object.assign(new Error(`Unknown git action: ${a}`), { status: 400 });
  }
  return { steps };
}
