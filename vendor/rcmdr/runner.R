# Everything run_code prints is also kept in this file, which "Save output" writes out (Rcmdr's output window).
output_log_file <- function() file.path(tempdir(), "rcp-output.txt")

# Writes the kept output to `file` without the terminal colors, as Rcmdr saves its output window.
save_output <- function(file) {
  log <- output_log_file()
  text <- if (file.exists(log)) readLines(log, warn = FALSE, encoding = "UTF-8") else character()
  text <- gsub("\033\\[[0-9;]*m", "", text)
  writeLines(text, file, useBytes = TRUE)
  message("Output saved to ", file)
  invisible(file)
}

run_code <- function(code, skip_help = TRUE, skip_commands = character(),
                     limit_output = TRUE, max_output_items = 24L, require = character(),
                     quiet = FALSE, syntax_colors = FALSE, fixed_notation = FALSE) {
  try(patch_view(), silent = TRUE)
  for (pkg in require) {
    if (!requireNamespace(pkg, quietly = TRUE)) {
      stop("Package '", pkg, "' is required. Install it from the R Commander menu (Tools > Install package(s)...) or with: ",
           "install.packages(\"", pkg, "\", repos = \"https://cloud.r-project.org\")", call. = FALSE)
    }
  }
  if (!quiet) message("R Play: ", if (limit_output) paste0("preview ", max_output_items, " entries") else "normal output",
          "; help skipping ", if (skip_help) "ON" else "OFF",
          if (length(skip_commands)) paste0("; skipping ", paste(skip_commands, collapse = ", ")) else "")
  # Fixed notation: 2.789e-05 prints as 0.00002789 (R's scipen penalty), only while this run lasts.
  if (isTRUE(fixed_notation)) {
    previous_scipen <- options(scipen = 999L)
    on.exit(options(previous_scipen), add = TRUE)
  }
  if (limit_output) {
    if (length(max_output_items) != 1L || !is.numeric(max_output_items) ||
        !is.finite(max_output_items) || max_output_items < 1L ||
        max_output_items > 1000000L || max_output_items != floor(max_output_items)) {
      stop("Output preview size must be a whole number between 1 and 1000000.")
    }
    previous <- options(max.print = as.integer(max_output_items))
    on.exit(options(previous), add = TRUE)
  }

  # Keep the source text, so the echo shows the code as it was written (spacing and
  # comments included). Each expression is echoed from the end of the previous one, so
  # the comments above it come along, and the lines of skipped commands never do.
  expressions <- parse(text = code, keep.source = TRUE)
  srcfile <- attr(expressions, "srcfile")
  srcrefs <- attr(expressions, "srcref")
  display_lines <- sub("[ \t\r]+$", "", srcfile$lines)
  if (isTRUE(syntax_colors)) display_lines <- color_source(expressions, display_lines)

  command_name <- function(expression) {
    if (!is.call(expression)) return("")
    head <- expression[[1L]]
    if (is.symbol(head)) return(as.character(head))
    # A curried call such as pkg::f(x)(y) has a call as its head; only pkg::f is a name to look at.
    if (is.call(head) && is.symbol(head[[1L]]) && as.character(head[[1L]]) %in% c("::", ":::")) {
      return(paste0(as.character(head[[2L]]), "::", as.character(head[[3L]])))
    }
    ""
  }

  names <- vapply(expressions, command_name, character(1))
  unqualified <- sub("^.*::", "", names)
  skip <- names %in% skip_commands | unqualified %in% skip_commands
  if (skip_help) {
    skip <- skip | unqualified %in% c("?", "??", "help", "help.search")
  }

  if (any(skip)) {
    message("Skipped: ", paste(unique(names[skip]), collapse = ", "))
  }
  if (all(skip)) return(invisible(NULL))

  source_lines <- function(first, last) {
    if (last < first) character() else display_lines[seq.int(first, last)]
  }
  # Comment lines get their own prompt; the expression gets "> " and then "+ " as R does.
  echo <- function(lines, expression_lines) {
    lines <- sub("[ \t\r]+$", "", lines)
    lead <- length(lines) - expression_lines
    while (lead > 0L && !nzchar(trimws(lines[1L]))) { lines <- lines[-1L]; lead <- lead - 1L }
    lead <- max(lead, 0L)
    prompts <- c(rep("> ", lead), "> ", rep("+ ", max(length(lines) - lead - 1L, 0L)))
    cat(paste0(prompts, lines), sep = "\n")
  }

  # What is printed while an expression runs is also appended to the output log (but not the saving itself).
  sinks <- sink.number()
  on.exit(while (sink.number() > sinks) sink(), add = TRUE)
  previous_end <- 0L
  for (i in seq_along(expressions)) {
    first <- srcrefs[[i]][1L]
    last <- srcrefs[[i]][3L]
    start <- if (previous_end >= first) first else previous_end + 1L
    lines <- source_lines(start, last)
    previous_end <- last
    if (skip[i]) next
    if (!unqualified[i] %in% "save_output") sink(output_log_file(), append = TRUE, split = TRUE)
    echo(lines, last - first + 1L)
    flush.console()
    result <- tryCatch(withVisible(eval(expressions[[i]], globalenv())), error = function(e) {
      # An error at the top level of the script reads "Error: message", as in the console.
      call <- conditionCall(e)
      if (is.call(call) && identical(call[[1L]], quote(eval))) e$call <- NULL
      stop(e)
    })
    if (result$visible) {
      print(result$value)
      flush.console()
    }
    while (sink.number() > sinks) sink()
  }
  trailing <- source_lines(previous_end + 1L, length(srcfile$lines))
  trailing <- sub("[ \t\r]+$", "", trailing[nzchar(trimws(trailing))])
  if (length(trailing)) cat(paste0("> ", trailing), sep = "\n")
  invisible(NULL)
}

