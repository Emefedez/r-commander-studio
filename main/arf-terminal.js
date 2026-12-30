'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { findArf } = require('./r-runtime');
const { rewriteSuperscripts } = require('../shared/r-superscripts');

function resolveConPtyScript() {
  const candidate = path.join(__dirname, 'win-conpty.ps1');
  const unpacked = candidate.replace('app.asar', 'app.asar.unpacked');
  if (unpacked !== candidate && fs.existsSync(unpacked)) return unpacked;
  return candidate;
}

function resolveRunnerScript() {
  const candidate = path.join(__dirname, '..', 'vendor', 'rcmdr', 'runner.R');
  const unpacked = candidate.replace('app.asar', 'app.asar.unpacked');
  if (unpacked !== candidate && fs.existsSync(unpacked)) return unpacked;
  return candidate;
}

function ensureArfProfile(existingProfile) {
  const runnerPath = resolveRunnerScript();
  if (!fs.existsSync(runnerPath)) return existingProfile || '';
  try {
    const profilePath = path.join(os.tmpdir(), `rcs-arf-profile-${process.pid}.R`);
    const origCheck = existingProfile
      ? `if (file.exists(${JSON.stringify(existingProfile)})) try(source(${JSON.stringify(existingProfile)}, local = FALSE), silent = TRUE)`
      : `if (file.exists("~/.Rprofile")) try(source("~/.Rprofile", local = FALSE), silent = TRUE)`;
    const content = [
      origCheck,
      `local({`,
      `  p <- ${JSON.stringify(runnerPath)}`,
      `  if (file.exists(p) && !("R Play" %in% search())) {`,
      `    e <- attach(NULL, name = "R Play", pos = length(search()))`,
      `    try(sys.source(p, envir = e), silent = TRUE)`,
      `  }`,
      `})`,
      ''
    ].join('\n');
    fs.writeFileSync(profilePath, content, 'utf8');
    return profilePath;
  } catch {
    return existingProfile || '';
  }
}

/**
 * Strips OSC / terminal title / cursor-positioning control sequences while keeping
 * ANSI SGR color codes (\x1b[...m) so the renderer renders Dracula colors cleanly.
 */
function sanitizePtyOutput(chunk) {
  return String(chunk ?? '')
    // Strip OSC sequences (\x1b]...BEL or ST)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    // Strip 2-byte DEC save/restore cursor & keypad mode escapes (\x1b7, \x1b8, \x1b=, \x1b>)
    .replace(/\x1b[78=>]/g, '')
    // Strip charset selection escapes (\x1b(B, \x1b)0, etc.)
    .replace(/\x1b[()][A-Z0-9]/g, '')
    // Strip CSI sequences that are NOT SGR color ('m')
    .replace(/\x1b\[[0-9;?]*[A-LN-Za-ln-z]/g, '')
    // Normalize CRLF -> LF and strip lone CR
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '');
}

/**
 * Interactive `arf` terminal runner using a lightweight Python3 PTY bridge (zero native npm deps),
 * with graceful fallback if `arf` or Python3 PTY is unavailable.
 */
class ArfTerminal extends EventEmitter {
  constructor(options = {}) {
    super();
    this.arfPath = options.arfPath || findArf();
    this.cwd = options.cwd || process.cwd();
    this._proc = null;
    this._running = false;
  }

  get available() {
    return Boolean(this.arfPath);
  }

  get running() {
    return Boolean(this._proc && this._running);
  }

