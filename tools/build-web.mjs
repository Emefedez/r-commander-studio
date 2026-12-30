#!/usr/bin/env node
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const outArg = process.argv[2];
const OUT_DIR = outArg ? path.resolve(outArg) : path.join(ROOT, 'dist-web');

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
let gitSha = '';
try {
  gitSha = execSync('git rev-parse --short HEAD', { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString('utf8').trim();
} catch {
  gitSha = String(Date.now()).slice(-6);
}
const CACHE_BUST = `${pkg.version}-${gitSha}`;

function rmrf(p) {
  if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
}

function copyFile(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function copyDir(srcDir, destDir, filterFn = () => true) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    if (!filterFn(entry.name, src, entry.isDirectory())) continue;
    if (entry.isDirectory()) copyDir(src, dest, filterFn);
    else copyFile(src, dest);
  }
}

/**
 * Zero-dependency CommonJS module packer for the pure-JS R Commander engine,
 * superscript rewriter, and CSV/TSV/Markdown helpers.
 */
function buildRcmdrBrowserBundle() {
  const modules = new Map(); // id (posix relative to ROOT) -> { kind: 'js'|'json', source: string }

  const addFile = (relPosix) => {
    const full = path.join(ROOT, ...relPosix.split('/'));
    const raw = fs.readFileSync(full, 'utf8');
    const kind = relPosix.endsWith('.json') ? 'json' : 'js';
    modules.set(relPosix, { kind, source: raw });
  };

  // Add all vendor/rcmdr JS and JSON files
  const walkVendor = (dirRel) => {
    const dirAbs = path.join(ROOT, ...dirRel.split('/'));
    for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
      const rel = `${dirRel}/${entry.name}`;
      if (entry.isDirectory()) {
        walkVendor(rel);
      } else if (entry.name.endsWith('.js') || entry.name.endsWith('.json')) {
        addFile(rel);
      }
    }
  };
  walkVendor('vendor/rcmdr/catalog');
  walkVendor('vendor/rcmdr/lib');
  walkVendor('vendor/rcmdr/data');
  walkVendor('vendor/rcmdr/i18n');

  addFile('main/rcmdr-service.js');
  addFile('shared/r-superscripts.js');

  // Extract pure-JS delimited/markdown helpers from main/fs-service.js without node:fs
  const fsServiceSrc = fs.readFileSync(path.join(ROOT, 'main', 'fs-service.js'), 'utf8');
  const pureIdx = fsServiceSrc.indexOf('function parseDelimited(');
  const pureFsBody = fsServiceSrc
    .slice(pureIdx)
    .replace(/module\.exports\s*=\s*\{[\s\S]*\};/, 'module.exports = { parseDelimited, serializeDelimited, toMarkdownTable };');
  modules.set('main/fs-pure.js', { kind: 'js', source: `'use strict';\n${pureFsBody}` });

  const runnerRSource = fs.readFileSync(path.join(ROOT, 'vendor', 'rcmdr', 'runner.R'), 'utf8');
  const webrTcltkShimRSource = fs.readFileSync(path.join(ROOT, 'web', 'webr-tcltk-shim.R'), 'utf8');

  const lines = [];
  lines.push('(function () {');
  lines.push("  'use strict';");
  lines.push('  const __modules = Object.create(null);');
  lines.push('  const __cache = Object.create(null);');
  lines.push('');
  lines.push('  function __posixDir(p) {');
  lines.push("    const i = p.lastIndexOf('/');");
  lines.push("    return i > 0 ? p.slice(0, i) : '';");
  lines.push('  }');
  lines.push('  function __posixJoin(...parts) {');
  lines.push("    const segs = parts.join('/').split('/');");
  lines.push('    const out = [];');
  lines.push('    for (const s of segs) {');
  lines.push("      if (!s || s === '.') continue;");
  lines.push("      if (s === '..') out.pop();");
  lines.push('      else out.push(s);');
  lines.push('    }');
  lines.push("    return out.join('/');");
  lines.push('  }');
  lines.push('');
  lines.push('  const __builtins = {');
  lines.push("    'node:path': { join: __posixJoin, dirname: __posixDir, basename: (p) => String(p).split('/').pop() },");
  lines.push("    'path': { join: __posixJoin, dirname: __posixDir, basename: (p) => String(p).split('/').pop() },");
  lines.push("    'node:crypto': {");
  lines.push('      randomBytes(n) {');
  lines.push('        const arr = new Uint8Array(n);');
  lines.push('        if (globalThis.crypto && globalThis.crypto.getRandomValues) globalThis.crypto.getRandomValues(arr);');
  lines.push('        else for (let i = 0; i < n; i++) arr[i] = Math.floor(Math.random() * 256);');
  lines.push('        return {');
  lines.push("          toString(enc) { return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join(''); }");
  lines.push('        };');
  lines.push('      }');
  lines.push('    }');
  lines.push('  };');
  lines.push('');
  lines.push('  function __resolve(fromId, req) {');
  lines.push('    if (__builtins[req]) return req;');
  lines.push("    const base = req.startsWith('.') ? __posixJoin(__posixDir(fromId), req) : __posixJoin(req);");
  lines.push('    if (__modules[base]) return base;');
  lines.push("    if (__modules[base + '.js']) return base + '.js';");
  lines.push("    if (__modules[base + '.json']) return base + '.json';");
  lines.push("    if (__modules[base + '/index.js']) return base + '/index.js';");
  lines.push("    throw new Error('Cannot resolve module ' + req + ' from ' + fromId + ' (tried ' + base + ')');");
  lines.push('  }');
  lines.push('');
  lines.push('  function __require(fromId, req) {');
  lines.push('    if (__builtins[req]) return __builtins[req];');
  lines.push('    const id = __resolve(fromId, req);');
  lines.push('    if (__cache[id]) return __cache[id].exports;');
  lines.push('    const mod = { exports: {} };');
  lines.push('    __cache[id] = mod;');
  lines.push('    const fn = __modules[id];');
  lines.push('    fn((r) => __require(id, r), mod, mod.exports, id, __posixDir(id));');
  lines.push('    return mod.exports;');
  lines.push('  }');
  lines.push('');

  for (const [id, { kind, source }] of modules.entries()) {
    if (kind === 'json') {
      lines.push(`  __modules[${JSON.stringify(id)}] = function(_req, module) { module.exports = ${source.trim()}; };`);
    } else {
      lines.push(`  __modules[${JSON.stringify(id)}] = function(require, module, exports, __filename, __dirname) {`);
      lines.push(source);
      lines.push('  };');
    }
  }

  lines.push('');
  lines.push("  const rcmdrMod = __require('', 'main/rcmdr-service.js');");
  lines.push("  const supMod = __require('', 'shared/r-superscripts.js');");
  lines.push("  const fsPure = __require('', 'main/fs-pure.js');");
  lines.push('  window.WebRcmdrBundle = {');
  lines.push('    RcmdrService: rcmdrMod.RcmdrService,');
  lines.push('    report: rcmdrMod.report,');
  lines.push('    rewriteSuperscripts: supMod.rewriteSuperscripts,');
  lines.push('    rewriteSuperscriptsInRmd: supMod.rewriteSuperscriptsInRmd,');
  lines.push('    parseDelimited: fsPure.parseDelimited,');
  lines.push('    serializeDelimited: fsPure.serializeDelimited,');
  lines.push('    toMarkdownTable: fsPure.toMarkdownTable,');
  lines.push(`    runnerRSource: ${JSON.stringify(runnerRSource)},`);
  lines.push(`    webrTcltkShimRSource: ${JSON.stringify(webrTcltkShimRSource)},`);
  lines.push(`    version: ${JSON.stringify(pkg.version)}`);
  lines.push('  };');
  lines.push('})();');

  return lines.join('\n');
}