# Color the parsed source rather than guessing tokens with regexes. Results keep
# their own print methods, and every colored span resets the terminal palette.
color_source <- function(expressions, lines) {
  tokens <- utils::getParseData(expressions)
  if (is.null(tokens)) return(lines)
  colors <- c(COMMENT = "90", STR_CONST = "32", NUM_CONST = "36",
              SYMBOL_FUNCTION_CALL = "34", SYMBOL_PACKAGE = "34",
              FUNCTION = "35", IF = "35", ELSE = "35", FOR = "35",
              WHILE = "35", REPEAT = "35", IN = "35", NEXT = "35", BREAK = "35",
              LEFT_ASSIGN = "33", RIGHT_ASSIGN = "33", EQ_ASSIGN = "33",
              SPECIAL = "33", PIPE = "33")
  tokens <- tokens[tokens$terminal & tokens$token %in% names(colors), ]
  for (line in seq_along(lines)) {
    chars <- strsplit(lines[[line]], "", fixed = TRUE)[[1L]]
    if (!length(chars)) next
    # R's parser expands tabs to eight-column stops; Unicode uses character columns.
    columns <- integer(length(chars)); column <- 1L
    for (i in seq_along(chars)) {
      columns[[i]] <- column
      column <- if (chars[[i]] == "\t") column + 8L - (column - 1L) %% 8L else column + 1L
    }
    styles <- rep("", length(chars))
    spans <- tokens[tokens$line1 <= line & tokens$line2 >= line, ]
    for (i in seq_len(nrow(spans))) {
      span <- spans[i, ]
      first <- if (span$line1 == line) span$col1 else 1L
      last <- if (span$line2 == line) span$col2 else Inf
      styles[columns >= first & columns <= last] <- colors[[span$token]]
    }
    runs <- rle(styles); end <- cumsum(runs$lengths); start <- end - runs$lengths + 1L
    lines[[line]] <- paste0(vapply(seq_along(start), function(i) {
      text <- paste0(chars[seq.int(start[[i]], end[[i]])], collapse = "")
      if (nzchar(runs$values[[i]])) paste0("\033[", runs$values[[i]], "m", text, "\033[0m") else text
    }, character(1)), collapse = "")
  }
  lines
}


# Answers a query from the editor: evaluates `expr` in the global environment and
# writes the result, one element per line, to `file` (atomically, so the editor
# never reads a half-written file).
write_query <- function(file, expr) {
  # The helpers (session_info) are on the search path, the user's objects in the global environment.
  out <- tryCatch(as.character(eval(parse(text = expr), globalenv())),
                  error = function(e) character())
  tmp <- paste0(file, ".tmp")
  writeLines(enc2utf8(out), tmp, useBytes = TRUE)
  file.rename(tmp, file)
  invisible(NULL)
}

# One tab-separated record per line: D data frame, V variable, M model, H hclust
# solution, O any other object name.
session_info <- function() {
  env <- globalenv()
  out <- character()
  for (n in ls(env)) {
    o <- tryCatch(get(n, envir = env), error = function(e) NULL)
    out <- c(out, paste("O", n, sep = "\t"))
    if (is.data.frame(o)) {
      out <- c(out, paste("D", n, nrow(o), ncol(o), sep = "\t"))
      for (v in names(o)) {
        x <- o[[v]]
        kind <- if (is.ordered(x)) "ordered" else if (is.factor(x)) "factor" else if (is.logical(x)) "logical"
                else if (is.numeric(x)) "numeric" else if (is.character(x)) "character"
                else "other"
        nlev <- if (is.factor(x)) nlevels(x) else if (is.character(x) || is.logical(x))
                  length(unique(x[!is.na(x)])) else 0L
        disc <- is.numeric(x) && length(unique(x[!is.na(x)])) <= 10L &&
                all(x[!is.na(x)] == floor(x[!is.na(x)]))
        out <- c(out, paste("V", n, v, kind, nlev, if (isTRUE(disc)) 1L else 0L, sep = "\t"))
      }
    } else if (inherits(o, "hclust")) {
      out <- c(out, paste("H", n, sep = "\t"))
    } else if (inherits(o, c("lm", "glm", "multinom", "polr", "merMod"))) {
      out <- c(out, paste("M", n, class(o)[1L], sep = "\t"))
    }
  }
  out
}

# Makes the functions of R Commander and its plug-ins available in the session,
# as library(Rcmdr) does, but without opening the Tk window: the packages Rcmdr
# and each plug-in depend on are attached, and the exports of Rcmdr and the
# plug-ins go in one search-path entry. An empty `plugins` means every installed
# RcmdrPlugin.* package. Safe to call on every run.
# Attaches the R Commander functions only when `code` mentions one of their names (loading
# Rcmdr and its dependencies takes a few hundred MB, so plain R scripts should not pay for it).
attach_rcmdr_if_used <- function(code, names_file, plugins = character()) {
  if ("Rcmdr functions" %in% search() || !file.exists(names_file)) return(invisible(FALSE))
  used <- tryCatch({
    parsed <- parse(text = code, keep.source = TRUE)
    # Names in strings count too, e.g. contrasts(x) <- "contr.Treatment" needs car.
    tokens <- utils::getParseData(parsed)
    strings <- gsub("^[\"']|[\"']$", "", tokens$text[tokens$token == "STR_CONST"])
    c(all.names(parsed), strings)
  }, error = function(e) NULL)
  if (is.null(used)) return(invisible(FALSE))   # unparsable: run_code reports the syntax error
  used <- unique(used)
  used <- used[used %in% readLines(names_file, encoding = "UTF-8")]
  if (!length(used)) return(invisible(FALSE))
  # Names the user already has (own definitions, packages they attached) need nothing.
  if (all(vapply(used, exists, logical(1), envir = globalenv()))) return(invisible(FALSE))
  attach_rcmdr(plugins)
}

