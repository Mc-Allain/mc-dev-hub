// Runs launcher commands as child processes, keeps their logs and tracks their state.
//
// Status flow: starting -> running (process alive) -> ready (its port answers)
//              -> stopping -> stopped | exited (non-zero code = crashed)
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { isWin, isPortOpen, killTree, freshEnv, withVars } from './system.js';
import { processTable, listeningSockets } from './instances.js';

const MAX_LINES = 5000;

export function parseEnvText(text = '') {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

export function launcherDir(env, launcher) {
  return path.resolve(env.path, launcher.cwd || '.');
}

export function launcherUrl(launcher) {
  if (launcher.url) return launcher.url;
  return launcher.port ? `http://localhost:${launcher.port}` : '';
}

// ---------- finding a launcher's address when no port is set ----------
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const URL_IN_TEXT = /\b(https?):\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|\[::\]|[a-z0-9.-]+):(\d{2,5})(\/[^\s'"<>)]*)?/i;
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|\[::\])$/i;
/** The address a dev server prints ("Local: http://localhost:5173/"), if the line has one on this PC. */
export function urlFromLine(line) {
  const t = String(line).replace(ANSI, '');
  if (/\b(network|external)\b|debugger|devtools|inspect|ws:\/\//i.test(t)) return null; // LAN addresses, debugger endpoints
  const m = URL_IN_TEXT.exec(t);
  if (!m || !LOCAL_HOST.test(m[2])) return null;
  const port = +m[3];
  if (!port || port > 65535) return null;
  const host = /^(0\.0\.0\.0|\[::\])$/.test(m[2]) || m[2].startsWith('[') ? 'localhost' : m[2].toLowerCase();
  const tail = m[4] && m[4] !== '/' ? m[4].replace(/[.,;:]+$/, '') : '';
  return { port, url: `${m[1].toLowerCase()}://${host}:${port}${tail}` };
}
/** The port of a URL on this PC (for "Ready" when only a URL is set). */
function localPortOfUrl(u) {
  try {
    const x = new URL(u);
    if (!LOCAL_HOST.test(x.hostname) && x.hostname !== '::1') return null;
    return +(x.port || (x.protocol === 'https:' ? 443 : 80));
  } catch { return null; }
}

export class ProcessManager extends EventEmitter {
  constructor() {
    super();
    this.runs = new Map(); // launcherId -> run
    this.timer = setInterval(() => this.#checkPorts(), 1500);
    this.timer.unref();
  }

  #run(id) {
    let r = this.runs.get(id);
    if (!r) {
      r = { id, envId: null, status: 'stopped', pid: null, child: null, startedAt: null, exitCode: null,
            lines: [], seq: 0, partial: '', partialTimer: null, port: null, restarts: 0, wantStop: false, launcher: null, env: null };
      this.runs.set(id, r);
    }
    return r;
  }

  info(id) {
    const r = this.runs.get(id);
    if (!r) return { id, status: 'stopped' };
    // url: where Open goes — the launcher's own URL/port, or the address found while it runs (no port set)
    const url = (r.launcher && launcherUrl(r.launcher)) || r.detected?.url || null;
    return { id, envId: r.envId, status: r.status, pid: r.pid, startedAt: r.startedAt, exitCode: r.exitCode, port: r.port, restarts: r.restarts, monitored: !!r.monitored, url, detected: r.detected?.how || null };
  }

  snapshot() {
    const out = {};
    for (const id of this.runs.keys()) out[id] = this.info(id);
    return out;
  }

  isActive(id) {
    const s = this.runs.get(id)?.status;
    return s === 'starting' || s === 'running' || s === 'ready' || s === 'stopping';
  }

  logs(id) {
    const r = this.runs.get(id);
    return r ? { lines: r.lines, endSeq: r.seq } : { lines: [], endSeq: 0 };
  }

  clearLogs(id) {
    const r = this.runs.get(id);
    if (!r) return;
    r.lines = [];
    this.emit('clear', { id });
  }

  #setStatus(r, status, extra = {}) {
    r.status = status;
    Object.assign(r, extra);
    this.emit('status', this.info(r.id));
  }

  #push(r, text, kind = 'out') {
    const lines = [];
    for (const raw of text) {
      r.seq += 1;
      const line = { s: r.seq, k: kind, t: raw };
      r.lines.push(line);
      lines.push(line);
    }
    if (r.lines.length > MAX_LINES) r.lines.splice(0, r.lines.length - MAX_LINES);
    if (lines.length) this.emit('log', { id: r.id, lines });
  }

  // Splits a stream chunk into lines. Carriage returns (progress bars) keep only the last redraw.
  #onData(r, chunk, kind) {
    clearTimeout(r.partialTimer);
    const text = r.partial + chunk.toString('utf8');
    const parts = text.split('\n');
    r.partial = parts.pop();
    const done = parts.map((p) => {
      p = p.replace(/\r$/, '');
      const i = p.lastIndexOf('\r');
      return i >= 0 ? p.slice(i + 1) : p;
    });
    this.#push(r, done, kind);
    if (r.child && !r.port && r.launcher?.kind !== 'app') this.#scanForUrl(r, done);
    // Flush a dangling prompt ("Continue? (y/n)") that never ends with a newline
    if (r.partial) {
      r.partialTimer = setTimeout(() => {
        if (r.partial) { const p = r.partial; r.partial = ''; this.#push(r, [p.slice(p.lastIndexOf('\r') + 1)], kind); }
      }, 250);
    }
  }

  /** No port set: take the address the launcher prints when it starts (Vite, Next, CRA, Astro, Express logs…). */
  #scanForUrl(r, lines) {
    for (const line of lines) {
      const d = urlFromLine(line);
      if (!d) continue;
      this.#found(r, { ...d, how: 'output' }, `🔎 Found its address in the output: ${d.url}`);
      return;
    }
  }
  #found(r, d, msg) {
    r.detected = d;
    r.port = d.port; // from here on it's watched like a set port: Ready, open when ready
    this.#push(r, [msg], 'sys');
    this.emit('status', this.info(r.id));
  }

  system(id, msg) {
    this.#push(this.#run(id), [msg], 'sys');
  }

  async start(env, launcher) {
    const r = this.#run(launcher.id);
    if (this.isActive(launcher.id) || r.pendingStart) return this.info(launcher.id);
    if (!launcher.command) throw Object.assign(new Error('This launcher has no command yet. Edit it and add one, e.g. npm run dev'), { status: 400 });
    const cwd = launcherDir(env, launcher);
    if (!fs.existsSync(cwd)) throw Object.assign(new Error(`Working folder not found: ${cwd}`), { status: 400 });

    // Windows' variables as they are now: a variable changed in Windows reaches the launcher on its next (re)start
    r.pendingStart = true;
    let base;
    try { base = await freshEnv(); } finally { r.pendingStart = false; }
    if (this.isActive(launcher.id)) return this.info(launcher.id);
    const vars = withVars(base, { FORCE_COLOR: '1', ...parseEnvText(launcher.envText) });
    delete vars.MCDH_DATA_DIR; delete vars.MCDH_WATCH_STDIN;
    // the console renders colors; an inherited NO_COLOR only makes Node warn about the conflict
    if (!('NO_COLOR' in parseEnvText(launcher.envText))) delete vars.NO_COLOR;
    if (launcher.port && !parseEnvText(launcher.envText).PORT) vars.PORT = String(launcher.port);
    // network monitor: load the capture hook into this launcher's Node processes
    r.monitored = !!(launcher.monitor && this.monitorEnv);
    if (r.monitored) Object.assign(vars, this.monitorEnv(launcher, vars.NODE_OPTIONS || ''));

    r.envId = env.id;
    r.env = env;
    r.launcher = launcher;
    r.wantStop = false;
    r.port = launcher.port || (launcher.url ? localPortOfUrl(launcher.url) : null) || null;
    r.detected = null; // found again on every start (it may come up on another port)
    r.lastScan = 0;
    r.readyOnce = false;
    r.partial = '';
    this.#push(r, [`▶ ${launcher.command}`, `  in ${cwd}${launcher.port ? `  ·  port ${launcher.port}` : ''}${r.monitored ? '  ·  network monitor on' : ''}`], 'sys');
    if (r.monitored) this.emit('monitorStart', launcher.id);

    const child = spawn(launcher.command, {
      cwd, env: vars, shell: true, windowsHide: true, detached: !isWin, stdio: ['pipe', 'pipe', 'pipe'],
    });
    r.child = child;
    this.#setStatus(r, 'starting', { pid: child.pid ?? null, startedAt: Date.now(), exitCode: null });

    child.stdout.on('data', (c) => this.#onData(r, c, 'out'));
    child.stderr.on('data', (c) => this.#onData(r, c, 'err'));
    child.stdin.on('error', () => {});
    child.once('spawn', () => {
      if (r.child === child && r.status === 'starting' && !r.port) this.#setStatus(r, 'running');
    });
    child.once('error', (err) => {
      this.#push(r, [`✖ Could not start: ${err.message}`], 'sys');
    });
    child.once('close', (code, signal) => {
      if (r.child !== child) return;
      clearTimeout(r.partialTimer);
      if (r.partial) { this.#push(r, [r.partial], 'out'); r.partial = ''; }
      const stopped = r.wantStop;
      const exitCode = code ?? (signal ? 1 : 0);
      r.child = null;
      const ranFor = Date.now() - (r.startedAt || Date.now());
      if (stopped) {
        this.#push(r, ['■ Stopped'], 'sys');
        this.#setStatus(r, 'stopped', { pid: null, exitCode: null });
      } else {
        this.#push(r, [`■ Exited with code ${exitCode}${signal ? ` (${signal})` : ''}`], 'sys');
        this.#setStatus(r, 'exited', { pid: null, exitCode });
        if (exitCode !== 0 && r.launcher?.autoRestart) {
          if (ranFor > 30000) r.restarts = 0;
          if (r.restarts < 5) {
            r.restarts += 1;
            this.#push(r, [`↻ Restarting in 2s (attempt ${r.restarts} of 5)`], 'sys');
            setTimeout(() => {
              if (!this.isActive(r.id) && r.status === 'exited') {
                this.start(r.env, r.launcher).catch((e) => this.#push(r, [`✖ ${e.message}`], 'sys'));
              }
            }, 2000);
          } else {
            this.#push(r, ['✖ Crashed 5 times in a row, not restarting again'], 'sys');
          }
        }
      }
      this.emit('exit', this.info(r.id));
    });
    return this.info(launcher.id);
  }

  async stop(id) {
    const r = this.runs.get(id);
    if (!r || !r.child) {
      if (r && r.status !== 'stopped' && r.status !== 'exited') this.#setStatus(r, 'stopped', { pid: null });
      return;
    }
    const child = r.child;
    r.wantStop = true;
    r.restarts = 0;
    this.#setStatus(r, 'stopping');
    const closed = new Promise((res) => child.once('close', res));
    await killTree(child.pid);
    await Promise.race([closed, new Promise((res) => setTimeout(res, 6000))]);
    if (r.child === child) { // never reported close; give up on it
      r.child = null;
      this.#setStatus(r, 'stopped', { pid: null });
    }
  }

  async restart(env, launcher) {
    await this.stop(launcher.id);
    return this.start(env, launcher);
  }

  write(id, text) {
    const r = this.runs.get(id);
    if (!r?.child?.stdin?.writable) throw Object.assign(new Error('Process is not running'), { status: 409 });
    this.#push(r, [`› ${text}`], 'in');
    r.child.stdin.write(text + (isWin ? '\r\n' : '\n'));
  }

  async stopAll() {
    await Promise.all([...this.runs.values()].filter((r) => r.child).map((r) => this.stop(r.id)));
  }

  async #checkPorts() {
    this.#scanSockets().catch(() => {});
    for (const r of this.runs.values()) {
      if (!r.child || !r.port || r.status === 'stopping') continue;
      if (r.status !== 'starting' && r.status !== 'running' && r.status !== 'ready') continue;
      const open = await isPortOpen(r.port);
      if (!r.child) continue;
      if (open && r.status !== 'ready') {
        const first = !r.readyOnce; // once per start, also when the port was only found while running
        r.readyOnce = true;
        this.#setStatus(r, 'ready');
        if (first) {
          const url = launcherUrl(r.launcher || {}) || r.detected?.url || '';
          this.#push(r, [`✔ Ready on port ${r.port}${url ? ` · ${url}` : ''}`], 'sys');
          if (r.launcher?.openOnReady && url) this.emit('openSite', { url, title: r.launcher.name, launcherId: r.id });
        }
      } else if (!open && r.status === 'ready') {
        this.#setStatus(r, 'running');
      }
    }
  }

  /**
   * Fallback when no port is set and nothing was printed: which ports the launcher's own processes listen on.
   * Every 5 s for the first 2 minutes after start, then every 30 s, and only while there's something to find.
   */
  async #scanSockets() {
    if (this.scanning) return;
    const now = Date.now();
    const due = [...this.runs.values()].filter((r) => r.child && !r.port && r.launcher?.kind !== 'app'
      && (r.status === 'starting' || r.status === 'running') && now - (r.startedAt || now) > 3000
      && now - (r.lastScan || 0) > (now - r.startedAt < 120000 ? 5000 : 30000));
    if (!due.length) return;
    this.scanning = true;
    try {
      const [table, socks] = await Promise.all([processTable(), listeningSockets()]);
      const kids = new Map();
      for (const p of table) { if (!kids.has(p.ppid)) kids.set(p.ppid, []); kids.get(p.ppid).push(p.pid); }
      for (const r of due) {
        r.lastScan = Date.now();
        if (!r.child || r.port) continue;
        const tree = new Set([r.child.pid]);
        for (const pid of tree) for (const k of kids.get(pid) || []) tree.add(k);
        const ports = [...tree].flatMap((pid) => socks.get(pid) || []).map((x) => x.port)
          .filter((p) => p !== 9229 && p !== 9230) // Node's debugger
          .sort((a, b) => a - b);
        if (!ports.length) continue;
        const port = ports[0];
        this.#found(r, { port, url: `http://localhost:${port}`, how: 'listening' },
          `🔎 It's listening on port ${port}${ports.length > 1 ? ` (also ${ports.slice(1, 4).join(', ')})` : ''}: http://localhost:${port}`);
      }
    } finally { this.scanning = false; }
  }
}