  start() {
    if (this._proc && this._running) return true;
    this.arfPath = this.arfPath || findArf();
    if (!this.arfPath) {
      this.emit('status', 'unavailable');
      return false;
    }

    // Spawn arf inside a real PTY using python3's stdlib pty module so arf runs interactively with full VT100/colors/resize
    const pyBridge = `
import os, pty, re, select, signal, sys, termios, struct, fcntl
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], [sys.argv[1]])
else:
    def set_winsize(rows, cols):
        try:
            fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", max(4, rows), max(20, cols), 0, 0))
            os.kill(pid, signal.SIGWINCH)
        except Exception:
            pass
    set_winsize(24, 100)
    stdin_fd = sys.stdin.fileno()
    stdout_fd = sys.stdout.fileno()
    resize_re = re.compile(rb"\\x1b\\]9999;(\\d+);(\\d+)\\x07")
    while True:
        try:
            r, _, _ = select.select([fd, stdin_fd], [], [], 0.25)
        except Exception:
            break
        if fd in r:
            try:
                data = os.read(fd, 8192)
                if not data:
                    break
                os.write(stdout_fd, data)
            except OSError:
                break
        if stdin_fd in r:
            try:
                inp = os.read(stdin_fd, 8192)
                if not inp:
                    break
                for m in resize_re.finditer(inp):
                    set_winsize(int(m.group(2)), int(m.group(1)))
                inp = resize_re.sub(b"", inp)
                if inp:
                    os.write(fd, inp)
            except OSError:
                break
    try:
        os.kill(pid, signal.SIGTERM)
    except Exception:
        pass
`;

    try {
      const defaultBrowser =
        process.env.R_BROWSER ||
        process.env.BROWSER ||
        (process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open');
      const arfProfile = ensureArfProfile(process.env.R_PROFILE_USER || '');
      const env = {
        ...process.env,
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor',
        ...(process.platform !== 'win32' ? { LC_ALL: 'C.UTF-8' } : {}),
        ...(arfProfile ? { R_PROFILE_USER: arfProfile } : {}),
        R_BROWSER: defaultBrowser
      };

      let proc;
      if (process.platform === 'win32') {
        // Windows: use native Win32 ConPTY via PowerShell/C# bridge for full interactive VT100/resize support
        const conptyScript = resolveConPtyScript();
        if (fs.existsSync(conptyScript)) {
          proc = spawn(
            'powershell.exe',
            [
              '-NoProfile',
              '-ExecutionPolicy',
              'Bypass',
              '-File',
              conptyScript,
              '-ExePath',
              this.arfPath,
              '-Cols',
              '100',
              '-Rows',
              '24'
            ],
            {
              cwd: this.cwd,
              env,
              windowsHide: true,
              stdio: ['pipe', 'pipe', 'pipe']
            }
          );
        } else {
          proc = spawn(this.arfPath, [], {
            cwd: this.cwd,
            env,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe']
          });
        }
      } else {
        // macOS & Linux: use Python3 stdlib pty for full interactive VT100/resize support, fallback to direct spawn if python3 missing
        const pyBin = process.platform === 'darwin' && require('node:fs').existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3';
        proc = spawn(pyBin, ['-u', '-c', pyBridge, this.arfPath], {
          cwd: this.cwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe']
        });
      }
      this._proc = proc;
      this._running = true;
      this.emit('status', 'ready');

      proc.stdout.on('data', (buf) => {
        const raw = buf.toString('utf8');
        const clean = sanitizePtyOutput(raw);
        if (raw) this.emit('output', { stream: 'stdout', raw, text: clean });
      });
      proc.stderr.on('data', (buf) => {
        const raw = buf.toString('utf8');
        const clean = sanitizePtyOutput(raw);
        if (raw) this.emit('output', { stream: 'stderr', raw, text: clean });
      });
      proc.on('error', (err) => {
        this._running = false;
        this._proc = null;
        this.emit('output', { stream: 'stderr', text: `arf error: ${err.message}\n` });
        this.emit('status', 'error');
      });
      proc.on('exit', () => {
        this._running = false;
        this._proc = null;
        this.emit('status', 'stopped');
      });
      return true;
    } catch {
      this.emit('status', 'unavailable');
      return false;
    }
  }

  writeRaw(data) {
    if (!this._proc || !this._running) {
      if (!this.start()) return false;
    }
    try {
      this._proc.stdin.write(String(data ?? ''), 'utf8');
      return true;
    } catch {
      return false;
    }
  }

  resize(cols, rows) {
    if (!this._proc || !this._running) return false;
    const c = Math.max(20, Math.min(400, Math.round(Number(cols) || 100)));
    const r = Math.max(4, Math.min(200, Math.round(Number(rows) || 24)));
    try {
      this._proc.stdin.write(`\x1b]9999;${c};${r}\x07`, 'utf8');
      return true;
    } catch {
      return false;
    }
  }

  send(code) {
    if (!this._proc || !this._running) {
      if (!this.start()) return false;
    }
    try {
      const text = rewriteSuperscripts(String(code ?? '')).replace(/\r\n/g, '\n').replace(/\n+$/, '');
      if (!text.trim()) return true;
      const payload = text.includes('\n') ? `\x1b[200~${text}\x1b[201~\r` : `${text}\r`;
      this._proc.stdin.write(payload, 'utf8');
      return true;
    } catch {
      return false;
    }
  }

  interrupt() {
    if (!this._proc || !this._running) return false;
    try {
      this._proc.stdin.write('\x03');
      return true;
    } catch {
      return false;
    }
  }

  restart() {
    this.stop();
    return this.start();
  }

  install(onProgress) {
    return new Promise((resolve) => {
      const report = (line) => {
        if (typeof onProgress === 'function' && line) onProgress(String(line));
      };
      const isWin = process.platform === 'win32';
      let child;
      try {
        if (isWin) {
          report('Running official arf Windows installer (PowerShell)...\n');
          child = spawn(
            'powershell.exe',
            [
              '-NoProfile',
              '-ExecutionPolicy',
              'Bypass',
              '-Command',
              'irm https://github.com/eitsupi/arf/releases/latest/download/arf-console-installer.ps1 | iex'
            ],
            { cwd: this.cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
          );
        } else {
          report('Running official arf Unix installer (curl | sh)...\n');
          child = spawn(
            'sh',
            [
              '-c',
              'curl --proto "=https" --tlsv1.2 -LsSf https://github.com/eitsupi/arf/releases/latest/download/arf-console-installer.sh | sh'
            ],
            { cwd: this.cwd, stdio: ['ignore', 'pipe', 'pipe'] }
          );
        }
      } catch (err) {
        resolve({ ok: false, error: err?.message || String(err), arfPath: null });
        return;
      }

      let stderr = '';
      child.stdout?.on('data', (b) => report(b.toString('utf8')));
      child.stderr?.on('data', (b) => {
        const txt = b.toString('utf8');
        stderr += txt;
        report(txt);
      });
      child.on('error', (err) => {
        resolve({ ok: false, error: err?.message || String(err), arfPath: null });
      });
      child.on('close', (code) => {
        this.arfPath = findArf();
        if (this.arfPath) {
          resolve({ ok: true, arfPath: this.arfPath, exitCode: code ?? 0 });
        } else {
          resolve({
            ok: false,
            exitCode: code ?? -1,
            arfPath: null,
            error: stderr.trim() || `Installer exited with code ${code}`
          });
        }
      });
    });
  }

  stop() {
    if (this._proc) {
      try {
        this._proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      this._proc = null;
    }
    this._running = false;
  }
}

module.exports = { ArfTerminal, sanitizePtyOutput };