attach_rcmdr <- function(plugins = character()) {
  entry <- "Rcmdr functions"
  if (entry %in% search()) return(invisible(TRUE))
  has_rcmdr <- requireNamespace("Rcmdr", quietly = TRUE)
  if (!length(plugins)) {
    plugins <- grep("^RcmdrPlugin\\.", .packages(all.available = TRUE), value = TRUE)
  }
  plugins <- plugins[vapply(plugins, requireNamespace, logical(1), quietly = TRUE)]
  pkgs_to_export <- c(if (has_rcmdr) "Rcmdr", plugins)
  quietly <- function(expr) suppressWarnings(suppressMessages(expr))
  depends <- function(pkg) {
    field <- utils::packageDescription(pkg)$Depends
    if (is.null(field)) return(character())
    names <- trimws(sub("\\(.*$", "", strsplit(field, ",")[[1L]]))
    setdiff(names, c("R", "base", "stats", "graphics", "grDevices", "utils", "datasets", "methods"))
  }
  extra_deps <- if (has_rcmdr) character() else c("RcmdrMisc", "car")
  for (pkg in unique(c(unlist(lapply(pkgs_to_export, depends)), extra_deps))) {
    if (!paste0("package:", pkg) %in% search() && requireNamespace(pkg, quietly = TRUE)) {
      quietly(library(pkg, character.only = TRUE))
    }
  }
  if (!length(pkgs_to_export)) return(invisible(FALSE))
  env <- attach(NULL, name = entry)
  for (pkg in pkgs_to_export) {
    namespace <- asNamespace(pkg)
    for (name in getNamespaceExports(pkg)) {
      assign(name, get(name, envir = namespace), envir = env)
    }
  }
  message("R Play: R Commander functions loaded (", paste(pkgs_to_export, collapse = ", "), ")")
  invisible(TRUE)
}

