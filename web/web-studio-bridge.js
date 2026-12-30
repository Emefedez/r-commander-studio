(function () {
  'use strict';

  // Only activate in browser environments where Electron's preload did not inject window.studio
  if (window.studio && typeof window.studio.getInitInfo === 'function') return;

  const WEBR_CDN = 'https://webr.r-wasm.org/v0.6.1/webr.mjs';
  const MONACO_VS_CDN = 'https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min/vs';
  const WEBR_REPO = 'https://repo.r-wasm.org';
  const WORKSPACE_ROOT = '/workspace';
  const FS_STORAGE_KEY = 'rcs-web-fs-v1';

  const bundle = window.WebRcmdrBundle || {};
  const RcmdrService = bundle.RcmdrService;
  const report = bundle.report;
  const rewriteSuperscripts = bundle.rewriteSuperscripts || ((s) => s);
  const rewriteSuperscriptsInRmd = bundle.rewriteSuperscriptsInRmd || ((s) => s);
  const parseDelimited = bundle.parseDelimited;
  const serializeDelimited = bundle.serializeDelimited;
  const toMarkdownTable = bundle.toMarkdownTable;
  const runnerRSource = bundle.runnerRSource || '';
  const webrTcltkShimRSource = bundle.webrTcltkShimRSource || '';
  const BUILD_VERSION = bundle.version || '0.1.45';

  const rcmdr = RcmdrService ? new RcmdrService() : null;

  // --- Event Bus ---
  const listeners = new Map();
  function emit(channel, payload) {
    const set = listeners.get(channel);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(payload);
      } catch (err) {
        console.error('[web-studio] listener error on', channel, err);
      }
    }
  }
  function subscribe(channel, cb) {
    if (!listeners.has(channel)) listeners.set(channel, new Set());
    listeners.get(channel).add(cb);
    return () => listeners.get(channel)?.delete(cb);
  }

  // --- Virtual Filesystem (backed by localStorage for text files + in-memory Map for binary files, synced to webR FS) ---
  const vfs = new Map(); // path -> { isDir, content: string | Uint8Array, binary: boolean }
  vfs.set(WORKSPACE_ROOT, { isDir: true, binary: false, content: '' });

  function normPath(p) {
    const s = String(p || '').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '');
    return s || '/';
  }
  function baseName(p) {
    const n = normPath(p);
    const idx = n.lastIndexOf('/');
    return idx >= 0 ? n.slice(idx + 1) : n;
  }
  function dirName(p) {
    const n = normPath(p);
    const idx = n.lastIndexOf('/');
    return idx > 0 ? n.slice(0, idx) : '/';
  }
  function joinPath(a, b) {
    const aa = normPath(a);
    const bb = String(b || '').replace(/^\/+/, '');
    return normPath(aa === '/' ? `/${bb}` : `${aa}/${bb}`);
  }
  function extName(p) {
    const name = baseName(p);
    const idx = name.lastIndexOf('.');
    return idx > 0 ? name.slice(idx).toLowerCase() : '';
  }

  function loadPersistedVfs() {
    try {
      const raw = localStorage.getItem(FS_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return;
      for (const [k, v] of Object.entries(parsed)) {
        if (!k.startsWith(WORKSPACE_ROOT)) continue;
        if (v && v.isDir) {
          vfs.set(k, { isDir: true, binary: false, content: '' });
        } else if (v && typeof v.content === 'string') {
          vfs.set(k, { isDir: false, binary: false, content: v.content });
        }
      }
    } catch {
      // ignore storage errors
    }
  }

  function persistVfs() {
    try {
      const out = {};
      let totalSize = 0;
      for (const [k, v] of vfs.entries()) {
        if (!k.startsWith(WORKSPACE_ROOT) || k === WORKSPACE_ROOT) continue;
        if (v.isDir) {
          out[k] = { isDir: true };
        } else if (!v.binary && typeof v.content === 'string') {
          if (totalSize + v.content.length < 3_500_000) {
            out[k] = { isDir: false, content: v.content };
            totalSize += v.content.length;
          }
        }
      }
      localStorage.setItem(FS_STORAGE_KEY, JSON.stringify(out));
    } catch {
      // ignore quota errors
    }
  }

  loadPersistedVfs();

  async function ensureWebRDir(wr, dirPath) {
    const parts = normPath(dirPath).split('/').filter(Boolean);
    let cur = '';
    for (const part of parts) {
      cur += '/' + part;
      try {
        await wr.FS.mkdir(cur);
      } catch {
        // already exists
      }
    }
  }

  async function syncEntryToWebR(wr, filePath, entry) {
    if (!wr) return;
    const p = normPath(filePath);
    if (entry.isDir) {
      await ensureWebRDir(wr, p);
    } else {
      await ensureWebRDir(wr, dirName(p));
      const data = entry.binary && entry.content instanceof Uint8Array
        ? entry.content
        : new TextEncoder().encode(String(entry.content ?? ''));
      await wr.FS.writeFile(p, data);
    }
  }

  async function syncAllVfsToWebR(wr) {
    if (!wr) return;
    await ensureWebRDir(wr, WORKSPACE_ROOT);
    const entries = [...vfs.entries()].sort((a, b) => a[0].length - b[0].length);
    for (const [p, entry] of entries) {
      try {
        await syncEntryToWebR(wr, p, entry);
      } catch {
        // ignore individual sync errors
      }
    }
  }

  function vfsSetFile(filePath, content, binary = false) {
    const p = normPath(filePath);
    // Ensure parent dirs exist in vfs
    const parts = dirName(p).split('/').filter(Boolean);
    let cur = '';
    for (const part of parts) {
      cur += '/' + part;
      if (!vfs.has(cur)) vfs.set(cur, { isDir: true, binary: false, content: '' });
    }
    const entry = { isDir: false, binary: Boolean(binary), content };
    vfs.set(p, entry);
    persistVfs();
    if (webR && webRReady) {
      syncEntryToWebR(webR, p, entry).catch(() => {});
    }
    return p;
  }

  function vfsBuildTree(root = WORKSPACE_ROOT) {
    const rootNorm = normPath(root);
    const childrenOf = (dir) => {
      const prefix = dir === '/' ? '/' : dir + '/';
      const items = [];
      for (const [p, entry] of vfs.entries()) {
        if (p === dir || !p.startsWith(prefix)) continue;
        const rest = p.slice(prefix.length);
        if (rest.includes('/')) continue;
        if (entry.isDir) {
          items.push({ name: rest, path: p, isDir: true, children: childrenOf(p) });
        } else {
          items.push({ name: rest, path: p, isDir: false });
        }
      }
      items.sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
      });
      return items;
    };
    return childrenOf(rootNorm);
  }

  // --- Browser download & file picker helpers ---
  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename || 'download';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  function pickFilesViaInput({ accept = '', multiple = false, directory = false } = {}) {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      if (accept) input.accept = accept;
      if (multiple) input.multiple = true;
      if (directory) {
        input.webkitdirectory = true;
        input.multiple = true;
      }
      input.style.display = 'none';
      let settled = false;
      const done = (files) => {
        if (settled) return;
        settled = true;
        input.remove();
        resolve(files);
      };
      input.addEventListener('change', () => done(Array.from(input.files || [])));
      input.addEventListener('cancel', () => done([]));
      // Fallback if user dismisses without firing cancel
      window.addEventListener('focus', () => {
        setTimeout(() => {
          if (!settled) done(Array.from(input.files || []));
        }, 400);
      }, { once: true });
      document.body.appendChild(input);
      input.click();
    });
  }

  function isBinaryDataExt(ext) {
    return ['.rdata', '.rda', '.rds', '.xlsx', '.xls'].includes(ext);
  }

  // --- webR Engine ---
  let webR = null;
  let webRReady = false;
  let webRVersion = null;
  let webRBootPromise = null;
  let webRBootError = null;
  let lastSnapshot = { datasets: {}, models: [], hclusts: [], objects: [] };
  let rQueue = Promise.resolve();
  const autoInstallTried = new Set();
  const fnHelpCache = new Map();
  let symbolCache = null;

  function enqueueR(fn) {
    const run = rQueue.then(fn, fn);
    rQueue = run.catch(() => {});
    return run;
  }

  function rawRString(text) {
    let dashes = '-';
    const str = String(text ?? '');
    while (str.includes(`)${dashes}"`)) dashes += '-';
    return `r"${dashes}(${str})${dashes}"`;
  }

  function parseSessionInfo(lines) {
    const state = { datasets: {}, models: [], hclusts: [], objects: [] };
    for (const line of lines || []) {
      if (!line) continue;
      const [type, a, b, c, d, e] = line.split('\t');
      if (type === 'O' && a) state.objects.push(a);
      else if (type === 'D' && a) {
        state.datasets[a] = { name: a, rows: Number(b), columns: Number(c), vars: [] };
      } else if (type === 'V' && state.datasets[a]) {
        state.datasets[a].vars.push({
          name: b,
          kind: c,
          levels: Number(d),
          discrete: e === '1'
        });
      } else if (type === 'M' && a) {
        state.models.push({ name: a, cls: b || 'model' });
      } else if (type === 'H' && a) {
        state.hclusts.push(a);
      }
    }
    return state;
  }

  function isNonEmptyPlotSvg(svg) {
    if (!svg || typeof svg !== 'string' || !svg.includes('<svg')) return false;
    const stripped = svg
      .replace(/<\?[\s\S]*?\?>/g, '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<defs\b[^>]*>[\s\S]*?<\/defs>/gi, '')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<rect\b[^>]*(?:width\s*=\s*['"]100%['"][^>]*height\s*=\s*['"]100%['"]|height\s*=\s*['"]100%['"][^>]*width\s*=\s*['"]100%['"]|class\s*=\s*['"][^'"]*svglite[^'"]*['"])[^>]*\/?>(?:\s*<\/rect>)?/gi, '');
    return /<(?:path|circle|ellipse|line|polyline|polygon|text|image|use|rect)\b/i.test(stripped);
  }

  function uint8ToBase64(bytes) {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  const HARNESS_R = `
options(
  repos = c(CRAN = "${WEBR_REPO}"),
  device = function(...) grDevices::pdf(NULL)
)
try(webr::shim_install(), silent = TRUE)
if (!dir.exists("${WORKSPACE_ROOT}")) dir.create("${WORKSPACE_ROOT}", recursive = TRUE, showWarnings = FALSE)
try(setwd("${WORKSPACE_ROOT}"), silent = TRUE)

if (file.exists("/tmp/runner.R")) {
  if ("R Play" %in% search()) detach("R Play", character.only = TRUE)
  e <- attach(NULL, name = "R Play")
  sys.source("/tmp/runner.R", envir = e)

  e$.rcs_view_cache <- new.env(parent = emptyenv())
  e$.rcs_view_seq <- 0L
  e$.rcs_to_df <- function(x) {
    if (is.data.frame(x)) return(x)
    if (is.matrix(x) || is.table(x)) return(as.data.frame(x, stringsAsFactors = FALSE))
    if (is.atomic(x)) return(data.frame(value = x, stringsAsFactors = FALSE))
    tryCatch(as.data.frame(x, stringsAsFactors = FALSE), error = function(err) {
      data.frame(summary = utils::capture.output(utils::str(x)), stringsAsFactors = FALSE)
    })
  }
  e$.rcs_resolve_table <- function(name, source = "global") {
    if (identical(source, "cache")) {
      if (!exists(name, envir = e$.rcs_view_cache, inherits = FALSE)) stop("Cached table not found: ", name)
      return(e$.rcs_to_df(get(name, envir = e$.rcs_view_cache, inherits = FALSE)))
    }
    if (!exists(name, envir = globalenv(), inherits = TRUE)) stop("Object not found: ", name)
    e$.rcs_to_df(get(name, envir = globalenv(), inherits = TRUE))
  }
  e$.rcs_col_type <- function(x) {
    if (is.ordered(x)) return(paste0("Ord(", nlevels(x), ")"))
    if (is.factor(x)) return(paste0("Factor(", nlevels(x), ")"))
    if (inherits(x, "Date")) return("Date")
    if (inherits(x, "POSIXt")) return("POSIXt")
    if (is.integer(x)) return("int")
    if (is.numeric(x)) return("num")
    if (is.logical(x)) return("logi")
    if (is.character(x)) return("chr")
    class(x)[1L]
  }
  e$.rcs_table_page <- function(name, source = "global", page = 1L, page_size = 100L, sort_col = "", sort_dir = "asc", filter = "") {
    df <- e$.rcs_resolve_table(name, source)
    total_rows <- nrow(df)
    total_cols <- ncol(df)
    rn <- rownames(df)
    if (is.null(rn)) rn <- as.character(seq_len(total_rows))
    row_indices <- seq_len(total_rows)
    if (nzchar(filter) && total_rows > 0L && total_cols > 0L) {
      q <- tolower(filter)
      keep <- grepl(q, tolower(rn), fixed = TRUE)
      for (j in seq_len(total_cols)) {
        col_txt <- tolower(as.character(df[[j]]))
        col_txt[is.na(col_txt)] <- "na"
        keep <- keep | grepl(q, col_txt, fixed = TRUE)
      }
      row_indices <- row_indices[keep]
    }
    filtered_rows <- length(row_indices)
    if (nzchar(sort_col) && sort_col %in% names(df) && filtered_rows > 1L) {
      vec <- df[[sort_col]][row_indices]
      ord <- order(vec, decreasing = identical(sort_dir, "desc"), na.last = TRUE)
      row_indices <- row_indices[ord]
    }
    page <- max(1L, as.integer(page))
    page_size <- max(1L, min(1000L, as.integer(page_size)))
    start_idx <- (page - 1L) * page_size + 1L
    end_idx <- min(filtered_rows, page * page_size)
    slice_idx <- if (filtered_rows > 0L && start_idx <= filtered_rows) row_indices[seq.int(start_idx, end_idx)] else integer()
    cols_meta <- lapply(names(df), function(cn) {
      x <- df[[cn]]
      list(name = cn, type = e$.rcs_col_type(x), naCount = sum(is.na(x)))
    })
    rows_out <- lapply(slice_idx, function(ri) {
      vals <- lapply(seq_len(total_cols), function(j) {
        v <- df[[j]][[ri]]
        if (is.na(v)) NULL else as.character(v)
      })
      list(rowIndex = ri, rowName = rn[[ri]], values = vals)
    })
    editable <- identical(source, "global") && exists(name, envir = globalenv(), inherits = FALSE) && is.data.frame(get(name, envir = globalenv()))
    list(
      ok = TRUE, name = name, source = source, editable = editable,
      totalRows = total_rows, filteredRows = filtered_rows, totalCols = total_cols,
      page = page, pageSize = page_size, columns = cols_meta, rows = rows_out
    )
  }
  e$.rcs_col_summary <- function(name, source = "global", col) {
    df <- e$.rcs_resolve_table(name, source)
    if (!col %in% names(df)) stop("Column not found: ", col)
    x <- df[[col]]
    na_count <- sum(is.na(x))
    n_total <- length(x)
    valid <- x[!is.na(x)]
    if (is.numeric(x)) {
      if (!length(valid)) {
        return(list(ok = TRUE, col = col, kind = "numeric", type = e$.rcs_col_type(x), n = n_total, naCount = na_count))
      }
      qs <- as.numeric(stats::quantile(valid, probs = c(0, 0.25, 0.5, 0.75, 1), names = FALSE))
      return(list(
        ok = TRUE, col = col, kind = "numeric", type = e$.rcs_col_type(x),
        n = n_total, naCount = na_count,
        min = qs[1], q1 = qs[2], median = qs[3], mean = mean(valid),
        q3 = qs[4], max = qs[5], sd = if (length(valid) > 1L) stats::sd(valid) else 0
      ))
    }
    tab <- sort(table(as.character(valid)), decreasing = TRUE)
    top_n <- head(tab, 6L)
    top_levels <- lapply(names(top_n), function(k) list(label = k, count = as.integer(top_n[[k]])))
    list(
      ok = TRUE, col = col, kind = "categorical", type = e$.rcs_col_type(x),
      n = n_total, naCount = na_count, nUnique = length(tab), topLevels = top_levels
    )
  }
  e$.rcs_edit_cell <- function(name, row_idx, col_name, raw_val) {
    if (!exists(name, envir = globalenv(), inherits = FALSE)) stop("Data frame not found: ", name)
    df <- get(name, envir = globalenv())
    if (!is.data.frame(df)) stop("Object is not a data.frame: ", name)
    if (!col_name %in% names(df)) stop("Column not found: ", col_name)
    ri <- as.integer(row_idx)
    if (is.na(ri) || ri < 1L || ri > nrow(df)) stop("Row index out of range")
    col <- df[[col_name]]
    is_na <- is.null(raw_val) || identical(trimws(as.character(raw_val)), "") || identical(trimws(as.character(raw_val)), "NA")
    if (is_na) {
      col[ri] <- NA
    } else if (is.factor(col)) {
      s <- as.character(raw_val)
      if (!s %in% levels(col)) levels(col) <- c(levels(col), s)
      col[ri] <- s
    } else if (is.integer(col)) {
      v <- suppressWarnings(as.integer(raw_val))
      if (is.na(v)) v <- suppressWarnings(as.numeric(raw_val))
      if (is.na(v)) stop("Invalid integer value: ", raw_val)
      col[ri] <- v
    } else if (is.numeric(col)) {
      v <- suppressWarnings(as.numeric(raw_val))
      if (is.na(v)) stop("Invalid numeric value: ", raw_val)
      col[ri] <- v
    } else if (is.logical(col)) {
      v <- as.logical(toupper(trimws(as.character(raw_val))))
      if (is.na(v)) stop("Invalid logical value (use TRUE or FALSE)")
      col[ri] <- v
    } else if (inherits(col, "Date")) {
      col[ri] <- as.Date(raw_val)
    } else {
      col[ri] <- as.character(raw_val)
    }
    df[[col_name]] <- col
    assign(name, df, envir = globalenv())
    list(ok = TRUE, name = name, rowIndex = ri, colName = col_name, value = if (is.na(df[[col_name]][ri])) NULL else as.character(df[[col_name]][ri]))
  }
  e$.rcs_add_row <- function(name) {
    if (!exists(name, envir = globalenv(), inherits = FALSE)) stop("Data frame not found: ", name)
    df <- get(name, envir = globalenv())
    if (!is.data.frame(df)) stop("Object is not a data.frame: ", name)
    new_row <- lapply(df, function(col) {
      if (is.factor(col)) factor(NA, levels = levels(col), ordered = is.ordered(col))
      else if (is.integer(col)) NA_integer_
      else if (is.numeric(col)) NA_real_
      else if (is.logical(col)) NA
      else if (inherits(col, "Date")) as.Date(NA)
      else NA_character_
    })
    df <- rbind(df, as.data.frame(new_row, stringsAsFactors = FALSE))
    assign(name, df, envir = globalenv())
    list(ok = TRUE, name = name, totalRows = nrow(df))
  }
  e$.rcs_add_col <- function(name, col_name, default_val = "NA") {
    if (!exists(name, envir = globalenv(), inherits = FALSE)) stop("Data frame not found: ", name)
    df <- get(name, envir = globalenv())
    if (!is.data.frame(df)) stop("Object is not a data.frame: ", name)
    col_name <- make.names(trimws(as.character(col_name)))
    if (!nzchar(col_name)) stop("Invalid column name")
    dv <- trimws(as.character(default_val))
    if (!nzchar(dv) || identical(dv, "NA")) {
      vec <- rep(NA_real_, nrow(df))
    } else if (!is.na(suppressWarnings(as.numeric(dv)))) {
      vec <- rep(as.numeric(dv), nrow(df))
    } else if (toupper(dv) %in% c("TRUE", "FALSE")) {
      vec <- rep(as.logical(toupper(dv)), nrow(df))
    } else {
      vec <- rep(dv, nrow(df))
    }
    df[[col_name]] <- vec
    assign(name, df, envir = globalenv())
    list(ok = TRUE, name = name, colName = col_name, totalCols = ncol(df))
  }
  e$.rcs_json <- function(obj) {
    if (requireNamespace("jsonlite", quietly = TRUE)) {
      return(as.character(jsonlite::toJSON(obj, auto_unbox = TRUE, null = "null")))
    }
    "{}"
  }
  studio_view <- function(x, title) {
    expr <- substitute(x)
    if (missing(title)) title <- paste(deparse(expr), collapse = " ")
    sym_name <- if (is.symbol(expr)) as.character(expr) else NULL
    if (!is.null(sym_name) && exists(sym_name, envir = globalenv(), inherits = FALSE)) {
      payload <- e$.rcs_json(list(name = sym_name, title = as.character(title)[1L], source = "global"))
    } else {
      e$.rcs_view_seq <- e$.rcs_view_seq + 1L
      cid <- paste0(".view_", e$.rcs_view_seq)
      assign(cid, e$.rcs_to_df(x), envir = e$.rcs_view_cache)
      payload <- e$.rcs_json(list(name = cid, title = as.character(title)[1L], source = "cache"))
    }
    cat("\\n__RCS_VIEW__", payload, "__RCS_VIEW_END__\\n", sep = "")
    invisible(NULL)
  }
  assign("View", studio_view, envir = e)
  assign("patch_view", function() invisible(NULL), envir = e)
  for (env in Filter(Negate(is.null), list(asNamespace("utils"), if ("package:utils" %in% search()) as.environment("package:utils")))) {
    try({
      locked <- bindingIsLocked("View", env)
      if (locked) unlockBinding("View", env)
      assign("View", studio_view, envir = env)
      if (locked) lockBinding("View", env)
    }, silent = TRUE)
  }
}
`;

  function updateStatusRDom(text) {
    const el = document.getElementById('statusR');
    if (el) el.textContent = text;
  }

  async function bootWebR() {
    if (webRReady && webR) return webR;
    if (webRBootPromise) return webRBootPromise;

    webRBootPromise = (async () => {
      try {
        updateStatusRDom('R: webR (loading...)');
        emit('r:output', { stream: 'stdout', text: 'Initializing webR (WebAssembly R runtime)...\n' });
        const mod = await import(WEBR_CDN);
        const { WebR, ChannelType } = mod;
        const wr = new WebR({ channelType: ChannelType.PostMessage });
        await wr.init();
        webR = wr;

        // Write runner.R & webR tcltk/Rcmdr/TeachStat shim into webR virtual FS and initialize harness
        await wr.FS.writeFile('/tmp/runner.R', new TextEncoder().encode(runnerRSource));
        if (webrTcltkShimRSource) {
          await wr.FS.writeFile('/tmp/webr-tcltk-shim.R', new TextEncoder().encode(webrTcltkShimRSource));
        }
        await syncAllVfsToWebR(wr);
        await wr.evalRVoid(HARNESS_R);
        if (webrTcltkShimRSource) {
          await wr.evalRVoid('try({ source("/tmp/webr-tcltk-shim.R"); install_webr_tcltk_shims() }, silent = TRUE)');
        }

        // Read R version
        try {
          webRVersion = await wr.evalRString('paste(R.version$major, R.version$minor, sep = ".")');
        } catch {
          webRVersion = '4.5';
        }

        // Install jsonlite (small & fast; required for Table Viewer & Help JSON RPC)
        try {
          await wr.installPackages(['jsonlite'], { quiet: true });
        } catch {
          // ignore if offline
        }

        webRReady = true;
        webRBootError = null;
        const verLabel = `${webRVersion} (webR)`;
        updateStatusRDom(`R ${verLabel}`);
        emit('r:version', verLabel);
        emit('r:output', {
          stream: 'stdout',
          text: `webR ${webRVersion} ready! CRAN WebAssembly packages can be installed on demand via install.packages("pkg") or the R Commander menu.\n`
        });
        emit('lsp:status', 'fallback');
        return wr;
      } catch (err) {
        webRBootError = err?.message || String(err);
        webRBootPromise = null;
        updateStatusRDom('R: webR error');
        emit('r:output', { stream: 'stderr', text: `Failed to initialize webR: ${webRBootError}\n` });
        throw err;
      }
    })();

    return webRBootPromise;
  }

  // Start booting webR immediately in the background
  bootWebR().catch(() => {});

  async function ensureWebR() {
    return bootWebR();
  }

  const BASE_R_PKGS = new Set([
    'base', 'stats', 'utils', 'graphics', 'grDevices', 'datasets', 'methods',
    'tools', 'parallel', 'splines', 'stats4', 'tcltk', 'tcltk2', 'compiler', 'grid', 'webr',
    'Rcmdr', 'RcmdrPlugin.TeachStat'
  ]);

  function extractReferencedPackages(code) {
    const found = new Set();
    // Strip comments so commented-out library() calls don't trigger installs
    const noComments = String(code || '').replace(/#[^\n]*/g, '');
    for (const m of noComments.matchAll(/\b(?:library|require|requireNamespace)\s*\(\s*(?:package\s*=\s*)?['"]?([A-Za-z][A-Za-z0-9.]*)['"]?/g)) {
      if (!BASE_R_PKGS.has(m[1])) found.add(m[1]);
    }
    for (const m of noComments.matchAll(/\b([A-Za-z][A-Za-z0-9.]*):::?[A-Za-z.]/g)) {
      if (!BASE_R_PKGS.has(m[1])) found.add(m[1]);
    }
    return [...found];
  }

  function extractMissingPkg(msg) {
    const m = /there is no package called ['‘"`]([^'’"`]+)['’"`]/i.exec(String(msg || ''));
    if (m && /^[A-Za-z][A-Za-z0-9.]*$/.test(m[1])) return m[1];
    return '';
  }

  async function installWebRPackages(pkgs = []) {
    const list = [...new Set((pkgs || []).filter((p) => typeof p === 'string' && /^[A-Za-z][A-Za-z0-9.]*$/.test(p) && !BASE_R_PKGS.has(p)))];
    if (!list.length) return { ok: true, installed: [] };
    const wr = await ensureWebR();
    const missing = [];
    for (const p of list) {
      try {
        const has = await wr.evalRBoolean(`requireNamespace(${JSON.stringify(p)}, quietly = TRUE)`);
        if (!has) missing.push(p);
      } catch {
        missing.push(p);
      }
    }
    if (!missing.length) return { ok: true, installed: [] };
    emit('r:output', {
      stream: 'stdout',
      text: `Installing CRAN WebAssembly package(s): ${missing.join(', ')}...\n`
    });
    try {
      await wr.installPackages(missing, { quiet: false });
      symbolCache = null;
      return { ok: true, installed: missing };
    } catch (err) {
      emit('r:output', {
        stream: 'stderr',
        text: `Package install warning (${missing.join(', ')}): ${err?.message || err}\n`
      });
      return { ok: false, error: err?.message || String(err) };
    }
  }

  function processViewMarkers(text) {
    const re = /__RCS_VIEW__(.*?)__RCS_VIEW_END__/g;
    let match;
    let cleaned = String(text || '');
    while ((match = re.exec(cleaned)) !== null) {
      try {
        const payload = JSON.parse(match[1]);
        if (payload && payload.name) emit('r:viewTable', payload);
      } catch {
        // ignore
      }
    }
    cleaned = cleaned.replace(/\n?__RCS_VIEW__.*?__RCS_VIEW_END__\n?/g, '');
    return cleaned;
  }

  let hasCompletedFirstRun = false;

  async function runCodeInWebR(code, opts = {}) {
    return enqueueR(async () => {
      if (!hasCompletedFirstRun && !opts.silent) {
        const lang = rcmdr ? rcmdr.getLanguage() : 'es';
        emit('r:output', {
          stream: 'stdout',
          text:
            lang === 'en'
              ? 'First run of this webR session: this may take a few seconds while the runtime warms up (and downloads any needed CRAN packages). Subsequent runs will be much faster.\n'
              : 'Primera ejecucion de esta sesion webR: puede tardar unos segundos mientras se prepara el entorno (y se descargan los paquetes CRAN necesarios). Las siguientes ejecuciones seran mucho mas rapidas.\n'
        });
      }
      const wr = await ensureWebR();
      let rawCode = String(code ?? '').replace(/\r\n?/g, '\n');
      if (/^\s*```+\s*\{\s*[rR]\b/m.test(rawCode)) {
        const extracted = extractRmdChunks(rawCode).map((c) => c.code).join('\n\n');
        if (extracted.trim()) rawCode = extracted;
      }
      const transformed = rewriteSuperscripts(rawCode);
      if (!transformed.trim()) return { ok: true, stdout: '', stderr: '', plots: [] };

      // Pre-install explicitly required packages AND packages referenced via library()/require()/pkg::
      const autoPkgs = [
        ...(Array.isArray(opts.require) ? opts.require : []),
        ...extractReferencedPackages(transformed)
      ];
      if (autoPkgs.length) {
        await installWebRPackages(autoPkgs);
      }

      const plotDir = `/tmp/rcs_plots_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
      await ensureWebRDir(wr, plotDir);

      const skipHelp = opts.skipHelp !== false ? 'TRUE' : 'FALSE';
      const limitOutput = opts.limitOutput !== false ? 'TRUE' : 'FALSE';
      const maxItems = Math.max(1, Math.min(1000000, Math.floor(Number(opts.maxOutputItems) || 24)));
      const fixedNotation = opts.fixedNotation === true ? 'TRUE' : 'FALSE';
      const quiet = opts.quiet === false ? 'FALSE' : 'TRUE';
      const skipCmds = Array.isArray(opts.skipCommands) && opts.skipCommands.length
        ? `c(${opts.skipCommands.map((s) => JSON.stringify(String(s))).join(', ')})`
        : 'character()';
      const reqPkgs = Array.isArray(opts.require) && opts.require.length
        ? `c(${opts.require.map((s) => JSON.stringify(String(s))).join(', ')})`
        : 'character()';

      let stdoutAll = '';
      let stderrAll = '';
      let ok = true;

      for (let attempt = 0; attempt < 4; attempt++) {
        const useSvg = await wr.evalRBoolean('requireNamespace("svglite", quietly = TRUE)').catch(() => false);
        const plotScript = `
.rcs_plot_dir <- ${JSON.stringify(plotDir)}
.rcs_use_svg <- ${useSvg ? 'TRUE' : 'FALSE'}
.rcs_dev_opened <- FALSE
try({
  if (.rcs_use_svg) {
    svglite::svglite(file.path(.rcs_plot_dir, "plot_%03d.svg"), width = 7.4, height = 4.9)
  } else {
    grDevices::png(file.path(.rcs_plot_dir, "plot_%03d.png"), width = 740, height = 490, res = 96)
  }
  .rcs_dev_opened <- TRUE
}, silent = TRUE)
.rcs_err <- NULL
tryCatch({
  run_code(
    ${rawRString(transformed)},
    skip_help = ${skipHelp},
    skip_commands = ${skipCmds},
    limit_output = ${limitOutput},
    max_output_items = ${maxItems}L,
    require = ${reqPkgs},
    quiet = ${quiet},
    syntax_colors = FALSE,
    fixed_notation = ${fixedNotation}
  )
}, error = function(e) {
  .rcs_err <<- conditionMessage(e)
})
if (.rcs_dev_opened && grDevices::dev.cur() > 1L) {
  try(grDevices::dev.off(), silent = TRUE)
}
if (!is.null(.rcs_err)) stop(.rcs_err, call. = FALSE)
`;

        const shelter = await new wr.Shelter();
        try {
          const cap = await shelter.captureR(plotScript, {
            withAutoprint: false,
            captureStreams: true,
            captureConditions: false
          });
          // Preserve exact chronological order of stdout & stderr (e.g., library() messages before final result)
          let outChunk = '';
          let errChunk = '';
          const orderedChunks = [];
          for (const item of cap.output || []) {
            if (item.type !== 'stdout' && item.type !== 'stderr') continue;
            const line = item.data + '\n';
            if (item.type === 'stdout') outChunk += line;
            else errChunk += line;
            const last = orderedChunks[orderedChunks.length - 1];
            if (last && last.stream === item.type) last.text += line;
            else orderedChunks.push({ stream: item.type, text: line });
          }
          outChunk = processViewMarkers(outChunk);
          const missingFromStream = extractMissingPkg(errChunk || outChunk);
          if (missingFromStream && !autoInstallTried.has(missingFromStream)) {
            autoInstallTried.add(missingFromStream);
            const inst = await installWebRPackages([missingFromStream]);
            if (inst.ok) continue;
          }
          if (outChunk) stdoutAll += outChunk;
          if (errChunk) stderrAll += errChunk;
          if (!opts.silent) {
            for (const ch of orderedChunks) {
              const text = ch.stream === 'stdout' ? processViewMarkers(ch.text) : ch.text;
              if (text) emit('r:output', { stream: ch.stream, text });
            }
          }
          ok = true;
          break;
        } catch (err) {
          const msg = err?.message || String(err);
          const missingPkg = extractMissingPkg(msg);
          if (missingPkg && !autoInstallTried.has(missingPkg)) {
            autoInstallTried.add(missingPkg);
            const inst = await installWebRPackages([missingPkg]);
            if (inst.ok) {
              // Retry now that the CRAN WASM package is installed!
              continue;
            }
          }
          ok = false;
          const errLine = msg.startsWith('Error') ? msg + '\n' : `Error: ${msg}\n`;
          stderrAll += errLine;
          if (!opts.silent) emit('r:output', { stream: 'stderr', text: errLine });
          break;
        } finally {
          await shelter.purge();
        }
      }

      // Collect generated SVG or PNG plots
      const plots = [];
      try {
        const files = await wr.evalRString(`paste(sort(list.files(${JSON.stringify(plotDir)}, full.names = TRUE)), collapse = "\\n")`);
        const list = files ? files.split('\n').filter(Boolean) : [];
        for (const f of list) {
          try {
            const bytes = await wr.FS.readFile(f);
            if (!bytes || !bytes.length) continue;
            if (f.endsWith('.svg')) {
              const svgText = new TextDecoder().decode(bytes);
              if (isNonEmptyPlotSvg(svgText)) plots.push(svgText);
            } else if (f.endsWith('.png')) {
              const b64 = uint8ToBase64(bytes);
              plots.push(
                `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 740 490" width="740" height="490">` +
                  `<rect width="100%" height="100%" fill="#ffffff"/>` +
                  `<image width="740" height="490" href="data:image/png;base64,${b64}"/>` +
                  `</svg>`
              );
            }
          } catch {
            // ignore unreadable plot file
          }
          try {
            await wr.FS.unlink(f);
          } catch {
            // ignore
          }
        }
        try {
          await wr.FS.rmdir(plotDir);
        } catch {
          // ignore
        }
      } catch {
        // ignore plot dir read error
      }

      hasCompletedFirstRun = true;
      return { ok, stdout: stdoutAll, stderr: stderrAll, plots };
    });
  }

  async function queryRInWebR(expr) {
    return enqueueR(async () => {
      const wr = await ensureWebR();
      try {
        const res = await wr.evalRString(`paste(tryCatch(as.character(eval(parse(text = ${rawRString(expr)}), globalenv())), error = function(e) character()), collapse = "\\n")`);
        return res ? res.split('\n') : [];
      } catch {
        return [];
      }
    });
  }

  async function snapshotInWebR() {
    const lines = await queryRInWebR('session_info()');
    lastSnapshot = parseSessionInfo(lines);
    return lastSnapshot;
  }

  async function evalJsonInWebR(rExpr) {
    return enqueueR(async () => {
      const wr = await ensureWebR();
      try {
        const jsonStr = await wr.evalRString(`
local({
  res <- tryCatch(${rExpr}, error = function(e) list(ok = FALSE, error = conditionMessage(e)))
  .rcs_json(res)
})
`);
        return JSON.parse(jsonStr);
      } catch (err) {
        return { ok: false, error: err?.message || String(err) };
      }
    });
  }

  // --- R Help & Hover in webR ---
  async function getFunctionHelp(fnName, pkg = '') {
    const cleanFn = String(fnName || '').trim();
    const cleanPkg = String(pkg || '').trim();
    if (!cleanFn) return { ok: false };
    const cacheKey = `${cleanPkg}::${cleanFn}`;
    if (fnHelpCache.has(cacheKey)) return fnHelpCache.get(cacheKey);

    const rCode = `
local({
  fn <- ${JSON.stringify(cleanFn)}
  pkg <- ${JSON.stringify(cleanPkg)}
  h <- tryCatch(
    if (nzchar(pkg)) utils::help(topic = (fn), package = (pkg)) else utils::help(topic = (fn)),
    error = function(e) character()
  )
  if (!length(h)) return(list(ok = FALSE))
  rd <- tryCatch(utils:::.getHelpFile(h[1L]), error = function(e) NULL)
  if (is.null(rd)) return(list(ok = FALSE))
  txt <- paste(utils::capture.output(tools::Rd2txt(rd, out = "", options = list(underline_titles = FALSE))), collapse = "\\n")
  txt <- gsub("_\\b", "", txt, fixed = TRUE)
  pkg_found <- if (nzchar(pkg)) pkg else basename(dirname(dirname(as.character(h[1L]))))
  extract_sec <- function(name) {
    m <- regexpr(paste0("(?m)^", name, ":\\n([\\s\\S]*?)(?=\\n[A-Z][A-Za-z ]+:\\n|$)"), txt, perl = TRUE)
    if (m[1L] < 0L) return("")
    s <- regmatches(txt, m)
    trimws(sub(paste0("^", name, ":\\n"), "", s))
  }
  first_line <- trimws(strsplit(txt, "\\n", fixed = TRUE)[[1L]][1L])
  usage <- extract_sec("Usage")
  desc <- extract_sec("Description")
  args_txt <- extract_sec("Arguments")
  ex_txt <- extract_sec("Examples")
  params <- character()
  obj <- tryCatch(
    if (nzchar(pkg_found) && requireNamespace(pkg_found, quietly = TRUE)) getExportedValue(pkg_found, fn) else get(fn, mode = "function"),
    error = function(e) NULL
  )
  if (is.function(obj)) {
    fms <- formals(obj)
    if (length(fms)) params <- names(fms)
  }
  list(
    ok = TRUE,
    fn = fn,
    package = pkg_found,
    title = first_line,
    usage = usage,
    description = desc,
    arguments = args_txt,
    examples = ex_txt,
    params = as.list(params),
    fullText = txt
  )
})
`;
    const res = await evalJsonInWebR(rCode);
    if (res && res.ok) fnHelpCache.set(cacheKey, res);
    return res || { ok: false };
  }

  async function searchHelpInWebR(query, limit = 30) {
    const rCode = `
local({
  hs <- tryCatch(utils::help.search(${JSON.stringify(String(query || ''))}, agrep = FALSE), error = function(e) NULL)
  if (is.null(hs) || !nrow(hs$matches)) return(list(total = 0L, matches = list()))
  df <- hs$matches
  n <- min(nrow(df), ${Number(limit) || 30}L)
  matches <- lapply(seq_len(n), function(i) {
    list(topic = as.character(df$Topic[i]), package = as.character(df$Package[i]), title = as.character(df$Title[i]))
  })
  list(total = nrow(df), matches = matches)
})
`;
    return (await evalJsonInWebR(rCode)) || { total: 0, matches: [] };
  }

  async function suggestHelpTopicsInWebR(query, limit = 12) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return { ok: true, items: [] };
    const syms = await getSymbolCatalog();
    const items = syms
      .filter((s) => s.label.toLowerCase().includes(q))
      .slice(0, limit)
      .map((s) => ({ kind: 'r', topic: s.label, package: s.pkg || 'base' }));
    return { ok: true, items };
  }

  async function getSymbolCatalog() {
    if (symbolCache) return symbolCache;
    if (!webRReady) return [];
    const lines = await queryRInWebR(`
local({
  pkgs <- grep("^package:", search(), value = TRUE)
  out <- character()
  for (p in pkgs) {
    pn <- sub("^package:", "", p)
    nms <- tryCatch(ls(p), error = function(e) character())
    if (length(nms)) out <- c(out, paste0(nms, "\\t", pn))
  }
  unique(out)
})
`);
    const list = [];
    for (const line of lines) {
      const [label, pkg] = line.split('\t');
      if (label) list.push({ label, pkg: pkg || 'base', kind: 3, detail: pkg || 'base' });
    }
    symbolCache = list;
    return list;
  }

  // --- Live R Syntax Checking (Diagnostics) ---
  const diagTimers = new Map();
  function extractRmdChunks(text) {
    const lines = String(text || '').split(/\r?\n/);
    const chunks = [];
    let inChunk = false;
    let startLine = 1;
    let buf = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!inChunk && /^\s*```+\s*\{\s*[rR]\b[^}]*\}\s*$/.test(line)) {
        inChunk = true;
        startLine = i + 2;
        buf = [];
      } else if (inChunk && /^\s*```+\s*$/.test(line)) {
        chunks.push({ startLine, code: buf.join('\n') });
        inChunk = false;
        buf = [];
      } else if (inChunk) {
        buf.push(line);
      }
    }
    return chunks;
  }

  function scheduleSyntaxCheck(uri, text, isRmd) {
    if (!uri) return;
    if (diagTimers.has(uri)) clearTimeout(diagTimers.get(uri));
    diagTimers.set(
      uri,
      setTimeout(async () => {
        if (!webRReady) return;
        const diagnostics = [];
        const hasFences = /^\s*```+\s*\{\s*[rR]\b/m.test(String(text || ''));
        const segments = isRmd || hasFences
          ? extractRmdChunks(text)
          : [{ startLine: 1, code: String(text || '') }];
        for (const seg of segments) {
          if (!seg.code.trim()) continue;
          const code = rewriteSuperscripts(seg.code).replace(/\r\n?/g, '\n');
          const res = await evalJsonInWebR(`
tryCatch({
  parse(text = ${rawRString(code)})
  list(ok = TRUE)
}, error = function(e) {
  list(ok = FALSE, message = conditionMessage(e))
})
`);
          if (res && res.ok === false && res.message) {
            const m = /:(\d+):(\d+):/.exec(res.message);
            const line = m ? seg.startLine + Math.max(0, Number(m[1]) - 1) : seg.startLine;
            const col = m ? Math.max(1, Number(m[2])) : 1;
            diagnostics.push({
              severity: 1,
              message: res.message.replace(/^<text>:\d+:\d+:\s*/, ''),
              startLine: line,
              startCol: col,
              endLine: line,
              endCol: col + 4,
              source: 'R parse'
            });
          }
        }
        emit('lsp:diagnostics', { uri, diagnostics, source: 'syntax' });
      }, 450)
    );
  }

  // --- In-browser R Markdown Knit (Zero-Pandoc, executes R chunks in webR!) ---
  async function knitRmdInWeb({ content = '', title = 'Report' } = {}) {
    let src = rewriteSuperscriptsInRmd(String(content || ''));
    let docTitle = title;
    let docAuthor = '';
    let docDate = '';

    // Parse YAML frontmatter
    const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(src);
    if (fmMatch) {
      const fm = fmMatch[1];
      const tm = /^title:\s*["']?([^"'\n]+)["']?/m.exec(fm);
      const am = /^author:\s*["']?([^"'\n]+)["']?/m.exec(fm);
      const dm = /^date:\s*["']?([^"'\n]+)["']?/m.exec(fm);
      if (tm) docTitle = tm[1].trim();
      if (am) docAuthor = am[1].trim();
      if (dm) docDate = dm[1].trim() === 'AUTOMATIC' ? new Date().toLocaleDateString() : dm[1].trim();
      src = src.slice(fmMatch[0].length);
    }

    const escHtml = (s) =>
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');

    const parts = [];
    const lines = src.split(/\r?\n/);
    let i = 0;
    let mdBuf = [];

    const flushMd = () => {
      if (!mdBuf.length) return;
      const mdText = mdBuf.join('\n');
      mdBuf = [];
      if (window.StudioMarkdownPreview?.renderMarkdown) {
        parts.push(window.StudioMarkdownPreview.renderMarkdown(mdText));
      } else {
        parts.push(`<pre>${escHtml(mdText)}</pre>`);
      }
    };

    while (i < lines.length) {
      const m = /^\s*```+\s*\{\s*[rR]\b([^}]*)\}\s*$/.exec(lines[i]);
      if (m) {
        flushMd();
        const optsStr = m[1] || '';
        const echo = !/echo\s*=\s*FALSE/i.test(optsStr);
        const doEval = !/eval\s*=\s*FALSE/i.test(optsStr);
        const include = !/include\s*=\s*FALSE/i.test(optsStr);
        i++;
        const codeLines = [];
        while (i < lines.length && !/^\s*```+\s*$/.test(lines[i])) {
          codeLines.push(lines[i]);
          i++;
        }
        i++; // skip closing fence
        const chunkCode = codeLines.join('\n');
        if (include && echo && chunkCode.trim()) {
          parts.push(`<pre class="rmd-code"><code>${escHtml(chunkCode)}</code></pre>`);
        }
        if (doEval && chunkCode.trim()) {
          const res = await runCodeInWebR(chunkCode, { quiet: true, silent: true, limitOutput: false });
          if (include) {
            const combined = [res.stdout, res.stderr].filter(Boolean).join('').trim();
            if (combined) {
              parts.push(`<pre class="rmd-out">${escHtml(combined)}</pre>`);
            }
            for (const svg of res.plots || []) {
              parts.push(`<div class="rmd-plot">${svg}</div>`);
            }
          }
        }
      } else {
        mdBuf.push(lines[i]);
        i++;
      }
    }
    flushMd();

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escHtml(docTitle)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; max-width: 860px; margin: 32px auto; padding: 0 24px; color: #1e2028; background: #fff; line-height: 1.6; }
  h1, h2, h3 { color: #11131a; border-bottom: 1px solid #eaecef; padding-bottom: 4px; }
  .meta { color: #5c6370; font-size: 0.92em; margin-bottom: 24px; }
  pre.rmd-code { background: #282a36; color: #f8f8f2; padding: 12px 14px; border-radius: 6px; overflow-x: auto; font-size: 13px; }
  pre.rmd-out { background: #f6f8fa; color: #24292e; border-left: 3px solid #6272a4; padding: 10px 14px; border-radius: 4px; overflow-x: auto; font-size: 12.5px; }
  .rmd-plot { margin: 16px 0; text-align: center; }
  .rmd-plot svg { max-width: 100%; height: auto; border: 1px solid #e1e4e8; border-radius: 6px; }
  table { border-collapse: collapse; margin: 12px 0; }
  th, td { border: 1px solid #d0d7de; padding: 6px 10px; }
  th { background: #f6f8fa; }
</style>
</head>
<body>
  <h1>${escHtml(docTitle)}</h1>
  ${docAuthor || docDate ? `<div class="meta">${escHtml([docAuthor, docDate].filter(Boolean).join(' · '))}</div>` : ''}
  ${parts.join('\n')}
</body>
</html>`;

    return { ok: true, html };
  }

  // --- Browser .rnote Parser (using DecompressionStream('gzip') + Canvas) ---
  async function parseRnoteInBrowser(bytes, fileName = 'note.rnote') {
    let jsonBytes = bytes;
    if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
      if (typeof DecompressionStream === 'undefined') {
        return { ok: false, error: 'Browser does not support DecompressionStream("gzip")' };
      }
      const ds = new DecompressionStream('gzip');
      const stream = new Blob([bytes]).stream().pipeThrough(ds);
      const ab = await new Response(stream).arrayBuffer();
      jsonBytes = new Uint8Array(ab);
    }
    const parsed = JSON.parse(new TextDecoder('utf-8').decode(jsonBytes));
    const es = parsed?.data?.engine_snapshot || parsed?.engine_snapshot || parsed?.data || parsed;
    if (!es || typeof es !== 'object') return { ok: false, error: 'Unrecognized .rnote document structure' };

    const colorToCss = (c) => {
      if (!c || typeof c !== 'object') return null;
      const r = Math.round(Math.max(0, Math.min(1, Number(c.r) || 0)) * 255);
      const g = Math.round(Math.max(0, Math.min(1, Number(c.g) || 0)) * 255);
      const b = Math.round(Math.max(0, Math.min(1, Number(c.b) || 0)) * 255);
      const a = Math.max(0, Math.min(1, c.a === undefined ? 1 : Number(c.a)));
      if (a <= 0.001) return null;
      return a >= 0.999 ? `rgb(${r},${g},${b})` : `rgba(${r},${g},${b},${Number(a.toFixed(3))})`;
    };
    const extractAffine2d = (tr) => {
      const a = tr?.affine;
      return Array.isArray(a) && a.length >= 9 ? [a[0], a[1], a[3], a[4], a[6], a[7]] : [1, 0, 0, 1, 0, 0];
    };
    const applyAffine = (aff, x, y) => [aff[0] * x + aff[2] * y + aff[4], aff[1] * x + aff[3] * y + aff[5]];
    const extractStyle = (st) => {
      if (!st || typeof st !== 'object') return { width: 2, strokeColor: '#ffffff', fillColor: null, pressureCurve: 'const', lineStyle: 'solid', lineCap: 'round' };
      const inner = st.smooth || st.rough || st.textured || st.solid || Object.values(st)[0] || {};
      return {
        width: Number(inner.stroke_width ?? inner.width ?? 2) || 2,
        strokeColor: colorToCss(inner.stroke_color ?? inner.color),
        fillColor: colorToCss(inner.fill_color),
        pressureCurve: typeof inner.pressure_curve === 'string' ? inner.pressure_curve : 'const',
        lineStyle: typeof inner.line_style === 'string' ? inner.line_style : 'solid',
        lineCap: typeof inner.line_cap === 'string' ? inner.line_cap : 'round'
      };
    };

    const doc = es.document || {};
    const bg = doc.config?.background || {};
    const fmt = doc.config?.format || {};
    const scs = Array.isArray(es.stroke_components) ? es.stroke_components : [];
    const ccs = Array.isArray(es.chrono_components) ? es.chrono_components : [];

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const expand = (x, y) => {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    };
    const expandRect = (aff, hx, hy) => {
      for (const [cx, cy] of [[-hx, -hy], [hx, -hy], [hx, hy], [-hx, hy]]) {
        const [px, py] = applyAffine(aff, cx, cy);
        expand(px, py);
      }
    };

    const items = [];
    const stats = { totalItems: 0, bitmaps: 0, vectors: 0, brushstrokes: 0, shapes: 0, texts: 0, fileSizeBytes: bytes.length };

    const entries = [];
    for (let i = 0; i < scs.length; i++) {
      if (!scs[i]?.value) continue;
      const cc = ccs[i]?.value || null;
      const layer = cc?.layer === 'document' ? -1 : typeof cc?.layer?.user_layer === 'number' ? cc.layer.user_layer : 0;
      entries.push({ idx: i, layer, t: typeof cc?.t === 'number' ? cc.t : i, value: scs[i].value });
    }
    entries.sort((a, b) => (a.layer - b.layer) || (a.t - b.t) || (a.idx - b.idx));

    for (const entry of entries) {
      const v = entry.value;
      if (v.vectorimage) {
        const vi = v.vectorimage;
        const hx = Number(vi.rectangle?.cuboid?.half_extents?.[0]) || 0;
        const hy = Number(vi.rectangle?.cuboid?.half_extents?.[1]) || 0;
        const affine = extractAffine2d(vi.rectangle?.transform);
        const svgData = typeof vi.svg_data === 'string' ? vi.svg_data : '';
        if (!svgData || hx <= 0 || hy <= 0) continue;
        expandRect(affine, hx, hy);
        items.push({ type: 'vector', halfExtents: [hx, hy], affine, dataUrl: `data:image/svg+xml;base64,${uint8ToBase64(new TextEncoder().encode(svgData))}` });
        stats.vectors++;
      } else if (v.brushstroke) {
        const bs = v.brushstroke;
        const p = bs.path;
        if (!p?.start || !Array.isArray(p.start.pos)) continue;
        const style = extractStyle(bs.style);
        const sx = Number(p.start.pos[0]) || 0, sy = Number(p.start.pos[1]) || 0;
        const sp = p.start.pressure === undefined ? 0.5 : Number(p.start.pressure);
        expand(sx, sy);
        const segs = [];
        for (const s of p.segments || []) {
          if (s?.lineto?.end?.pos) {
            const ex = Number(s.lineto.end.pos[0]) || 0, ey = Number(s.lineto.end.pos[1]) || 0;
            expand(ex, ey);
            segs.push(['L', ex, ey, s.lineto.end.pressure ?? 0.5]);
          } else if (s?.quadbezto?.end?.pos && Array.isArray(s.quadbezto.cp)) {
            const cpx = Number(s.quadbezto.cp[0]) || 0, cpy = Number(s.quadbezto.cp[1]) || 0;
            const ex = Number(s.quadbezto.end.pos[0]) || 0, ey = Number(s.quadbezto.end.pos[1]) || 0;
            expand(cpx, cpy); expand(ex, ey);
            segs.push(['Q', cpx, cpy, ex, ey, s.quadbezto.end.pressure ?? 0.5]);
          } else if (s?.cubbezto?.end?.pos && Array.isArray(s.cubbezto.cp1) && Array.isArray(s.cubbezto.cp2)) {
            const cp1x = Number(s.cubbezto.cp1[0]) || 0, cp1y = Number(s.cubbezto.cp1[1]) || 0;
            const cp2x = Number(s.cubbezto.cp2[0]) || 0, cp2y = Number(s.cubbezto.cp2[1]) || 0;
            const ex = Number(s.cubbezto.end.pos[0]) || 0, ey = Number(s.cubbezto.end.pos[1]) || 0;
            expand(cp1x, cp1y); expand(cp2x, cp2y); expand(ex, ey);
            segs.push(['C', cp1x, cp1y, cp2x, cp2y, ex, ey, s.cubbezto.end.pressure ?? 0.5]);
          }
        }
        items.push({ type: 'brush', style, start: [sx, sy, sp], segs });
        stats.brushstrokes++;
      } else if (v.textstroke && typeof v.textstroke.text === 'string' && v.textstroke.text) {
        const ts = v.textstroke;
        const affine = extractAffine2d(ts.transform);
        const tstyle = ts.text_style || {};
        const fontSize = Number(tstyle.font_size) || 24;
        expandRect(affine, ts.text.length * fontSize * 0.5, fontSize * 1.5);
        items.push({
          type: 'text',
          text: ts.text,
          affine,
          style: { fontFamily: tstyle.font_family || 'sans-serif', fontSize, color: colorToCss(tstyle.color) || '#ffffff', alignment: tstyle.alignment || 'start', fontWeight: tstyle.font_weight || 'normal', fontStyle: tstyle.font_style || 'normal' }
        });
        stats.texts++;
      }
    }
    stats.totalItems = items.length;
    if (!Number.isFinite(minX)) {
      minX = 0; minY = 0; maxX = 1200; maxY = 900;
    }
    return {
      ok: true,
      name: fileName,
      version: parsed.version || 'unknown',
      document: {
        layout: doc.config?.layout || 'infinite',
        format: { width: Number(fmt.width) || 0, height: Number(fmt.height) || 0, dpi: Number(fmt.dpi) || 96, orientation: fmt.orientation || 'portrait' },
        background: { color: colorToCss(bg.color) || '#111111', pattern: bg.pattern || 'none', patternSize: Array.isArray(bg.pattern_size) ? bg.pattern_size : [32, 32], patternColor: colorToCss(bg.pattern_color) || 'rgba(128,128,128,0.2)' }
      },
      camera: es.camera || null,
      bounds: { minX, minY, maxX, maxY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) },
      stats,
      items
    };
  }

  // --- Interactive webR REPL for the arf tab ---
  let arfLineBuf = '';
  let arfActive = false;
  function writeArfPrompt() {
    emit('arf:output', { stream: 'stdout', raw: '\x1b[38;5;141mwebr>\x1b[0m ', text: 'webr> ' });
  }
  async function execArfLine(code) {
    const trimmed = String(code || '').trim();
    if (!trimmed) {
      writeArfPrompt();
      return;
    }
    const res = await runCodeInWebR(trimmed, { quiet: true, silent: true, limitOutput: false });
    if (res.stdout) {
      emit('arf:output', { stream: 'stdout', raw: res.stdout.replace(/\n/g, '\r\n'), text: res.stdout });
    }
    if (res.stderr) {
      emit('arf:output', { stream: 'stderr', raw: `\x1b[31m${res.stderr.replace(/\n/g, '\r\n')}\x1b[0m`, text: res.stderr });
    }
    writeArfPrompt();
  }

  // --- Load Data File into webR ---
  async function loadDataFileInWebR(filePath) {
    const p = normPath(filePath);
    const ext = extName(p);
    const name = baseName(p).replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9._]/g, '_') || 'dataset';
    let code = '';
    if (ext === '.rdata' || ext === '.rda') {
      code = `load(${JSON.stringify(p)}, envir = globalenv())`;
    } else if (ext === '.rds') {
      code = `${name} <- readRDS(${JSON.stringify(p)})`;
    } else if (ext === '.tsv') {
      code = `${name} <- utils::read.delim(${JSON.stringify(p)}, stringsAsFactors = FALSE)`;
    } else if (ext === '.xlsx' || ext === '.xls') {
      code = `${name} <- as.data.frame(readxl::read_excel(${JSON.stringify(p)}))`;
    } else {
      code = `${name} <- utils::read.csv(${JSON.stringify(p)}, stringsAsFactors = FALSE)`;
    }
    const res = await runCodeInWebR(code, { quiet: true });
    const snap = await snapshotInWebR();
    return { ok: res.ok, stdout: res.stdout, stderr: res.stderr, snapshot: snap };
  }

  // --- Expose complete window.studio Web API ---
  let uiZoom = 1;
  window.studio = {
    isWeb: true,

    async getInitInfo() {
      return {
        version: BUILD_VERSION,
        env: {
          rVersion: webRVersion || 'webR (loading...)',
          rscriptPath: 'webR',
          arfAvailable: true,
          arfPath: 'webR-repl',
          packages: { jsonlite: true, svglite: false }
        },
        bridge: null,
        tree: rcmdr ? rcmdr.getTree('es') : [],
        rcmdrCount: rcmdr ? rcmdr.getCatalogSummary().count : 371,
        lspStatus: 'fallback',
        monacoVsUrl: MONACO_VS_CDN,
        pendingOpenPaths: []
      };
    },

    async setLanguage(lang) {
      const clean = lang === 'en' ? 'en' : 'es';
      if (rcmdr) rcmdr.setLanguage(clean);
      return { lang: clean };
    },

    async updateSettings(patch) {
      return rcmdr ? rcmdr.updateSettings(patch || {}) : {};
    },

    setUiZoom(factor) {
      uiZoom = Math.max(0.65, Math.min(1.75, Number(factor) || 1));
      document.documentElement.style.zoom = String(uiZoom);
      return uiZoom;
    },
    getUiZoom: () => uiZoom,

    async clipboardReadText() {
      try {
        return await navigator.clipboard.readText();
      } catch {
        return '';
      }
    },
    async clipboardWriteText(text) {
      try {
        await navigator.clipboard.writeText(String(text ?? ''));
        return true;
      } catch {
        return false;
      }
    },
    async clipboardCutFocused() {
      try { document.execCommand('cut'); } catch { /* ignore */ }
      return true;
    },
    async clipboardPasteFocused() {
      try { document.execCommand('paste'); } catch { /* ignore */ }
      return true;
    },

    // --- File & Workspace Explorer I/O ---
    async openFile() {
      const files = await pickFilesViaInput({
        accept: '.R,.r,.Rmd,.rmd,.qmd,.md,.csv,.tsv,.txt,.RData,.rda,.rds,.xlsx,.xls,.rnote',
        multiple: true
      });
      if (!files.length) return null;
      const out = [];
      for (const f of files) {
        const ext = extName(f.name);
        const isBinaryData = isBinaryDataExt(ext);
        const isRnote = ext === '.rnote';
        const fullPath = joinPath(WORKSPACE_ROOT, f.name);
        if (isBinaryData || isRnote) {
          const bytes = new Uint8Array(await f.arrayBuffer());
          vfsSetFile(fullPath, bytes, true);
          out.push({ filePath: fullPath, name: f.name, isBinaryData, isRnote, content: '' });
        } else {
          const text = await f.text();
          vfsSetFile(fullPath, text, false);
          out.push({ filePath: fullPath, name: f.name, isBinaryData: false, isRnote: false, content: text });
        }
      }
      return out;
    },

    async openPath(filePath) {
      const p = normPath(filePath);
      const entry = vfs.get(p);
      if (!entry || entry.isDir) return null;
      const ext = extName(p);
      const isBinaryData = isBinaryDataExt(ext);
      const isRnote = ext === '.rnote';
      return {
        filePath: p,
        name: baseName(p),
        isBinaryData,
        isRnote,
        content: isBinaryData || isRnote ? '' : String(entry.content ?? '')
      };
    },

    async openDataFileDialog() {
      const files = await pickFilesViaInput({
        accept: '.RData,.rda,.rds,.csv,.tsv,.xlsx,.xls,.txt',
        multiple: false
      });
      if (!files.length) return null;
      const f = files[0];
      const fullPath = joinPath(WORKSPACE_ROOT, f.name);
      const bytes = new Uint8Array(await f.arrayBuffer());
      vfsSetFile(fullPath, bytes, true);
      return fullPath;
    },

    async openRnoteDialog() {
      const files = await pickFilesViaInput({ accept: '.rnote', multiple: true });
      if (!files.length) return null;
      const paths = [];
      for (const f of files) {
        const fullPath = joinPath(WORKSPACE_ROOT, f.name);
        const bytes = new Uint8Array(await f.arrayBuffer());
        vfsSetFile(fullPath, bytes, true);
        paths.push(fullPath);
      }
      return paths;
    },

    async loadRnote(filePath) {
      const entry = vfs.get(normPath(filePath));
      if (!entry || !(entry.content instanceof Uint8Array)) {
        return { ok: false, error: `File not found in workspace: ${filePath}` };
      }
      try {
        const res = await parseRnoteInBrowser(entry.content, baseName(filePath));
        res.filePath = filePath;
        return res;
      } catch (err) {
        return { ok: false, error: err?.message || String(err) };
      }
    },

    async saveFile({ filePath, content }) {
      if (!filePath) return { ok: false, error: 'Missing filePath' };
      const p = vfsSetFile(filePath, String(content ?? ''), false);
      return { ok: true, filePath: p, name: baseName(p) };
    },

    async saveFileAs({ defaultName, content }) {
      const name = defaultName || 'script.R';
      const p = vfsSetFile(joinPath(WORKSPACE_ROOT, name), String(content ?? ''), false);
      triggerDownload(new Blob([String(content ?? '')], { type: 'text/plain;charset=utf-8' }), name);
      return { ok: true, filePath: p, name };
    },

    async saveSvg({ svg, defaultName }) {
      const name = defaultName || 'plot.svg';
      triggerDownload(new Blob([String(svg ?? '')], { type: 'image/svg+xml;charset=utf-8' }), name);
      return { ok: true, filePath: name };
    },

    async savePlotPng({ base64Png, defaultName }) {
      const name = defaultName || 'plot.png';
      const bin = atob(String(base64Png || ''));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      triggerDownload(new Blob([bytes], { type: 'image/png' }), name);
      return { ok: true, filePath: name };
    },

    async savePlotPdf({ svg, defaultName }) {
      const win = window.open('', '_blank', 'width=960,height=680');
      if (!win) return { ok: false, error: 'Popup blocked' };
      win.document.write(
        `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${defaultName || 'plot.pdf'}</title>` +
          `<style>html,body{margin:0;padding:0;background:#fff;display:grid;place-items:center;width:100vw;height:100vh}svg{max-width:96vw;max-height:96vh;width:auto;height:auto}@media print{body{margin:0}}</style>` +
          `</head><body>${svg}<script>setTimeout(()=>window.print(),150);</script></body></html>`
      );
      win.document.close();
      return { ok: true, filePath: defaultName || 'plot.pdf' };
    },

    async browsePath({ mode, defaultName }) {
      if (mode === 'save') {
        const name = window.prompt('Save file name in /workspace:', defaultName || 'output.txt');
        return name ? joinPath(WORKSPACE_ROOT, name) : undefined;
      }
      const files = await pickFilesViaInput({ multiple: false });
      if (!files.length) return undefined;
      const f = files[0];
      const fullPath = joinPath(WORKSPACE_ROOT, f.name);
      const bytes = new Uint8Array(await f.arrayBuffer());
      vfsSetFile(fullPath, bytes, true);
      return fullPath;
    },

    async openExternal(url) {
      if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
        window.open(url, '_blank', 'noopener,noreferrer');
        return true;
      }
      return false;
    },

    async openFolder() {
      if (typeof window.showDirectoryPicker === 'function') {
        try {
          const dirHandle = await window.showDirectoryPicker();
          const root = joinPath(WORKSPACE_ROOT, dirHandle.name);
          vfs.set(root, { isDir: true, binary: false, content: '' });
          async function walk(handle, prefix, depth) {
            if (depth > 4) return;
            for await (const [name, entry] of handle.entries()) {
              if (name.startsWith('.') || name === 'node_modules') continue;
              const p = joinPath(prefix, name);
              if (entry.kind === 'directory') {
                vfs.set(p, { isDir: true, binary: false, content: '' });
                await walk(entry, p, depth + 1);
              } else {
                const file = await entry.getFile();
                const ext = extName(name);
                if (isBinaryDataExt(ext) || ext === '.rnote') {
                  vfsSetFile(p, new Uint8Array(await file.arrayBuffer()), true);
                } else if (file.size < 2_000_000) {
                  vfsSetFile(p, await file.text(), false);
                }
              }
            }
          }
          await walk(dirHandle, root, 0);
          return { root, name: dirHandle.name, tree: vfsBuildTree(root) };
        } catch {
          return null;
        }
      }
      const files = await pickFilesViaInput({ directory: true });
      if (!files.length) return null;
      const firstRel = files[0].webkitRelativePath || files[0].name;
      const topName = firstRel.split('/')[0] || 'workspace';
      const root = joinPath(WORKSPACE_ROOT, topName);
      vfs.set(root, { isDir: true, binary: false, content: '' });
      for (const f of files) {
        const rel = f.webkitRelativePath || `${topName}/${f.name}`;
        const fullPath = joinPath(WORKSPACE_ROOT, rel);
        const ext = extName(f.name);
        if (isBinaryDataExt(ext) || ext === '.rnote') {
          vfsSetFile(fullPath, new Uint8Array(await f.arrayBuffer()), true);
        } else if (f.size < 2_000_000) {
          vfsSetFile(fullPath, await f.text(), false);
        }
      }
      return { root, name: topName, tree: vfsBuildTree(root) };
    },

    async readDirTree(root) {
      const r = normPath(root || WORKSPACE_ROOT);
      return { root: r, name: baseName(r) || 'workspace', tree: vfsBuildTree(r) };
    },

    async createFile({ dir, name }) {
      const p = vfsSetFile(joinPath(dir || WORKSPACE_ROOT, name), '', false);
      return { ok: true, path: p, name: baseName(p) };
    },

    async createDir({ dir, name }) {
      const p = joinPath(dir || WORKSPACE_ROOT, name);
      vfs.set(p, { isDir: true, binary: false, content: '' });
      persistVfs();
      if (webR && webRReady) ensureWebRDir(webR, p).catch(() => {});
      return { ok: true, path: p, name: baseName(p) };
    },

    async renamePath({ oldPath, newName }) {
      const oldNorm = normPath(oldPath);
      const newNorm = joinPath(dirName(oldNorm), newName);
      const entry = vfs.get(oldNorm);
      if (!entry) return { ok: false, error: 'Path not found' };
      vfs.delete(oldNorm);
      vfs.set(newNorm, entry);
      persistVfs();
      return { ok: true, oldPath: oldNorm, newPath: newNorm, name: newName };
    },

    async deletePath(targetPath) {
      const tNorm = normPath(targetPath);
      for (const k of [...vfs.keys()]) {
        if (k === tNorm || k.startsWith(tNorm + '/')) vfs.delete(k);
      }
      persistVfs();
      return { ok: true, path: tNorm };
    },

    // --- R Runtime & Interactive webR Terminal ---
    async runCode(opts = {}) {
      const res = await runCodeInWebR(opts.code || '', opts);
      try {
        lastSnapshot = await snapshotInWebR();
      } catch {
        // keep last snapshot
      }
      return { ...res, snapshot: lastSnapshot };
    },

    async loadDataFile(filePath) {
      return loadDataFileInWebR(filePath);
    },

    async interruptR() {
      return { ok: false };
    },

    async restartR() {
      return enqueueR(async () => {
        if (webR && webRReady) {
          await webR.evalRVoid('rm(list = ls(all.names = TRUE, envir = globalenv()), envir = globalenv())');
          lastSnapshot = await snapshotInWebR();
        }
        return { ok: true, snapshot: lastSnapshot };
      });
    },

    async snapshot() {
      if (!webRReady) return lastSnapshot;
      return snapshotInWebR();
    },

    async queryR(expr) {
      return queryRInWebR(expr);
    },

    async knitRmd(opts = {}) {
      return knitRmdInWeb(opts);
    },

    async rHelp(topic) {
      const clean = String(topic || '').trim();
      if (!clean) return { ok: false, text: '' };
      const lang = rcmdr ? rcmdr.getLanguage() : 'es';
      const rcmdrMatches = rcmdr ? rcmdr.searchCommands(clean, lang).slice(0, 12) : [];
      const [maybePkg, maybeFn] = clean.includes('::') ? clean.split('::') : ['', clean];
      if (/^[A-Za-z.][A-Za-z0-9._]*$/.test(maybeFn || clean)) {
        const structured = await getFunctionHelp(maybeFn || clean, maybePkg);
        if (structured && structured.ok && structured.fullText) {
          return { ...structured, rcmdrMatches };
        }
      }
      const matchedFn = rcmdrMatches.find((m) => Array.isArray(m.fns) && m.fns.length > 0)?.fns?.[0];
      if (matchedFn) {
        const structured = await getFunctionHelp(matchedFn, '');
        if (structured && structured.ok && structured.fullText) {
          return { ...structured, rcmdrMatches, resolvedFromQuery: clean };
        }
      }
      const searchRes = await searchHelpInWebR(clean, 30);
      return {
        ok: true,
        kind: 'search',
        fn: clean,
        title: `Search: ${clean}`,
        total: searchRes.total || 0,
        searchMatches: Array.isArray(searchRes.matches) ? searchRes.matches : [],
        fullText: '',
        rcmdrMatches
      };
    },

    async rHelpSuggest(query) {
      const clean = String(query || '').trim();
      if (!clean) return { ok: true, items: [] };
      const lang = rcmdr ? rcmdr.getLanguage() : 'es';
      const rcmdrItems = rcmdr
        ? rcmdr.searchCommands(clean, lang).slice(0, 5).map((m) => ({
            kind: 'rcmdr',
            id: m.id,
            topic: m.label,
            altLabel: m.altLabel || '',
            package: m.path || 'Rcmdr',
            fns: Array.isArray(m.fns) ? m.fns : []
          }))
        : [];
      const rRes = await suggestHelpTopicsInWebR(clean, 12);
      return { ok: true, items: [...(rRes.items || []), ...rcmdrItems] };
    },

    async rFnHelp({ fnName, pkg } = {}) {
      return getFunctionHelp(fnName, pkg);
    },

    // --- Interactive webR REPL in the arf tab ---
    async arfStart() {
      if (!arfActive) {
        arfActive = true;
        emit('arf:output', {
          stream: 'stdout',
          raw: '\x1b[38;5;117mwebR Interactive Console\x1b[0m (type R expressions and press Enter)\r\n',
          text: 'webR Interactive Console\n'
        });
        writeArfPrompt();
      }
      return { ok: true, available: true };
    },
    async arfSend(code) {
      const text = String(code || '').trim();
      if (!text) return { ok: true };
      emit('arf:output', { stream: 'stdout', raw: `${text}\r\n`, text: `${text}\n` });
      await execArfLine(text);
      return { ok: true };
    },
    async arfWrite(data) {
      const s = String(data ?? '');
      for (const ch of s) {
        if (ch === '\r' || ch === '\n') {
          emit('arf:output', { stream: 'stdout', raw: '\r\n', text: '\n' });
          const line = arfLineBuf;
          arfLineBuf = '';
          await execArfLine(line);
        } else if (ch === '\x7f' || ch === '\b') {
          if (arfLineBuf.length) {
            arfLineBuf = arfLineBuf.slice(0, -1);
            emit('arf:output', { stream: 'stdout', raw: '\b \b', text: '' });
          }
        } else if (ch === '\x03') {
          arfLineBuf = '';
          emit('arf:output', { stream: 'stdout', raw: '^C\r\n', text: '^C\n' });
          writeArfPrompt();
        } else if (ch >= ' ') {
          arfLineBuf += ch;
          emit('arf:output', { stream: 'stdout', raw: ch, text: ch });
        }
      }
      return { ok: true };
    },
    async arfResize() { return { ok: true }; },
    async arfInterrupt() {
      arfLineBuf = '';
      emit('arf:output', { stream: 'stdout', raw: '^C\r\n', text: '^C\n' });
      writeArfPrompt();
      return { ok: true };
    },
    async arfRestart() {
      arfLineBuf = '';
      await this.restartR();
      emit('arf:output', { stream: 'stdout', raw: '\r\nSession cleared.\r\n', text: '\nSession cleared.\n' });
      writeArfPrompt();
      return { ok: true };
    },

    // --- Interactive Table & Data Viewer ---
    async tableGetPage({ name, source = 'global', page = 1, pageSize = 100, sortCol = '', sortDir = 'asc', filter = '' } = {}) {
      return evalJsonInWebR(
        `.rcs_table_page(${JSON.stringify(name)}, ${JSON.stringify(source)}, ${Number(page) || 1}L, ${Number(pageSize) || 100}L, ${JSON.stringify(sortCol || '')}, ${JSON.stringify(sortDir || 'asc')}, ${JSON.stringify(filter || '')})`
      );
    },
    async tableColSummary({ name, source = 'global', col } = {}) {
      return evalJsonInWebR(`.rcs_col_summary(${JSON.stringify(name)}, ${JSON.stringify(source)}, ${JSON.stringify(col)})`);
    },
    async tableEditCell({ name, rowIndex, colName, value } = {}) {
      const res = await evalJsonInWebR(
        `.rcs_edit_cell(${JSON.stringify(name)}, ${Number(rowIndex)}L, ${JSON.stringify(colName)}, ${value === null || value === undefined ? 'NULL' : JSON.stringify(String(value))})`
      );
      if (res.ok) lastSnapshot = await snapshotInWebR();
      return { ...res, snapshot: lastSnapshot };
    },
    async tableAddRow({ name } = {}) {
      const res = await evalJsonInWebR(`.rcs_add_row(${JSON.stringify(name)})`);
      if (res.ok) lastSnapshot = await snapshotInWebR();
      return { ...res, snapshot: lastSnapshot };
    },
    async tableAddCol({ name, colName, defaultVal = 'NA' } = {}) {
      const res = await evalJsonInWebR(`.rcs_add_col(${JSON.stringify(name)}, ${JSON.stringify(colName)}, ${JSON.stringify(String(defaultVal ?? 'NA'))})`);
      if (res.ok) lastSnapshot = await snapshotInWebR();
      return { ...res, snapshot: lastSnapshot };
    },
    async tableExportCsv({ name, source = 'global' } = {}) {
      const wr = await ensureWebR();
      try {
        const csv = await wr.evalRString(`
local({
  df <- .rcs_resolve_table(${JSON.stringify(name)}, ${JSON.stringify(source)})
  tf <- tempfile(fileext = ".csv")
  utils::write.csv(df, tf, row.names = FALSE)
  paste(readLines(tf, warn = FALSE), collapse = "\\n")
})
`);
        return { ok: true, csv };
      } catch (err) {
        return { ok: false, error: err?.message || String(err) };
      }
    },
    async tableParseDelimited({ text, delimiter }) {
      return parseDelimited ? parseDelimited(text, delimiter) : { columns: [], rows: [] };
    },
    async tableSerializeDelimited({ columns, rows, delimiter }) {
      return serializeDelimited ? serializeDelimited(columns, rows, delimiter) : '';
    },
    async tableToMarkdown({ columns, rows }) {
      return toMarkdownTable ? toMarkdownTable(columns, rows) : '';
    },

    // --- LSP & Diagnostics (webR syntax check + symbol completion) ---
    async lspDidOpen({ uri, text, isRmd } = {}) {
      scheduleSyntaxCheck(uri, text, isRmd);
      return true;
    },
    async lspDidChange({ uri, text, isRmd } = {}) {
      scheduleSyntaxCheck(uri, text, isRmd);
      return true;
    },
    async lspDidClose({ uri } = {}) {
      if (diagTimers.has(uri)) clearTimeout(diagTimers.get(uri));
      return true;
    },
    async lspHover() {
      return null;
    },
    async lspCompletion({ prefix = '', pkg = '', objectName = '' } = {}) {
      const items = [];
      const pLow = String(prefix || '').toLowerCase();
      if (objectName && lastSnapshot.datasets?.[objectName]) {
        for (const v of lastSnapshot.datasets[objectName].vars || []) {
          if (!pLow || v.name.toLowerCase().includes(pLow)) {
            items.push({ label: v.name, kind: 5, detail: `${objectName}$ (${v.kind})` });
          }
        }
        return items.slice(0, 60);
      }
      if (pkg && webRReady) {
        const exports = await queryRInWebR(`tryCatch(getNamespaceExports(${JSON.stringify(pkg)}), error = function(e) character())`);
        for (const fn of exports) {
          if (!pLow || fn.toLowerCase().includes(pLow)) {
            items.push({ label: fn, kind: 3, detail: pkg });
          }
        }
        return items.slice(0, 60);
      }
      for (const ds of Object.keys(lastSnapshot.datasets || {})) {
        if (!pLow || ds.toLowerCase().includes(pLow)) items.push({ label: ds, kind: 6, detail: 'data.frame' });
      }
      for (const obj of lastSnapshot.objects || []) {
        if (!pLow || obj.toLowerCase().includes(pLow)) items.push({ label: obj, kind: 6, detail: 'GlobalEnv' });
      }
      const catalog = await getSymbolCatalog();
      for (const s of catalog) {
        if (!pLow || s.label.toLowerCase().includes(pLow)) items.push(s);
      }
      return items.slice(0, 80);
    },
    async lspCheckPackage() {
      return { installed: false, webMode: true };
    },
    async lspInstallPackage() {
      return { ok: false, error: 'Built-in webR syntax checker is active in web mode.' };
    },
    onLspInstallProgress: (cb) => subscribe('lsp:installProgress', cb),

    // --- R Commander (all 371 bilingual dialogs run natively in-browser!) ---
    async rcmdrGetTree(lang) {
      return rcmdr ? rcmdr.getTree(lang) : [];
    },
    async rcmdrSearchCommands({ query, lang } = {}) {
      return rcmdr ? rcmdr.searchCommands(query, lang) : [];
    },
    async rcmdrMenuHover({ fnName, lang } = {}) {
      return rcmdr ? rcmdr.getMenuHover(fnName, lang) : null;
    },
    async rcmdrOpenCommand({ id, activeDataset, activeModel, lang, settings } = {}) {
      if (!rcmdr) return { kind: 'error', error: 'Rcmdr bundle unavailable' };
      try {
        if (webRReady) lastSnapshot = await snapshotInWebR();
      } catch {
        // keep cached snapshot
      }
      return rcmdr.openCommand(id, {
        state: lastSnapshot,
        activeDataset,
        activeModel,
        lang,
        settings: { ...settings, cranMirror: WEBR_REPO },
        queryFn: (expr) => queryRInWebR(expr)
      });
    },
    async rcmdrUpdateLayout({ sessionId, rawValues, dirty } = {}) {
      return rcmdr.updateLayout(sessionId, { rawValues, dirty, queryFn: (expr) => queryRInWebR(expr) });
    },
    async rcmdrSwitchDataset({ sessionId, datasetName } = {}) {
      return rcmdr.switchDataset(sessionId, datasetName, { queryFn: (expr) => queryRInWebR(expr) });
    },
    async rcmdrResetDialog({ sessionId } = {}) {
      return rcmdr.resetDialog(sessionId, { queryFn: (expr) => queryRInWebR(expr) });
    },
    async rcmdrSubmitDialog({ sessionId, rawValues } = {}) {
      return rcmdr.submitDialog(sessionId, {
        rawValues,
        queryFn: (expr) => queryRInWebR(expr),
        filePicker: async (field) => this.browsePath({ mode: field?.mode, defaultName: field?.def })
      });
    },
    async rcmdrCloseDialog({ sessionId } = {}) {
      rcmdr?.closeDialog(sessionId);
      return true;
    },
    async rcmdrReportHelper({ action, kind = 'rmd', text = '', title = '', code = '' } = {}) {
      if (!report) return text;
      if (action === 'template') return report.template(kind);
      if (action === 'append') return report.append(kind, text, title, code);
      if (action === 'removeLastBlock') return report.removeLastBlock(kind, text);
      if (action === 'removeLastTitle') return report.removeLastTitle(kind, text);
      return text;
    },

    // --- Web stubs for desktop-only features ---
    async updaterCheck() { return { current: BUILD_VERSION, upToDate: true }; },
    async updaterInstall() { return false; },
    async updaterRestart() { return false; },
    async updaterSettings() { return { checkOnOpen: false, current: BUILD_VERSION }; },
    async updaterListReleases() { return []; },
    async buildInfo() { return { version: BUILD_VERSION, packaged: true, source: 'webR', commit: null, date: null }; },
    async updaterSetCheckOnOpen() { return false; },
    async installDesktop() { return { ok: false, error: 'Desktop integration is only available in the native app.' }; },
    async openOutputWindow({ title = 'Output', htmlContent = '', rawText = '', isLight = false } = {}) {
      const win = window.open('', '_blank', 'width=960,height=680');
      if (!win) return false;
      const bg = isLight ? '#ffffff' : '#282a36';
      const fg = isLight ? '#1e1e1e' : '#f8f8f2';
      win.document.write(
        `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${title}</title>` +
          `<style>body{margin:16px;background:${bg};color:${fg};font-family:system-ui,sans-serif}pre{white-space:pre-wrap;font-family:monospace}svg{max-width:100%;height:auto}</style>` +
          `</head><body>${htmlContent || `<pre>${rawText}</pre>`}</body></html>`
      );
      win.document.close();
      return true;
    },
    async checkSessionPaths({ openFiles = [] } = {}) {
      return {
        workspaceExists: true,
        existingFiles: (openFiles || []).filter((p) => vfs.has(normPath(p)))
      };
    },
    async confirmCloseDialog() { return 1; },
    async allowClose() { return true; },
    onRequestClose: (cb) => subscribe('studio:requestClose', cb),

    // T3 Copilot stub on web
    async t3Status() { return { available: false, running: false, webMode: true }; },
    async t3Start() { return { ok: false, error: 'T3 Code requires the desktop app.' }; },
    async t3Install() { return { ok: false, error: 'T3 Code requires the desktop app.' }; },
    async t3Ask() { return { ok: false, error: 'T3 Code Copilot requires the native desktop app.' }; },
    async t3Providers() { return []; },
    async t3Models() { return []; },
    async t3Transcribe() { return { ok: false, error: 'Voice transcription requires the desktop app.' }; },
    onT3InstallProgress: (cb) => subscribe('t3:installProgress', cb),

    // Events
    onROutput: (cb) => subscribe('r:output', cb),
    onRVersion: (cb) => subscribe('r:version', cb),
    onRViewTable: (cb) => subscribe('r:viewTable', cb),
    onArfOutput: (cb) => subscribe('arf:output', cb),
    onArfStatus: (cb) => subscribe('arf:status', cb),
    onDiagnostics: (cb) => subscribe('lsp:diagnostics', cb),
    onLspStatus: (cb) => subscribe('lsp:status', cb),
    onBridgeOpenScript: (cb) => subscribe('bridge:openScript', cb),
    onBridgeOpenPath: (cb) => subscribe('bridge:openPath', cb),
    onMenuCommand: (cb) => subscribe('menu:command', cb),
    onMenuRcmdr: (cb) => subscribe('menu:rcmdr', cb),
    onZoomStep: (cb) => subscribe('studio:zoomStep', cb),
    onUpdaterAvailable: (cb) => subscribe('updater:available', cb),
    onUpdaterProgress: (cb) => subscribe('updater:progress', cb)
  };
})();
