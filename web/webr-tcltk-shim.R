# Pure-R webR fallback library substituting tcltk, tcltk2, Rcmdr, and RcmdrPlugin.TeachStat
# in WebAssembly environments where native Tcl/Tk is unavailable.

install_webr_tcltk_shims <- function(lib = "/tmp/rcs-webr-shims", force = FALSE) {
  if (!dir.exists(lib)) dir.create(lib, recursive = TRUE, showWarnings = FALSE)

  make_shim_pkg <- function(pkg, title, desc, env, version = "0.1.0") {
    pkg_dir <- file.path(lib, pkg)
    if (!isTRUE(force) && file.exists(file.path(pkg_dir, "Meta", "package.rds"))) {
      return(invisible(TRUE))
    }
    dir.create(file.path(pkg_dir, "R"), recursive = TRUE, showWarnings = FALSE)
    dir.create(file.path(pkg_dir, "Meta"), recursive = TRUE, showWarnings = FALSE)

    desc_lines <- c(
      paste0("Package: ", pkg),
      paste0("Version: ", version),
      paste0("Title: ", title),
      paste0("Description: ", desc),
      "License: MIT",
      paste0("Built: R ", R.version$major, ".", R.version$minor, "; ; ", format(Sys.time(), "%Y-%m-%d %H:%M:%S UTC"), "; unix")
    )
    writeLines(desc_lines, file.path(pkg_dir, "DESCRIPTION"))
    writeLines('exportPattern("^[^\\\\.]")', file.path(pkg_dir, "NAMESPACE"))

    tools:::makeLazyLoadDB(env, file.path(pkg_dir, "R", pkg))
    loader_path <- file.path(R.home("share"), "R", "nspackloader.R")
    if (file.exists(loader_path)) {
      writeLines(readLines(loader_path, warn = FALSE), file.path(pkg_dir, "R", pkg))
    } else {
      writeLines(c(
        "local({",
        "  info <- loadingNamespaceInfo()",
        "  pkg <- info$pkgname",
        "  ns <- .getNamespace(as.name(pkg))",
        "  lazyLoad(file.path(info$libname, pkg, 'R', pkg), envir = ns)",
        "})"
      ), file.path(pkg_dir, "R", pkg))
    }

    pkg_meta <- list(
      DESCRIPTION = read.dcf(file.path(pkg_dir, "DESCRIPTION"))[1L, ],
      Built = list(
        R = getRversion(),
        Platform = "",
        Date = format(Sys.time(), "%Y-%m-%d %H:%M:%S UTC"),
        OStype = .Platform$OS.type
      ),
      Rdepends = NULL,
      Rdepends2 = list(),
      Depends = list(),
      Suggests = list(),
      Imports = list()
    )
    saveRDS(pkg_meta, file.path(pkg_dir, "Meta", "package.rds"))
    ns_info <- parseNamespaceFile(pkg, lib)
    saveRDS(ns_info, file.path(pkg_dir, "Meta", "nsInfo.rds"))
    invisible(TRUE)
  }

  # 1. tcltk web fallback package
  tk_env <- new.env(parent = baseenv())
  tk_env$.tk_seq <- 0L
  tk_env$.make_tkwin <- function(kind = "frame", parent = NULL, ...) {
    tk_env$.tk_seq <- tk_env$.tk_seq + 1L
    w <- new.env(parent = emptyenv())
    w$ID <- paste0(".rcs_tk_", kind, "_", tk_env$.tk_seq)
    w$kind <- kind
    w$parent <- parent
    w$props <- list(...)
    w$items <- character()
    w$selection <- integer()
    w$text <- ""
    class(w) <- c("tkwin", "tclObj")
    w
  }
  tk_env$is.tkwin <- function(x) inherits(x, "tkwin")
  tk_env$is.tclObj <- function(x) inherits(x, "tclObj")
  tk_env$as.tclObj <- function(x, drop = FALSE) structure(as.character(x), class = "tclObj")
  tk_env$tclObj <- function(x) tk_env$as.tclObj(x)
  tk_env$tclVar <- function(init = "") {
    v <- new.env(parent = emptyenv())
    v$val <- as.character(init)
    class(v) <- c("tclVar", "tclObj")
    v
  }
  tk_env$tclvalue <- function(x) {
    if (inherits(x, "tclVar")) return(x$val)
    if (inherits(x, "tkwin")) return(x$ID)
    as.character(x)
  }
  tk_env$`tclvalue<-` <- function(x, value) {
    if (inherits(x, "tclVar")) x$val <- as.character(value)
    x
  }
  tk_env$tclArray <- function() {
    a <- new.env(parent = emptyenv())
    class(a) <- "tclArray"
    a
  }
  tk_env$tcl <- function(...) structure(paste(as.character(list(...)), collapse = " "), class = "tclObj")
  tk_env$.Tcl <- function(...) tk_env$tcl(...)

  widget_names <- c(
    "tktoplevel", "tkframe", "tklabel", "tkbutton", "tkentry", "tkcheckbutton",
    "tkradiobutton", "tklistbox", "tkscrollbar", "tktext", "tkscale", "tkmenu",
    "tkcanvas", "tkpanedwindow", "ttkframe", "ttkbutton", "ttklabel", "ttkentry",
    "ttkcombobox", "ttkcheckbutton", "ttkradiobutton", "ttknotebook",
    "ttkscrollbar", "ttkprogressbar", "ttkseparator", "ttklabelframe", "ttktreeview"
  )
  for (wn in widget_names) {
    local({
      kind <- wn
      tk_env[[kind]] <- function(parent = NULL, ...) tk_env$.make_tkwin(kind, parent, ...)
    })
  }
  noop_names <- c(
    "tkadd", "tkpack", "tkgrid", "tkconfigure", "tkbind", "tkfocus",
    "tkgrab.set", "tkgrab.release", "tkwait.window", "tkwait.variable",
    "tkdestroy", "tkwm.title", "tkwm.resizable", "tkwm.deiconify",
    "tkwm.withdraw", "tkwm.geometry", "tkwm.protocol", "tkraise",
    "tkmark.set", "tksee", "tkxview", "tkyview", "tkfont.create",
    "tkfont.configure", "tkfont.delete", "tkbell", "tclServiceMode"
  )
  for (nn in noop_names) {
    tk_env[[nn]] <- function(...) invisible(NULL)
  }
  tk_env$tkcget <- function(widget, opt, ...) {
    if (inherits(widget, "tkwin")) widget$props[[sub("^-", "", as.character(opt)[1L])]] else NULL
  }
  tk_env$tkfont.actual <- function(...) list(family = "sans-serif", size = 10L, weight = "normal")
  tk_env$tkinsert <- function(widget, index = "end", ...) {
    if (inherits(widget, "tkwin")) {
      vals <- as.character(unlist(list(...)))
      widget$items <- c(widget$items, vals)
      widget$text <- paste0(widget$text, paste(vals, collapse = ""))
    }
    invisible(NULL)
  }
  tk_env$tkdelete <- function(widget, first = 0, last = "end") {
    if (inherits(widget, "tkwin")) {
      widget$items <- character()
      widget$text <- ""
    }
    invisible(NULL)
  }
  tk_env$tkget <- function(widget, ...) {
    if (inherits(widget, "tkwin")) return(if (nzchar(widget$text)) widget$text else widget$items)
    ""
  }
  tk_env$tkcurselection <- function(widget) if (inherits(widget, "tkwin")) widget$selection else integer()
  tk_env$tkselection.set <- function(widget, first, last = first) {
    if (inherits(widget, "tkwin")) widget$selection <- as.integer(first)
    invisible(NULL)
  }
  tk_env$tkselection.clear <- function(widget, ...) {
    if (inherits(widget, "tkwin")) widget$selection <- integer()
    invisible(NULL)
  }
  tk_env$tkmessageBox <- function(title = "Message", message = "", icon = "info", type = "ok", ...) {
    msg <- paste0(if (nzchar(title)) paste0("[", title, "] ") else "", as.character(message)[1L])
    message(msg)
    structure("ok", class = "tclObj")
  }
  tk_env$tk_choose.files <- function(...) {
    message("WebR tcltk fallback: use Studio File > Open or Import Data instead of tk_choose.files().")
    character(0)
  }
  tk_env$tk_choose.dir <- function(...) {
    message("WebR tcltk fallback: use Studio Workspace Explorer instead of tk_choose.dir().")
    NA_character_
  }
  tk_env$tkgetOpenFile <- function(...) structure("", class = "tclObj")
  tk_env$tkgetSaveFile <- function(...) structure("", class = "tclObj")
  tk_env$tk_select.list <- function(choices, preselect = NULL, multiple = FALSE, title = NULL) {
    if (!length(choices)) return(character(0))
    if (!is.null(preselect) && length(preselect)) return(as.character(preselect))
    as.character(choices[1L])
  }
  tk_env$tclVersion <- function() "8.6-webr-shim"

  make_shim_pkg(
    "tcltk",
    "WebR Tcl/Tk Fallback Shim",
    "Pure-R headless webR substitute for tcltk.",
    tk_env,
    version = "8.6.0"
  )

  # 2. tcltk2 web fallback package
  tk2_env <- new.env(parent = baseenv())
  tk2_widgets <- c(
    "tk2button", "tk2label", "tk2entry", "tk2frame", "tk2listbox",
    "tk2combobox", "tk2checkbutton", "tk2radiobutton", "tk2notebook",
    "tk2menu", "tk2panedwindow", "tk2scale", "tk2spinbox", "tk2text"
  )
  for (wn in tk2_widgets) {
    local({
      kind <- wn
      tk2_env[[kind]] <- function(parent = NULL, ...) {
        w <- new.env(parent = emptyenv())
        w$ID <- paste0(".rcs_", kind)
        w$kind <- kind
        class(w) <- c("tk2widget", "tkwin", "tclObj")
        w
      }
    })
  }
  tk2_env$tk2tip <- function(...) invisible(NULL)
  tk2_env$is.ttk <- function() TRUE
  make_shim_pkg(
    "tcltk2",
    "WebR Tcl/Tk2 Fallback Shim",
    "Pure-R webR substitute for tcltk2.",
    tk2_env,
    version = "1.2.11"
  )

  # 3. Rcmdr web fallback package (headless, backed by Studio's web UI)
  rcmdr_env <- new.env(parent = baseenv())
  rcmdr_env$.state <- new.env(parent = emptyenv())
  rcmdr_env$.state$activeDataSet <- NULL
  rcmdr_env$.state$activeModel <- NULL
  rcmdr_env$Commander <- function() {
    message("R Commander Studio webR mode: use the R Commander menus above (tcltk GUI is substituted by Studio UI).")
    invisible(NULL)
  }
  rcmdr_env$activeDataSet <- function(dsname, flushModel = TRUE, flushDialogMemory = TRUE) {
    if (!missing(dsname)) rcmdr_env$.state$activeDataSet <- dsname
    rcmdr_env$.state$activeDataSet
  }
  rcmdr_env$ActiveDataSet <- rcmdr_env$activeDataSet
  rcmdr_env$activeModel <- function(model) {
    if (!missing(model)) rcmdr_env$.state$activeModel <- model
    rcmdr_env$.state$activeModel
  }
  rcmdr_env$ActiveModel <- rcmdr_env$activeModel
  rcmdr_env$listDataSets <- function(envir = globalenv(), ...) {
    objs <- ls(envir = envir)
    objs[vapply(objs, function(n) is.data.frame(get(n, envir = envir)), logical(1))]
  }
  rcmdr_env$listVariables <- function(dataSet = rcmdr_env$activeDataSet()) {
    if (is.null(dataSet) || !exists(dataSet, envir = globalenv())) return(character())
    names(get(dataSet, envir = globalenv()))
  }
  rcmdr_env$Numeric <- function(dataSet = rcmdr_env$activeDataSet()) {
    if (is.null(dataSet) || !exists(dataSet, envir = globalenv())) return(character())
    df <- get(dataSet, envir = globalenv())
    names(df)[vapply(df, is.numeric, logical(1))]
  }
  rcmdr_env$Factors <- function(dataSet = rcmdr_env$activeDataSet()) {
    if (is.null(dataSet) || !exists(dataSet, envir = globalenv())) return(character())
    df <- get(dataSet, envir = globalenv())
    names(df)[vapply(df, is.factor, logical(1))]
  }
  rcmdr_env$TwoLevelFactors <- function(dataSet = rcmdr_env$activeDataSet()) {
    if (is.null(dataSet) || !exists(dataSet, envir = globalenv())) return(character())
    df <- get(dataSet, envir = globalenv())
    names(df)[vapply(df, function(x) is.factor(x) && nlevels(x) == 2L, logical(1))]
  }
  rcmdr_env$getRcmdr <- function(x, mode = "any", fail = FALSE) {
    if (exists(x, envir = rcmdr_env$.state, inherits = FALSE)) get(x, envir = rcmdr_env$.state) else NULL
  }
  rcmdr_env$putRcmdr <- function(x, value) {
    assign(x, value, envir = rcmdr_env$.state)
    invisible(value)
  }
  rcmdr_env$gettextRcmdr <- function(...) paste0(...)
  rcmdr_env$Message <- function(message, type = c("note", "error", "warning")) {
    type <- match.arg(type)
    if (type == "error") stop(message, call. = FALSE)
    if (type == "warning") warning(message, call. = FALSE) else message(message)
    invisible(NULL)
  }
  rcmdr_env$errorCondition <- function(window = NULL, recall = NULL, message = "", model = FALSE) {
    stop(message, call. = FALSE)
  }
  rcmdr_env$RcmdrTkmessagebox <- function(message, title = "Rcmdr", ...) {
    message("[", title, "] ", message)
    "ok"
  }
  rcmdr_env$justDoIt <- function(command) eval(parse(text = command), envir = globalenv())
  rcmdr_env$doItAndPrint <- function(command) {
    cat("> ", command, "\n", sep = "")
    res <- withVisible(eval(parse(text = command), envir = globalenv()))
    if (res$visible) print(res$value)
    invisible(res$value)
  }
  rcmdr_env$logger <- function(command, rmd = TRUE) {
    cat(command, "\n")
    invisible(command)
  }
  make_shim_pkg(
    "Rcmdr",
    "WebR R Commander Fallback Shim",
    "Pure-R headless webR substitute for Rcmdr (no tcltk required).",
    rcmdr_env,
    version = "2.9.5"
  )

  # 4. RcmdrPlugin.TeachStat web fallback package (delegates to runner.R's pure-R implementations)
  ts_env <- new.env(parent = baseenv())
  ts_fns <- c(
    "characRV", "plotRegions", "calcular_frecuencia",
    "calcularResumenVariablesContinuas", "calcularResumenVariablesDiscretas",
    "W.numSummary", "calcularResumenDatosTabulados",
    "twolevelfactor.runs.test", "numeric.runs.test", "aovremm", "aovreml"
  )
  for (fn in ts_fns) {
    local({
      fname <- fn
      ts_env[[fname]] <- function(...) {
        if ("R Play" %in% search()) {
          rp <- as.environment("R Play")
          if (exists(fname, envir = rp, inherits = FALSE)) {
            return(get(fname, envir = rp, inherits = FALSE)(...))
          }
        }
        stop("TeachStat function '", fname, "' is not initialized.", call. = FALSE)
      }
    })
  }
  make_shim_pkg(
    "RcmdrPlugin.TeachStat",
    "WebR RcmdrPlugin.TeachStat Fallback Shim",
    "Pure-R webR substitute for RcmdrPlugin.TeachStat (no tcltk required).",
    ts_env,
    version = "1.1.4"
  )

  # Put shims at the front of .libPaths() in webR so tcltk/Rcmdr/TeachStat resolve cleanly
  # without failing on missing native Tcl/Tk libraries.
  .libPaths(unique(c(lib, .libPaths())))
  invisible(lib)
}