# Built-in fallback implementations of RcmdrPlugin.TeachStat distribution helpers
# (characRV and plotRegions) so distribution dialogs work out of the box on Windows,
# macOS, Linux, and webR even when Rcmdr / RcmdrPlugin.TeachStat / distrEx are not installed.
# Because these live in the "R Play" search-path entry (below .GlobalEnv and attached packages),
# installing/attaching RcmdrPlugin.TeachStat automatically takes precedence.
characRV <- function(D,
                     charact = c("expectation", "median", "sd", "IQR", "skewness", "kurtosis", "moment", "cmoment"),
                     moment = 1, cmoment = 2) {
  if (!requireNamespace("distr", quietly = TRUE)) {
    stop("Package 'distr' is required for characRV().", call. = FALSE)
  }
  valid <- c("expectation", "median", "sd", "IQR", "skewness", "kurtosis", "moment", "cmoment")
  charact <- match.arg(charact, valid, several.ok = TRUE)

  use_distrex <- requireNamespace("distrEx", quietly = TRUE)

  exact_moments <- function(dist) {
    cls <- class(dist)[1L]
    if (identical(cls, "Norm")) {
      m <- distr::mean(dist); s <- distr::sd(dist)
      return(list(E = m, sd = s, skew = 0, kurt = 0))
    }
    if (identical(cls, "Exp")) {
      r <- distr::rate(dist)
      return(list(E = 1 / r, sd = 1 / r, skew = 2, kurt = 6))
    }
    if (identical(cls, "Unif")) {
      a <- distr::Min(dist); b <- distr::Max(dist)
      return(list(E = (a + b) / 2, sd = (b - a) / sqrt(12), skew = 0, kurt = -1.2))
    }
    if (identical(cls, "Binom")) {
      n <- distr::size(dist); p <- distr::prob(dist); q <- 1 - p
      v <- n * p * q
      return(list(E = n * p, sd = sqrt(v),
                  skew = if (v > 0) (1 - 2 * p) / sqrt(v) else NaN,
                  kurt = if (v > 0) (1 - 6 * p * q) / v else NaN))
    }
    if (identical(cls, "Pois")) {
      l <- distr::lambda(dist)
      return(list(E = l, sd = sqrt(l),
                  skew = if (l > 0) 1 / sqrt(l) else NaN,
                  kurt = if (l > 0) 1 / l else NaN))
    }
    if (identical(cls, "Geom")) {
      p <- distr::prob(dist); q <- 1 - p
      return(list(E = q / p, sd = sqrt(q) / p,
                  skew = if (q > 0) (2 - p) / sqrt(q) else NaN,
                  kurt = if (q > 0) 6 + p^2 / q else NaN))
    }
    if (identical(cls, "Nbinom")) {
      r <- distr::size(dist); p <- distr::prob(dist); q <- 1 - p
      return(list(E = r * q / p, sd = sqrt(r * q) / p,
                  skew = if (r * q > 0) (2 - p) / sqrt(r * q) else NaN,
                  kurt = if (r * q > 0) 6 / r + p^2 / (r * q) else NaN))
    }
    if (identical(cls, "Chisq")) {
      k <- distr::df(dist); ncp <- distr::ncp(dist)
      if (isTRUE(all.equal(ncp, 0))) {
        return(list(E = k, sd = sqrt(2 * k),
                    skew = if (k > 0) sqrt(8 / k) else NaN,
                    kurt = if (k > 0) 12 / k else NaN))
      }
    }
    if (identical(cls, "Td")) {
      v <- distr::df(dist); ncp <- distr::ncp(dist)
      if (isTRUE(all.equal(ncp, 0))) {
        return(list(
          E = if (v > 1) 0 else NaN,
          sd = if (v > 2) sqrt(v / (v - 2)) else if (v > 1) Inf else NaN,
          skew = if (v > 3) 0 else NaN,
          kurt = if (v > 4) 6 / (v - 4) else if (v > 2) Inf else NaN
        ))
      }
    }
    if (identical(cls, "Fd")) {
      d1 <- distr::df1(dist); d2 <- distr::df2(dist); ncp <- distr::ncp(dist)
      if (isTRUE(all.equal(ncp, 0))) {
        e_val <- if (d2 > 2) d2 / (d2 - 2) else Inf
        sd_val <- if (d2 > 4) sqrt(2 * d2^2 * (d1 + d2 - 2) / (d1 * (d2 - 2)^2 * (d2 - 4))) else if (d2 > 2) Inf else NaN
        skew_val <- if (d2 > 6) (2 * d1 + d2 - 2) * sqrt(8 * (d2 - 4)) / ((d2 - 6) * sqrt(d1 * (d1 + d2 - 2))) else NaN
        kurt_val <- if (d2 > 8) 12 * (d1 * (5 * d2 - 22) * (d1 + d2 - 2) + (d2 - 4) * (d2 - 2)^2) / (d1 * (d2 - 6) * (d2 - 8) * (d1 + d2 - 2)) else NaN
        return(list(E = e_val, sd = sd_val, skew = skew_val, kurt = kurt_val))
      }
    }
    NULL
  }

  expect_fn <- function(dist, fn) {
    if (use_distrex) {
      return(tryCatch(as.numeric(distrEx::E(dist, fun = fn)), error = function(e) NA_real_))
    }
    if (methods::is(dist, "DiscreteDistribution")) {
      supp <- distr::support(dist)
      if (class(dist)[1L] %in% c("Geom", "Pois", "Nbinom")) {
        hi <- tryCatch(distr::q(dist)(1 - 1e-12), error = function(e) max(supp))
        if (is.finite(hi) && hi > max(supp) && hi <= 200000) {
          supp <- seq.int(min(supp), as.integer(hi))
        }
      }
      probs <- distr::d(dist)(supp)
      return(sum(fn(supp) * probs))
    }
    lo <- tryCatch(distr::q(dist)(0), error = function(e) -Inf)
    hi <- tryCatch(distr::q(dist)(1), error = function(e) Inf)
    if (!is.finite(lo)) lo <- -Inf
    if (!is.finite(hi)) hi <- Inf
    res <- tryCatch(
      stats::integrate(function(x) fn(x) * distr::d(dist)(x), lower = lo, upper = hi,
                       subdivisions = 1000L, rel.tol = 1e-6)$value,
      error = function(e) {
        ql <- tryCatch(distr::q(dist)(1e-9), error = function(e2) -1e4)
        qh <- tryCatch(distr::q(dist)(1 - 1e-9), error = function(e2) 1e4)
        tryCatch(stats::integrate(function(x) fn(x) * distr::d(dist)(x), lower = ql, upper = qh,
                                  subdivisions = 1000L, rel.tol = 1e-5)$value,
                 error = function(e3) NA_real_)
      }
    )
    as.numeric(res)
  }

  ex <- exact_moments(D)
  get_E <- function() {
    if (!is.null(ex)) return(ex$E)
    if (use_distrex) return(as.numeric(distrEx::E(D)))
    expect_fn(D, function(x) x)
  }
  get_sd <- function() {
    if (!is.null(ex)) return(ex$sd)
    if (use_distrex) return(as.numeric(distrEx::sd(D)))
    mu <- get_E()
    sqrt(max(0, expect_fn(D, function(x) (x - mu)^2)))
  }

  out <- numeric()
  for (ch in charact) {
    if (ch == "expectation") {
      out["Expectation"] <- get_E()
    } else if (ch == "median") {
      out["Median"] <- if (use_distrex) as.numeric(distrEx::median(D)) else as.numeric(distr::q(D)(0.5))
    } else if (ch == "sd") {
      out["Standard Deviation"] <- get_sd()
    } else if (ch == "IQR") {
      out["IQR"] <- if (use_distrex) as.numeric(distrEx::IQR(D)) else as.numeric(distr::q(D)(0.75) - distr::q(D)(0.25))
    } else if (ch == "skewness") {
      val <- if (!is.null(ex)) ex$skew else if (use_distrex) as.numeric(distrEx::skewness(D)) else {
        mu <- get_E(); s <- get_sd()
        if (is.finite(s) && s > 0) expect_fn(D, function(x) ((x - mu) / s)^3) else NaN
      }
      out["Skewness"] <- val
    } else if (ch == "kurtosis") {
      val <- if (!is.null(ex)) ex$kurt else if (use_distrex) as.numeric(distrEx::kurtosis(D)) else {
        mu <- get_E(); s <- get_sd()
        if (is.finite(s) && s > 0) expect_fn(D, function(x) ((x - mu) / s)^4) - 3 else NaN
      }
      out["Kurtosis"] <- val
    } else if (ch == "moment") {
      k <- as.integer(moment)
      val <- if (k == 1L) get_E() else expect_fn(D, function(x) x^k)
      out[paste0("Moment(", k, ")")] <- val
    } else if (ch == "cmoment") {
      ck <- as.integer(cmoment)
      val <- if (ck == 1L) 0 else if (ck == 2L) get_sd()^2 else {
        mu <- get_E()
        expect_fn(D, function(x) (x - mu)^ck)
      }
      out[paste0("Central Moment(", ck, ")")] <- val
    }
  }
  out
}

