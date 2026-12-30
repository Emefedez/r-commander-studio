'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findWindowsRDirs, findRscript } = require('../main/r-runtime');

test('findWindowsRDirs prioritizes R_HOME and sorts Program Files R versions newest-first', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rcs-win-r-'));
  try {
    const pf = path.join(root, 'Program Files');
    const local = path.join(root, 'LocalAppData');
    fs.mkdirSync(path.join(pf, 'R', 'R-4.3.1', 'bin', 'x64'), { recursive: true });
    fs.mkdirSync(path.join(pf, 'R', 'R-4.6.2', 'bin', 'x64'), { recursive: true });
    fs.mkdirSync(path.join(pf, 'R', 'R-4.10.0', 'bin', 'x64'), { recursive: true });
    fs.mkdirSync(path.join(local, 'Programs', 'R', 'R-4.5.0', 'bin', 'x64'), { recursive: true });
    const dirs = findWindowsRDirs({ ProgramFiles: pf, LOCALAPPDATA: local, R_HOME: path.join(root, 'CustomR') }, root, 'x64');
    const idxCustom = dirs.indexOf(path.join(root, 'CustomR', 'bin\\x64'));
    const idx410 = dirs.indexOf(path.join(pf, 'R', 'R-4.10.0', 'bin\\x64'));
    const idx46 = dirs.indexOf(path.join(pf, 'R', 'R-4.6.2', 'bin\\x64'));
    const idx43 = dirs.indexOf(path.join(pf, 'R', 'R-4.3.1', 'bin\\x64'));
    assert.ok(idxCustom === 0, 'R_HOME comes first');
    assert.ok(idx410 > idxCustom && idx410 < idx46 && idx46 < idx43, 'R versions sorted newest-first numerically');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('findRscript locates Rscript on this machine when R is installed', () => {
  const found = findRscript();
  if (process.platform === 'win32' && fs.existsSync('C:\\Program Files\\R')) {
    assert.ok(found && /Rscript\.exe$/i.test(found), `expected Rscript.exe, got ${found}`);
  }
});

test('win-conpty.ps1 isolates child stdio handles with STARTF_USESTDHANDLES so output routes through ConPTY', () => {
  const ps1 = fs.readFileSync(path.join(__dirname, '..', 'main', 'win-conpty.ps1'), 'utf8');
  assert.match(ps1, /STARTF_USESTDHANDLES\s*=\s*0x00000100/);
  assert.match(ps1, /si\.StartupInfo\.dwFlags\s*=\s*STARTF_USESTDHANDLES/);
  assert.match(ps1, /si\.StartupInfo\.hStdOutput\s*=\s*IntPtr\.Zero/);
});

test('assets/icon.ico exists with a valid multi-frame Windows ICO header', () => {
  const icoPath = path.join(__dirname, '..', 'assets', 'icon.ico');
  assert.ok(fs.existsSync(icoPath), 'expected assets/icon.ico to exist');
  const buf = fs.readFileSync(icoPath);
  assert.ok(buf.length > 1000, 'expected non-trivial icon.ico');
  assert.equal(buf.readUInt16LE(0), 0);
  assert.equal(buf.readUInt16LE(2), 1); // ICO type
  assert.ok(buf.readUInt16LE(4) >= 4, 'expected multi-resolution ICO frames');
});

test('web/webr-tcltk-shim.R builds loadable tcltk, tcltk2, Rcmdr, and RcmdrPlugin.TeachStat shim packages', async () => {
  const { runRscriptOnce } = require('../main/r-runtime');
  const runnerPath = path.join(__dirname, '..', 'vendor', 'rcmdr', 'runner.R');
  const shimPath = path.join(__dirname, '..', 'web', 'webr-tcltk-shim.R');
  const res = await runRscriptOnce(`
e <- attach(NULL, name = "R Play")
sys.source(${JSON.stringify(runnerPath)}, envir = e)
source(${JSON.stringify(shimPath)})
shim_lib <- file.path(tempdir(), "rcs-shim-test")
install_webr_tcltk_shims(shim_lib, force = TRUE)
stopifnot(requireNamespace("tcltk", lib.loc = shim_lib, quietly = TRUE))
stopifnot(requireNamespace("tcltk2", lib.loc = shim_lib, quietly = TRUE))
stopifnot(requireNamespace("Rcmdr", lib.loc = shim_lib, quietly = TRUE))
stopifnot(requireNamespace("RcmdrPlugin.TeachStat", lib.loc = shim_lib, quietly = TRUE))
t_res <- calcularResumenDatosTabulados(c(0, 10, 20), c(10, 20, 30), c(5, 10, 5), statistics = c("mean"))
stopifnot(abs(t_res[["mean"]] - 15) < 1e-6)
cat("SHIM_OK\\n")
`, { timeoutMs: 15000 });
  assert.equal(res.ok, true, `stderr: ${res.stderr}`);
  assert.match(res.stdout, /SHIM_OK/);
});