function buildWebHtml() {
  let html = fs.readFileSync(path.join(ROOT, 'renderer', 'index.html'), 'utf8');

  // Rewrite asset & shared paths for flat static web root
  html = html.replace(
    '<link rel="stylesheet" href="../node_modules/@xterm/xterm/css/xterm.css">',
    '<link rel="icon" type="image/svg+xml" href="assets/icon.svg">\n  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@xterm/xterm@6.0.0/css/xterm.css">'
  );
  html = html.replaceAll('src="../assets/', 'src="assets/');
  html = html.replaceAll('src="../shared/', 'src="shared/');

  // Replace local node_modules scripts with pinned CDN builds + webR bridge
  html = html.replace(
    '<script src="../node_modules/@xterm/xterm/lib/xterm.js"></script>',
    '<script src="https://cdn.jsdelivr.net/npm/@xterm/xterm@6.0.0/lib/xterm.js"></script>'
  );
  html = html.replace(
    '<script src="../node_modules/@xterm/addon-fit/lib/addon-fit.js"></script>',
    '<script src="https://cdn.jsdelivr.net/npm/@xterm/addon-fit@0.11.0/lib/addon-fit.js"></script>'
  );
  html = html.replace(
    '<script src="../node_modules/katex/dist/katex.min.js"></script>',
    '<script src="https://cdn.jsdelivr.net/npm/katex@0.16.22/dist/katex.min.js"></script>'
  );
  html = html.replace(
    '<script src="../node_modules/monaco-editor/min/vs/loader.js"></script>',
    '<script src="https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min/vs/loader.js"></script>\n  <script src="web-rcmdr-bundle.js"></script>\n  <script src="web-studio-bridge.js"></script>'
  );

  // Add KaTeX CSS so rendered math looks crisp on the web too
  html = html.replace(
    '<link rel="stylesheet" href="style.css">',
    '<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.16.22/dist/katex.min.css">\n  <link rel="stylesheet" href="style.css">'
  );

  // Append cache-busting query tag to all local JS/CSS assets so GitHub Pages updates immediately
  html = html.replace(
    /(<script\s+src=")(?!https?:\/\/)([^"]+\.js)(")/g,
    `$1$2?v=${CACHE_BUST}$3`
  );
  html = html.replace(
    /(<link\s+rel="stylesheet"\s+href=")(?!https?:\/\/)([^"]+\.css)(")/g,
    `$1$2?v=${CACHE_BUST}$3`
  );

  return html;
}