plotRegions <- function(D, add = FALSE, regions = NULL, col = "gray", legend = TRUE,
                        legend.pos = "topright", to.draw.arg = 1, verticals = FALSE,
                        ngrid = 1000, cex.points = graphics::par("cex"), mfColRow = FALSE,
                        pch.u = "", xlab = "x", ylab = NULL, main = NULL, ...) {
  if (!requireNamespace("distr", quietly = TRUE)) {
    stop("Package 'distr' is required for plotRegions().", call. = FALSE)
  }
  is_disc <- methods::is(D, "DiscreteDistribution")
  draw_cdf <- identical(as.integer(to.draw.arg), 2L)
  if (is.null(ylab)) ylab <- if (draw_cdf) "Cumulative Probability" else if (is_disc) "Probability Mass" else "Density"
  if (is.null(main)) main <- paste(class(D)[1L], "Distribution")

  if (is_disc) {
    supp <- distr::support(D)
    if (length(supp) > 200L) {
      q_lo <- distr::q(D)(0.001)
      q_hi <- distr::q(D)(0.999)
      supp <- supp[supp >= q_lo & supp <= q_hi]
    }
    if (draw_cdf) {
      y <- distr::p(D)(supp)
      if (!add) {
        graphics::plot(stats::stepfun(supp, c(0, y)), verticals = verticals,
                       xlab = xlab, ylab = ylab, main = main, pch = 19, cex = cex.points)
      }
    } else {
      y <- distr::d(D)(supp)
      if (!add) {
        graphics::plot(supp, y, type = "h", lwd = 2, col = "#282A36",
                       xlab = xlab, ylab = ylab, main = main, ylim = c(0, max(y, na.rm = TRUE) * 1.12))
        graphics::points(supp, y, pch = 19, cex = cex.points, col = "#282A36")
      }
      if (!is.null(regions) && length(regions)) {
        cols <- rep_len(col, length(regions))
        leg_labels <- character(length(regions))
        for (i in seq_along(regions)) {
          rg <- regions[[i]]
          sel <- supp > rg[1L] & supp <= rg[2L]
          if (any(sel)) {
            graphics::segments(supp[sel], 0, supp[sel], y[sel], col = cols[i], lwd = 3)
            graphics::points(supp[sel], y[sel], pch = 19, cex = cex.points, col = cols[i])
          }
          prob_i <- distr::p(D)(rg[2L]) - distr::p(D)(rg[1L])
          leg_labels[i] <- paste0("P(", rg[1L], " < X <= ", rg[2L], ") = ", round(prob_i, 4))
        }
        if (isTRUE(legend)) {
          graphics::legend(legend.pos, legend = leg_labels, col = cols, pch = 15, pt.cex = 2, inset = 0.02)
        }
      }
    }
  } else {
    lo <- distr::q(D)(0.001)
    hi <- distr::q(D)(0.999)
    if (!is.finite(lo)) lo <- -5
    if (!is.finite(hi)) hi <- 5
    if (lo >= hi) { lo <- lo - 1; hi <- hi + 1 }
    xs <- seq(lo, hi, length.out = max(100L, as.integer(ngrid)))
    ys <- if (draw_cdf) distr::p(D)(xs) else distr::d(D)(xs)
    if (!add) {
      graphics::plot(xs, ys, type = "l", lwd = 2, col = "#282A36",
                     xlab = xlab, ylab = ylab, main = main)
    }
    if (!draw_cdf && !is.null(regions) && length(regions)) {
      cols <- rep_len(col, length(regions))
      leg_labels <- character(length(regions))
      for (i in seq_along(regions)) {
        rg <- regions[[i]]
        a <- max(lo, rg[1L]); b <- min(hi, rg[2L])
        if (b > a) {
          xr <- seq(a, b, length.out = 200L)
          yr <- distr::d(D)(xr)
          graphics::polygon(c(a, xr, b), c(0, yr, 0), col = cols[i], border = NA)
        }
        prob_i <- distr::p(D)(rg[2L]) - distr::p(D)(rg[1L])
        leg_labels[i] <- paste0("P(", rg[1L], " < X <= ", rg[2L], ") = ", round(prob_i, 4))
      }
      graphics::lines(xs, ys, lwd = 2, col = "#282A36")
      if (isTRUE(legend)) {
        graphics::legend(legend.pos, legend = leg_labels, col = cols, pch = 15, pt.cex = 2, inset = 0.02)
      }
    }
  }
  invisible(NULL)
}

.rcs_skew_kurt <- function(x, type = "2") {
  x <- x[is.finite(x)]
  n <- length(x)
  if (n < 3L) return(c(skewness = NA_real_, kurtosis = NA_real_))
  m <- mean(x)
  m2 <- mean((x - m)^2)
  if (m2 <= 0) return(c(skewness = NA_real_, kurtosis = NA_real_))
  m3 <- mean((x - m)^3)
  m4 <- mean((x - m)^4)
  g1 <- m3 / (m2^1.5)
  g2 <- m4 / (m2^2) - 3
  tp <- as.character(type)[1L]
  if (tp == "2" && n > 3L) {
    sk <- g1 * sqrt(n * (n - 1)) / (n - 2)
    ku <- ((n + 1) * g2 + 6) * (n - 1) / ((n - 2) * (n - 3))
    return(c(skewness = sk, kurtosis = ku))
  }
  if (tp == "3") {
    sk <- g1 * ((1 - 1 / n)^1.5)
    ku <- (g2 + 3) * ((1 - 1 / n)^2) - 3
    return(c(skewness = sk, kurtosis = ku))
  }
  c(skewness = g1, kurtosis = g2)
}

