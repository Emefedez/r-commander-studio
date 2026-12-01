(function () {
  'use strict';

  // Rich Markdown & R Markdown Viewer adapted from NoteComplete's markdown/rich-text/text-view
  // and code-highlight engines (without any Chinese/Pinyin/Hanzi modules).
  // Supports:
  // - YAML Frontmatter metadata header
  // - GitHub-style heading anchors (headingSlug & headingFor) + automatic Outline/TOC extraction
  // - GFM Alerts / Callouts (> [!NOTE], [!TIP], [!IMPORTANT], [!WARNING], [!CAUTION])
  // - Task lists (- [ ] / - [x]), nested lists, tables with alignment + Copy Table button
  // - Syntax-highlighted code blocks (R, {r}, Python, JS/TS, C/C++, Java, Rust, SQL, Bash, JSON, YAML)
  // - One-click Run Chunk button on {r} blocks + Copy Code button on every code block
  // - Inline ($...$, \(...\)) and Display ($$...$$, \[...\]) LaTeX math typesetting

  function esc(str) {
    return String(str ?? '').replace(/[&<>"]/g, (ch) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;'
    }[ch]));
  }

  // GitHub-style heading anchors from NoteComplete's text-view.js
  function headingSlug(text) {
    return String(text || '')
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, '')
      .replace(/\s+/g, '-');
  }

  const looseSlug = (slug) =>
    String(slug || '')
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .replace(/[-_]+/g, '-')
      .replace(/^-|-$/g, '');

  function headingFor(headings, fragment) {
    let wanted = String(fragment || '');
    try {
      wanted = decodeURIComponent(wanted);
    } catch {
      // keep raw
    }
    wanted = wanted.toLowerCase();
    const seen = new Map();
    const slugs = (headings || []).map((h) => {
      const text = typeof h === 'string' ? h : h.text;
      const base = headingSlug(text);
      const n = seen.get(base) || 0;
      seen.set(base, n + 1);
      return n ? `${base}-${n}` : base;
    });
    const exact = slugs.indexOf(wanted);
    return exact >= 0 ? exact : slugs.findIndex((s) => looseSlug(s) === looseSlug(wanted));
  }

  function normalizeTex(source) {
    const doubledEnvironment = /(?<!\\)\\\\begin\{/.test(source);
    const inEnvironment = /(?<!\\)\\begin\{/.test(source);
    if (doubledEnvironment || !inEnvironment) {
      source = source.replace(/(?<!\\)\\\\(?=[A-Za-z]{2,}\b)/g, '\\');
      if (doubledEnvironment) source = source.replace(/(?<!\\)\\\\\\\\(?!\\)/g, '\\\\');
    }
    let textDepth = 0;
    return source.replace(/\\(?:text(?:normal|rm|sf|tt|bf|it|sl|sc|up)?|mbox|operatorname)\s*\{|\\[{}]|[{}]|<=|>=/g, token => {
      if (token.endsWith('{') && token !== '\\{' && (token !== '{' || textDepth)) textDepth++;
      else if (textDepth && token === '}') textDepth--;
      if (textDepth) return token;
      return token === '<=' ? '≤' : token === '>=' ? '≥' : token;
    });
  }

  function renderTexHtml(tex, displayMode = false) {
    const source = normalizeTex(tex);
    const math = window.katex.renderToString(source, { displayMode, output: 'mathml', throwOnError: false });
    return `<span class="md-math" data-tex="${esc(tex)}">${math}</span>`;
  }

  // Lightweight syntax highlighter ripped from NoteComplete's code-highlight.js
  const R_KW = new Set([
    'if', 'else', 'for', 'in', 'while', 'repeat', 'function', 'return', 'next', 'break',
    'library', 'require', 'source', 'local', 'try', 'tryCatch', 'stop', 'warning', 'message'
  ]);
  const R_CONST = new Set([
    'TRUE', 'FALSE', 'T', 'F', 'NULL', 'NA', 'NA_integer_', 'NA_real_', 'NA_complex_', 'NA_character_',
    'Inf', 'NaN', 'pi', 'letters', 'LETTERS'
  ]);
  const GENERIC_KW = new Set([
    'if', 'else', 'elif', 'for', 'while', 'do', 'switch', 'case', 'default', 'break', 'continue',
    'return', 'function', 'def', 'fn', 'class', 'struct', 'enum', 'interface', 'impl', 'trait',
    'import', 'from', 'export', 'as', 'const', 'let', 'var', 'mut', 'pub', 'private', 'public',
    'protected', 'static', 'async', 'await', 'try', 'catch', 'finally', 'throw', 'raise', 'new',
    'in', 'of', 'where', 'select', 'insert', 'update', 'delete', 'join', 'group', 'by', 'order',
    'limit', 'create', 'table', 'drop', 'alter', 'with', 'yield', 'lambda'
  ]);
  const GENERIC_CONST = new Set(['true', 'false', 'null', 'undefined', 'None', 'True', 'False', 'self', 'this']);

  function highlightCodeHtml(code, lang = 'r') {
    const cleanLang = String(lang || '').toLowerCase().replace(/^\{?\s*([a-z0-9_+-]+).*$/i, '$1');
    const isR = cleanLang === 'r' || cleanLang === 'rmd' || cleanLang === 'webr';
    const kwSet = isR ? R_KW : GENERIC_KW;
    const constSet = isR ? R_CONST : GENERIC_CONST;

    const tokenRe = isR
      ? /(#[^\n]*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\b(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?L?)\b)|(<-|<<->>|->>|->|\|>|%[^%\s]+%|:::|::|==|!=|<=|>=|&&|\|\||[$@~:=+\-*/^<>!&|])|(\b[A-Za-z.][A-Za-z0-9._]*\b)/g
      : /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\b(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b)|(===|!==|==|!=|<=|>=|=>|->|::|&&|\|\||[+\-*/%=<>!&|^~?:]+)|(\b[A-Za-z_][A-Za-z0-9_]*\b)/g;

    let out = '';
    let last = 0;
    const str = String(code ?? '');
    let m;
    while ((m = tokenRe.exec(str)) !== null) {
      if (m.index > last) out += esc(str.slice(last, m.index));
      const [full, com, strLit, num, op, ident] = m;
      if (com) {
        out += `<span class="tk-com">${esc(full)}</span>`;
      } else if (strLit) {
        out += `<span class="tk-str">${esc(full)}</span>`;
      } else if (num) {
        out += `<span class="tk-num">${esc(full)}</span>`;
      } else if (op) {
        out += `<span class="tk-op">${esc(full)}</span>`;
      } else if (ident) {
        const after = str.slice(m.index + full.length);
        if (kwSet.has(ident)) {
          out += `<span class="tk-kw">${esc(full)}</span>`;
        } else if (constSet.has(ident)) {
          out += `<span class="tk-num">${esc(full)}</span>`;
        } else if (/^\s*\(/.test(after)) {
          out += `<span class="tk-fn">${esc(full)}</span>`;
        } else if (/^\s*=[^=]/.test(after)) {
          out += `<span class="tk-type">${esc(full)}</span>`;
        } else {
          out += esc(full);
        }
      } else {
        out += esc(full);
      }
      last = m.index + full.length;
    }
    if (last < str.length) out += esc(str.slice(last));
    return out;
  }

  function renderInline(text) {
    // Protect inline code and inline math first
    const tokens = [];
    const stash = (html) => {
      const id = `\x00TK${tokens.length}\x00`;
      tokens.push(html);
      return id;
    };

    let raw = String(text ?? '');

    // Inline code `...`
    raw = raw.replace(/`([^`\n]+)`/g, (_, c) => {
      // R inline code `r expr`
      if (/^r\s+/i.test(c)) {
        return stash(`<code class="md-inline-r" title="Inline R expression">${ highlightCodeHtml(c.replace(/^r\s+/i, ''), 'r') }</code>`);
      }
      return stash(`<code>${esc(c)}</code>`);
    });

    raw = raw.replace(/(?<!\\)(\\{1,2})\(([^\n]+?)(?<!\\)\1\)|(?<!\\)(\\{1,2})\[([^\n]+?)(?<!\\)\3\]|(?<![\\$])\$\$([^\n]+?)\$\$|(?<![\\$])\$(?!\$)([^$\n]+?)\$(?![$\d])/g,
      (whole, paren, inline, bracket, display, doubleDollar, dollar) => {
        if (dollar && /^\d+\s+[A-Za-z]{2,}/.test(dollar.trim())) return whole;
        return stash(renderTexHtml(inline ?? display ?? doubleDollar ?? dollar, !!bracket || !!doubleDollar));
      });

    // Images ![alt](url)
    raw = raw.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g, (_, alt, url, title) => {
      const tAttr = title ? ` title="${esc(title)}"` : '';
      return stash(`<img class="md-img" src="${esc(url)}" alt="${esc(alt)}"${tAttr} loading="lazy">`);
    });

    // Links [text](url)
    raw = raw.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g, (_, label, url, title) => {
      const isExt = /^https?:\/\//i.test(url);
      const tAttr = title ? ` title="${esc(title)}"` : '';
      const targetAttr = isExt ? ' target="_blank" rel="noopener noreferrer"' : '';
      return stash(`<a href="${esc(url)}"${tAttr}${targetAttr}>${esc(label)}</a>`);
    });

    let s = esc(raw);
    // Bold + Italic
    s = s.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>');
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/__([^_]+)__/g, '<strong>$1</strong>');
    // Italic
    s = s.replace(/(^|[^*\w])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    s = s.replace(/(^|[^_\w])_([^_\n]+)_/g, '$1<em>$2</em>');
    // Strikethrough
    s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');

    // Restore stashed HTML tokens
    s = s.replace(/\x00TK(\d+)\x00/g, (_, idx) => tokens[Number(idx)] || '');
    return s;
  }

  function parseFrontmatter(text) {
    const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
    if (!m) return { meta: null, body: text };
    const meta = {};
    for (const line of m[1].split(/\r?\n/)) {
      const kv = line.match(/^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
      if (kv) {
        meta[kv[1].toLowerCase()] = kv[2].trim().replace(/^["']|["']$/g, '');
      }
    }
    return { meta, body: text.slice(m[0].length) };
  }

  const ALERT_TYPES = {
    NOTE: { cls: 'note', icon: 'info', label: 'Note' },
    TIP: { cls: 'tip', icon: 'beaker', label: 'Tip' },
    IMPORTANT: { cls: 'important', icon: 'book', label: 'Important' },
    WARNING: { cls: 'warning', icon: 'warning', label: 'Warning' },
    CAUTION: { cls: 'caution', icon: 'error', label: 'Caution' }
  };

  function renderMarkdown(source, { onRunChunk } = {}) {
    const { meta, body } = parseFrontmatter(String(source ?? ''));
    const parts = [];
    const chunks = [];
    const headings = [];
    const slugCounts = new Map();

    const ico = (name, size = 13) => (window.StudioIcons ? window.StudioIcons.svg(name, { size }) : '');

    if (meta && (meta.title || meta.author || meta.date || meta.output || meta.subtitle)) {
      parts.push('<div class="md-frontmatter">');
      if (meta.title) parts.push(`<h1>${esc(meta.title)}</h1>`);
      if (meta.subtitle) parts.push(`<div class="md-subtitle">${esc(meta.subtitle)}</div>`);
      const info = [
        meta.author && `<span><strong>Author:</strong> ${esc(meta.author)}</span>`,
        meta.date && `<span><strong>Date:</strong> ${esc(meta.date === 'AUTOMATIC' ? new Date().toISOString().slice(0, 10) : meta.date)}</span>`,
        meta.output && `<span><strong>Output:</strong> <code>${esc(meta.output)}</code></span>`
      ].filter(Boolean);
      if (info.length) parts.push(`<div class="md-meta">${info.join('')}</div>`);
      parts.push('</div>');
    }

    const lines = body.split(/\r?\n/);
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];

      const mathBlock = line.match(/^\s*(\$\$|\\{1,2}\[)(.*)$/);
      if (mathBlock) {
        const [, open, first] = mathBlock;
        const close = open === '$$' ? /(?<!\\)\$\$/ : open.length === 2 ? /(?<!\\)\\\]/ : /(?<!\\)\\\\\]/;
        const mathLines = [first];
        let end = i;
        let match = close.exec(first);
        while (!match && end + 1 < lines.length && !/^\s*(?:`{3,}|~{3,})/.test(lines[end + 1])) {
          mathLines.push(lines[++end]);
          match = close.exec(lines[end]);
        }
        if (match) {
          const last = mathLines.pop();
          mathLines.push(last.slice(0, match.index));
          parts.push(`<div class="md-math-block">${renderTexHtml(mathLines.join('\n'), true)}</div>`);
          const tail = last.slice(match.index + match[0].length).trim();
          if (tail) parts.push(`<p>${renderInline(tail)}</p>`);
          i = end + 1;
        } else {
          parts.push(`<p>${renderInline(line)}</p>`);
          i++;
        }
        continue;
      }

      // Fenced code block or R chunk
      const fenceMatch = line.match(/^\s*(`{3,}|~{3,})\s*(.*)$/);
      if (fenceMatch) {
        const fenceChars = fenceMatch[1];
        const header = fenceMatch[2].trim();
        const isR = /^\{[ \t]*r\b/i.test(header) || /^r$/i.test(header) || /^\{[ \t]*webr\b/i.test(header);
        const langMatch = header.match(/^\{?\s*([A-Za-z0-9_+-]+)/);
        const lang = isR ? 'r' : (langMatch ? langMatch[1].toLowerCase() : 'plaintext');
        const codeLines = [];
        i++;
        const closeRe = new RegExp(`^\\s*${fenceChars[0]}{${fenceChars.length},}\\s*$`);
        while (i < lines.length && !closeRe.test(lines[i])) {
          codeLines.push(lines[i]);
          i++;
        }
        i++; // skip closing fence
        const code = codeLines.join('\n');
        const highlighted = highlightCodeHtml(code, lang);
        const copyIcon = ico('copy', 12);
        const encodedCode = encodeURIComponent(code);

        if (isR) {
          const idx = chunks.length;
          chunks.push(code);
          const playIcon = ico('play', 12);
          parts.push(
            `<div class="md-chunk" data-chunk-index="${idx}">` +
              `<div class="md-chunk-bar">` +
                `<span class="md-chunk-label">${ico('r-logo', 12)} <span>${esc(header || '{r}')}</span></span>` +
                `<div class="md-chunk-actions">` +
                  `<button type="button" class="icon-btn" data-copy-code="${encodedCode}" title="Copy Code">${copyIcon}</button>` +
                  `<button type="button" class="icon-btn run-accent" data-run-chunk="${idx}" title="Run Chunk">${playIcon}</button>` +
                `</div>` +
              `</div>` +
              `<pre class="md-code-pre"><code class="code-highlighted" data-lang="r">${highlighted}</code></pre>` +
            `</div>`
          );
        } else {
          parts.push(
            `<div class="md-chunk md-code-card">` +
              `<div class="md-chunk-bar">` +
                `<span class="md-chunk-label">${esc(lang || 'text')}</span>` +
                `<div class="md-chunk-actions">` +
                  `<button type="button" class="icon-btn" data-copy-code="${encodedCode}" title="Copy Code">${copyIcon}</button>` +
                `</div>` +
              `</div>` +
              `<pre class="md-code-pre"><code class="code-highlighted" data-lang="${esc(lang)}">${highlighted}</code></pre>` +
            `</div>`
          );
        }
        continue;
      }

      // Headings (# .. ######) with GitHub-style anchors
      const hMatch = line.match(/^\s*(#{1,6})\s+(.*)$/);
      if (hMatch) {
        const level = hMatch[1].length;
        const rawText = hMatch[2].replace(/\s+#+\s*$/, '').trim();
        const base = headingSlug(rawText) || `section-${headings.length + 1}`;
        const count = slugCounts.get(base) || 0;
        slugCounts.set(base, count + 1);
        const slug = count ? `${base}-${count}` : base;
        headings.push({ level, text: rawText, slug });
        parts.push(`<h${level} id="${esc(slug)}" class="md-heading"><a class="md-anchor" href="#${esc(slug)}" aria-hidden="true">#</a>${renderInline(rawText)}</h${level}>`);
        i++;
        continue;
      }

      // Horizontal rule
      if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) {
        parts.push('<hr>');
        i++;
        continue;
      }

      // Blockquote or GitHub GFM Alert (> [!NOTE], > [!TIP], > [!IMPORTANT], > [!WARNING], > [!CAUTION])
      if (/^\s*>\s?/.test(line)) {
        const qLines = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          qLines.push(lines[i].replace(/^\s*>\s?/, ''));
          i++;
        }
        const alertMatch = (qLines[0] || '').match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i);
        if (alertMatch) {
          const kind = alertMatch[1].toUpperCase();
          const def = ALERT_TYPES[kind] || ALERT_TYPES.NOTE;
          const customTitle = alertMatch[2]?.trim() || def.label;
          const bodyLines = qLines.slice(1).filter((l, idx, arr) => !(idx === 0 && !l.trim() && arr.length > 1));
          parts.push(
            `<div class="md-alert md-alert-${def.cls}">` +
              `<div class="md-alert-title">${ico(def.icon, 14)}<span>${esc(customTitle)}</span></div>` +
              `<div class="md-alert-body">${renderInline(bodyLines.join(' '))}</div>` +
            `</div>`
          );
        } else {
          parts.push(`<blockquote>${qLines.map((l) => (l.trim() ? `<p>${renderInline(l)}</p>` : '')).join('')}</blockquote>`);
        }
        continue;
      }

      // Markdown table with column alignments
      if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
        const splitCells = (row) =>
          row
            .trim()
            .replace(/^\|/, '')
            .replace(/\|$/, '')
            .split('|')
            .map((c) => c.trim());
        const headers = splitCells(line);
        const aligns = splitCells(lines[i + 1]).map((a) => {
          if (/^:-+:$/.test(a)) return 'center';
          if (/^-+:$/.test(a)) return 'right';
          return 'left';
        });
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
          rows.push(splitCells(lines[i]));
          i++;
        }
        parts.push(
          `<div class="md-table-wrap"><table><thead><tr>` +
            headers.map((h, colIdx) => `<th style="text-align:${aligns[colIdx] || 'left'}">${renderInline(h)}</th>`).join('') +
            `</tr></thead><tbody>` +
            rows
              .map(
                (r) =>
                  `<tr>${headers
                    .map((_, colIdx) => `<td style="text-align:${aligns[colIdx] || 'left'}">${renderInline(r[colIdx] ?? '')}</td>`)
                    .join('')}</tr>`
              )
              .join('') +
            `</tbody></table></div>`
        );
        continue;
      }

      // Unordered list (with GFM task list - [ ] / - [x] support)
      if (/^\s*[*+-]\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*[*+-]\s+/.test(lines[i])) {
          const itemText = lines[i].replace(/^\s*[*+-]\s+/, '');
          const taskMatch = itemText.match(/^\[([ xX])\]\s+(.*)$/);
          if (taskMatch) {
            const checked = taskMatch[1].toLowerCase() === 'x';
            items.push(
              `<li class="md-task-item"><input type="checkbox" disabled${checked ? ' checked' : ''}><span>${renderInline(taskMatch[2])}</span></li>`
            );
          } else {
            items.push(`<li>${renderInline(itemText)}</li>`);
          }
          i++;
        }
        parts.push(`<ul>${items.join('')}</ul>`);
        continue;
      }

      // Ordered list
      if (/^\s*\d+\.\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*\d+\.\s+/, ''));
          i++;
        }
        parts.push(`<ol>${items.map((it) => `<li>${renderInline(it)}</li>`).join('')}</ol>`);
        continue;
      }

      // Blank line
      if (!line.trim()) {
        i++;
        continue;
      }

      // Paragraph
      const pLines = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^\s*(?:#{1,6}\s|`{3,}|~{3,}|\$\$|\\{1,2}\[|>\s?|[*+-]\s+|\d+\.\s+|(?:[-*_]\s*){3,}$)/.test(lines[i])
      ) {
        pLines.push(lines[i]);
        i++;
      }
      parts.push(`<p>${renderInline(pLines.join(' '))}</p>`);
    }

    return { html: parts.join('\n'), chunks, headings, meta, onRunChunk };
  }

  window.StudioMarkdownPreview = {
    renderMarkdown,
    highlightCodeHtml,
    renderTexHtml,
    headingSlug,
    headingFor
  };
})();