function main() {
  rmrf(OUT_DIR);
  fs.mkdirSync(OUT_DIR, { recursive: true });

  // Copy renderer assets (JS + CSS, excluding index.html which we transform)
  copyDir(path.join(ROOT, 'renderer'), OUT_DIR, (name) => name !== 'index.html');
  copyDir(path.join(ROOT, 'shared'), path.join(OUT_DIR, 'shared'), (name) => name.endsWith('.js'));
  copyDir(path.join(ROOT, 'assets'), path.join(OUT_DIR, 'assets'));

  // Write webR bridge & bundled Rcmdr service
  copyFile(path.join(ROOT, 'web', 'web-studio-bridge.js'), path.join(OUT_DIR, 'web-studio-bridge.js'));
  const bundleCode = buildRcmdrBrowserBundle();
  fs.writeFileSync(path.join(OUT_DIR, 'web-rcmdr-bundle.js'), bundleCode, 'utf8');

  // Write transformed index.html
  const html = buildWebHtml();
  fs.writeFileSync(path.join(OUT_DIR, 'index.html'), html, 'utf8');

  const sizeKb = Math.round(Buffer.byteLength(bundleCode, 'utf8') / 1024);
  console.log(`Built R Commander Studio Web v${pkg.version} -> ${OUT_DIR} (web-rcmdr-bundle.js: ${sizeKb} KB)`);
}

main();