.rcs_vec_summary <- function(x, statistics = c("mean", "sd", "IQR", "quantiles"),
                             quantiles = c(0, 0.25, 0.5, 0.75, 1), type = "2") {
  valid <- x[is.finite(x)]
  n <- length(valid)
  na_n <- sum(!is.finite(x))
  res <- numeric()
  if ("mean" %in% statistics) res["mean"] <- if (n) mean(valid) else NA_real_
  if ("sd" %in% statistics) res["sd"] <- if (n > 1L) stats::sd(valid) else NA_real_
  if ("se(mean)" %in% statistics) res["se(mean)"] <- if (n > 1L) stats::sd(valid) / sqrt(n) else NA_real_
  if ("IQR" %in% statistics) res["IQR"] <- if (n) stats::IQR(valid) else NA_real_
  if ("cv" %in% statistics) {
    mu <- if (n) mean(valid) else NA_real_
    res["cv"] <- if (n > 1L && is.finite(mu) && mu != 0) stats::sd(valid) / abs(mu) else NA_real_
  }
  if (any(c("skewness", "kurtosis") %in% statistics)) {
    sk <- .rcs_skew_kurt(valid, type = type)
    if ("skewness" %in% statistics) res["skewness"] <- sk[["skewness"]]
    if ("kurtosis" %in% statistics) res["kurtosis"] <- sk[["kurtosis"]]
  }
  if ("quantiles" %in% statistics && !is.null(quantiles) && length(quantiles)) {
    qs <- if (n) stats::quantile(valid, probs = quantiles, names = FALSE) else rep(NA_real_, length(quantiles))
    names(qs) <- paste0(round(quantiles * 100, 4), "%")
    res <- c(res, qs)
  }
  res["n"] <- n
  if (na_n > 0L) res["NA"] <- na_n
  res
}

calcular_frecuencia <- function(df.nominal = NULL, ordenado.frec = FALSE, df.ordinal = NULL,
                                cuantil.p = 0.5, iprint = TRUE) {
  out <- list()
  handle_df <- function(df, is_ord) {
    if (is.null(df)) return(NULL)
    if (!is.data.frame(df)) df <- as.data.frame(df)
    for (nm in names(df)) {
      v <- df[[nm]]
      v <- v[!is.na(v)]
      tab <- table(v)
      if (!is_ord && isTRUE(ordenado.frec)) tab <- sort(tab, decreasing = TRUE)
      ni <- as.integer(tab)
      fi <- ni / sum(ni)
      tbl <- data.frame(ni = ni, fi = round(fi, 4), row.names = names(tab))
      if (is_ord) {
        tbl$Ni <- cumsum(ni)
        tbl$Fi <- round(cumsum(fi), 4)
        idx <- which(tbl$Fi >= cuantil.p)[1L]
        attr(tbl, "quantile") <- if (!is.na(idx)) rownames(tbl)[idx] else NA_character_
      }
      out[[nm]] <<- tbl
      if (isTRUE(iprint)) {
        cat("\nVariable:", nm, "\n")
        print(tbl)
        if (is_ord) cat(sprintf("Quantile (p = %g): %s\n", cuantil.p, attr(tbl, "quantile")))
      }
    }
  }
  handle_df(df.nominal, FALSE)
  handle_df(df.ordinal, TRUE)
  invisible(out)
}

calcularResumenVariablesContinuas <- function(data, groups = NULL,
                                              statistics = c("mean", "sd", "IQR", "quantiles"),
                                              quantiles = c(0, 0.25, 0.5, 0.75, 1),
                                              type = "2", tablaFrecuencia = FALSE, cortes = NULL) {
  df <- if (is.data.frame(data)) data else data.frame(x = data)
  out <- list()
  for (nm in names(df)) {
    x <- df[[nm]]
    if (is.null(groups)) {
      mat <- rbind(.rcs_vec_summary(x, statistics, quantiles, type))
      rownames(mat) <- nm
      out[[nm]] <- mat
    } else {
      g <- as.factor(groups)
      rows <- lapply(levels(g), function(lv) .rcs_vec_summary(x[g == lv], statistics, quantiles, type))
      mat <- do.call(rbind, rows)
      rownames(mat) <- levels(g)
      out[[nm]] <- mat
    }
    if (isTRUE(tablaFrecuencia)) {
      valid <- x[is.finite(x)]
      brks <- if (is.null(cortes)) "Sturges" else cortes
      h <- graphics::hist(valid, breaks = brks, plot = FALSE)
      ni <- h$counts
      fi <- ni / sum(ni)
      labels <- paste0("(", signif(h$breaks[-length(h$breaks)], 5), ", ", signif(h$breaks[-1L], 5), "]")
      out[[paste0(nm, "_freq")]] <- data.frame(Interval = labels, ni = ni, fi = round(fi, 4),
                                               Ni = cumsum(ni), Fi = round(cumsum(fi), 4))
    }
  }
  if (length(out) == 1L) return(out[[1L]])
  out
}

calcularResumenVariablesDiscretas <- function(data,
                                              statistics = c("mean", "sd", "IQR", "quantiles"),
                                              quantiles = c(0, 0.25, 0.5, 0.75, 1),
                                              groups = NULL, tablaFrecuencia = FALSE, cortes = NULL) {
  df <- if (is.data.frame(data)) data else data.frame(x = data)
  out <- list()
  for (nm in names(df)) {
    x <- df[[nm]]
    if (is.null(groups)) {
      mat <- rbind(.rcs_vec_summary(x, statistics, quantiles, "2"))
      rownames(mat) <- nm
      out[[nm]] <- mat
    } else {
      g <- as.factor(groups)
      rows <- lapply(levels(g), function(lv) .rcs_vec_summary(x[g == lv], statistics, quantiles, "2"))
      mat <- do.call(rbind, rows)
      rownames(mat) <- levels(g)
      out[[nm]] <- mat
    }
    if (isTRUE(tablaFrecuencia)) {
      valid <- x[is.finite(x)]
      tab <- table(valid)
      ni <- as.integer(tab)
      fi <- ni / sum(ni)
      out[[paste0(nm, "_freq")]] <- data.frame(Value = names(tab), ni = ni, fi = round(fi, 4),
                                               Ni = cumsum(ni), Fi = round(cumsum(fi), 4))
    }
  }
  if (length(out) == 1L) return(out[[1L]])
  out
}

W.numSummary <- function(data, statistics = c("mean", "sd", "IQR", "quantiles"),
                         quantiles = c(0, 0.25, 0.5, 0.75, 1), weights = NULL, groups = NULL) {
  df <- if (is.data.frame(data)) data else data.frame(x = data)
  w_summary <- function(x, w) {
    ok <- is.finite(x) & is.finite(w) & w > 0
    x <- x[ok]; w <- w[ok]
    if (!length(x)) return(c(mean = NA_real_, sd = NA_real_, n = 0))
    wn <- w / sum(w)
    mu <- sum(wn * x)
    v <- sum(wn * (x - mu)^2)
    ord <- order(x)
    xo <- x[ord]; cw <- cumsum(wn[ord])
    wq <- function(p) xo[min(which(cw >= p)[1L], length(xo))]
    res <- numeric()
    if ("mean" %in% statistics) res["mean"] <- mu
    if ("sd" %in% statistics) res["sd"] <- sqrt(v)
    if ("se(mean)" %in% statistics) res["se(mean)"] <- sqrt(v / sum(w))
    if ("IQR" %in% statistics) res["IQR"] <- wq(0.75) - wq(0.25)
    if ("cv" %in% statistics) res["cv"] <- if (mu != 0) sqrt(v) / abs(mu) else NA_real_
    if ("quantiles" %in% statistics && !is.null(quantiles) && length(quantiles)) {
      qs <- vapply(quantiles, wq, numeric(1))
      names(qs) <- paste0(round(quantiles * 100, 4), "%")
      res <- c(res, qs)
    }
    res["sum(w)"] <- sum(w)
    res
  }
  w_all <- if (is.null(weights)) rep(1, nrow(df)) else weights
  out <- list()
  for (nm in names(df)) {
    x <- df[[nm]]
    if (is.null(groups)) {
      mat <- rbind(w_summary(x, w_all))
      rownames(mat) <- nm
      out[[nm]] <- mat
    } else {
      g <- as.factor(groups)
      rows <- lapply(levels(g), function(lv) w_summary(x[g == lv], w_all[g == lv]))
      mat <- do.call(rbind, rows)
      rownames(mat) <- levels(g)
      out[[nm]] <- mat
    }
  }
  if (length(out) == 1L) return(out[[1L]])
  out
}

calcularResumenDatosTabulados <- function(l_inf, l_sup, ni,
                                          statistics = c("mean", "sd", "IQR", "quantiles"),
                                          quantiles = c(0, 0.25, 0.5, 0.75, 1),
                                          tablaFrecuencia = FALSE) {
  mc <- (l_inf + l_sup) / 2
  N <- sum(ni)
  fi <- ni / N
  Ni <- cumsum(ni)
  Fi <- cumsum(fi)
  mu <- sum(mc * ni) / N
  v <- sum(ni * (mc - mu)^2) / N
  sd_val <- sqrt(v)
  interp_q <- function(p) {
    target <- p * N
    idx <- which(Ni >= target)[1L]
    if (is.na(idx)) return(l_sup[length(l_sup)])
    prev_N <- if (idx > 1L) Ni[idx - 1L] else 0
    l_inf[idx] + ((target - prev_N) / ni[idx]) * (l_sup[idx] - l_inf[idx])
  }
  res <- numeric()
  if ("mean" %in% statistics) res["mean"] <- mu
  if ("sd" %in% statistics) res["sd"] <- sd_val
  if ("se(mean)" %in% statistics) res["se(mean)"] <- sd_val / sqrt(N)
  if ("IQR" %in% statistics) res["IQR"] <- interp_q(0.75) - interp_q(0.25)
  if ("mode" %in% statistics) {
    amp <- l_sup - l_inf
    dens <- ni / amp
    mi <- which.max(dens)
    d1 <- dens[mi] - if (mi > 1L) dens[mi - 1L] else 0
    d2 <- dens[mi] - if (mi < length(dens)) dens[mi + 1L] else 0
    res["mode"] <- l_inf[mi] + (d1 / (d1 + d2)) * amp[mi]
  }
  if ("cv" %in% statistics) res["cv"] <- if (mu != 0) sd_val / abs(mu) else NA_real_
  if ("quantiles" %in% statistics && !is.null(quantiles) && length(quantiles)) {
    qs <- vapply(quantiles, interp_q, numeric(1))
    names(qs) <- paste0(round(quantiles * 100, 4), "%")
    res <- c(res, qs)
  }
  if (isTRUE(tablaFrecuencia)) {
    tbl <- data.frame(l_inf = l_inf, l_sup = l_sup, mc = mc, ni = ni, fi = round(fi, 4), Ni = Ni, Fi = round(Fi, 4))
    return(list(statistics = res, table = tbl))
  }
  res
}

twolevelfactor.runs.test <- function(x) {
  dname <- deparse(substitute(x))
  f <- droplevels(as.factor(x[!is.na(x)]))
  if (nlevels(f) != 2L) stop("twolevelfactor.runs.test requires a factor with exactly 2 levels.", call. = FALSE)
  levs <- levels(f)
  n1 <- sum(f == levs[1L])
  n2 <- sum(f == levs[2L])
  runs <- length(rle(as.character(f))$values)
  mu <- 1 + (2 * n1 * n2) / (n1 + n2)
  sd_r <- sqrt((2 * n1 * n2 * (2 * n1 * n2 - n1 - n2)) / (((n1 + n2)^2) * (n1 + n2 - 1)))
  z <- (runs - mu) / sd_r
  pval <- 2 * stats::pnorm(-abs(z))
  structure(list(
    statistic = c(Standardized.Runs = z),
    parameter = c(Runs = runs, n1 = n1, n2 = n2),
    p.value = pval,
    method = "Runs Test for Randomness",
    data.name = dname
  ), class = "htest")
}

numeric.runs.test <- function(x, threshold = stats::median(x, na.rm = TRUE), plot = FALSE) {
  dname <- deparse(substitute(x))
  valid <- x[is.finite(x)]
  above <- valid[valid != threshold] > threshold
  f <- factor(above, levels = c(FALSE, TRUE), labels = c("Below", "Above"))
  res <- twolevelfactor.runs.test(f)
  res$data.name <- paste0(dname, " (threshold = ", signif(threshold, 5), ")")
  if (isTRUE(plot)) {
    graphics::plot(seq_along(valid), valid, type = "o", pch = 19, xlab = "Index", ylab = dname,
                   main = paste("Runs Test:", dname))
    graphics::abline(h = threshold, col = "#FF5555", lty = 2, lwd = 2)
  }
  res
}

aovremm <- function(formula, data) {
  fit <- stats::aov(formula, data = data)
  sm <- summary(fit)[[1L]]
  ms_b <- sm[1L, "Mean Sq"]
  ms_w <- sm[2L, "Mean Sq"]
  df_b <- sm[1L, "Df"]
  mf <- stats::model.frame(formula, data = data)
  ns <- as.numeric(table(mf[[2L]]))
  N <- sum(ns)
  n0 <- (N - sum(ns^2) / N) / df_b
  var_between <- max(0, (ms_b - ms_w) / n0)
  var_within <- ms_w
  vc <- data.frame(Component = c("Between groups", "Within groups"), Variance = c(var_between, var_within))
  print(summary(fit))
  cat("\nVariance Components (Method of Moments):\n")
  print(vc, row.names = FALSE)
  invisible(list(model = fit, variance.components = vc))
}

aovreml <- function(formula, data, REML = TRUE, Lconfint = TRUE) {
  if (requireNamespace("lme4", quietly = TRUE)) {
    fit <- lme4::lmer(formula, data = data, REML = REML)
    print(summary(fit))
    return(invisible(list(model = fit)))
  }
  # Fallback to method-of-moments one-way ANOVA when lme4 is unavailable (e.g., webR)
  f_txt <- gsub("\\(\\s*1\\s*\\|\\s*([^)]+)\\)", "\\1", paste(deparse(formula), collapse = " "))
  aovremm(stats::as.formula(f_txt), data = data)
}

# The viewer of the R extension writes lists as JSON, which fails for lists that
# carry a class jsonlite does not know (a histogram, a test result...), so clicking
# such an object in the Workspace panel raised "No method asJSON S3 class".
# Convert the object into a plain list the viewer can write, element by element:
# classes are dropped, functions and calls become their source text.
json_safe <- function(x, depth = 0L) {
  if (depth > 12L) return(paste(utils::capture.output(utils::str(x, max.level = 1L)), collapse = "\n"))
  if (is.function(x) || is.language(x) || is.environment(x)) return(paste(deparse(x), collapse = "\n"))
  if (is.data.frame(x)) return(x)
  if (is.list(x)) return(lapply(unclass(x), json_safe, depth + 1L))
  if (is.null(oldClass(x))) return(x)
  ok <- !inherits(try(jsonlite::toJSON(x, auto_unbox = TRUE), silent = TRUE), "try-error")
  if (ok) x else tryCatch(as.vector(unclass(x)), error = function(e) paste(format(x), collapse = " "))
}

# Wrap View(): the original viewer goes first, so tables and ordinary objects
# behave exactly as before. Only if it fails, retry with the object made
# JSON-safe, and as a last resort show its structure as text.
patch_view <- function() {
  ns <- asNamespace("utils")
  current <- get("View", envir = ns)
  if (isTRUE(attr(current, "rcp_fallback"))) return(invisible(FALSE))
  wrapped <- function(x, title = deparse(substitute(x))) {
    force(title)
    tryCatch(current(x, title), error = function(first) {
      tryCatch(current(json_safe(x), title),
               error = function(second) current(utils::capture.output(utils::str(x)), title))
    })
  }
  attr(wrapped, "rcp_fallback") <- TRUE
  for (env in Filter(Negate(is.null), list(ns, if ("package:utils" %in% search()) as.environment("package:utils")))) {
    locked <- bindingIsLocked("View", env)
    if (locked) unlockBinding("View", env)
    assign("View", wrapped, envir = env)
    if (locked) lockBinding("View", env)
  }
  invisible(TRUE)
}
